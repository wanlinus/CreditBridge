// Trae 新版对话的离线契约：masticate 加密、create_agent_task 请求体、SSE 解码、工具调用。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { check, section, done } from './_helpers.mjs';

const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-trae-agent-v3-'));
process.env.QB_DATA_DIR = tempData;

const trae = await import('../src/channels/trae/upstream.ts');
const traeHttp = await import('../src/channels/trae/http2.ts');
// 离线 mock 继续打 globalThis.fetch；生产默认的 transport 是真实 HTTP/2。
traeHttp.setTraeTransport((url, init) => globalThis.fetch(url, init));
const MASTICATE_KEY = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex');

function decrypt(body, pin, requestedAt) {
  const raw = Buffer.from(body, 'base64');
  const key = Buffer.from(MASTICATE_KEY);
  const salt = Buffer.from(pin, 'hex');
  for (let i = 0; i < 8; i += 1) key[i] ^= salt[i];
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  decipher.setAAD(Buffer.from(requestedAt));
  return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8');
}

function sse(frames) {
  return frames.map(([event, data]) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`).join('');
}

function streamResponse(text, status = 200) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { status, headers: { 'content-type': 'text/event-stream' } },
  );
}

function openAiEvents(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => block.replace(/^data: /u, ''))
    .filter((line) => line && line !== '[DONE]')
    .map((line) => JSON.parse(line));
}

const originalFetch = globalThis.fetch;
const credential = {
  token: 'test-token',
  refreshToken: 'test-refresh',
  userId: 'uid-1',
  username: 'tester',
  refreshBase: 'https://api.trae.cn',
  expiresAt: Date.now() + 3600_000,
  refreshExpiresAt: Date.now() + 86400_000,
  machineId: crypto.randomBytes(32).toString('hex'),
  checkinDeviceId: '',
  selfDeviceId: '1659422642557501',
  source: 'login',
};
const account = {
  id: 'tr-3',
  channelId: 'trae',
  seq: 3,
  label: 'tr-3',
  credential,
  status: 'ready',
  statusMessage: null,
  profile: { uid: 'uid-1' },
  checkinEnabled: true,
  createdAt: 0,
  updatedAt: 0,
};
const tool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};
const basePayload = {
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [tool],
};

section('1. masticate 加密');
const encrypted = trae.masticateEncrypt('{"hello":"世界"}');
check('pin 是 16 位 hex', /^[0-9a-f]{16}$/u.test(encrypted.pin));
check('requestedAt 是秒级时间戳', String(encrypted.requestedAt).length >= 10);
check('用同一套算法能解回原文', decrypt(encrypted.body, encrypted.pin, encrypted.requestedAt), '{"hello":"世界"}');
let aadRejected = false;
try {
  decrypt(encrypted.body, encrypted.pin, `${encrypted.requestedAt}0`);
} catch {
  aadRejected = true;
}
check('AAD 不一致会解密失败', aadRejected);

section('2. usage 字段映射');
const mapped = trae.mapTraeTokenUsage({
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
  cache_read_input_tokens: 3,
  cache_creation_input_tokens: 1,
  reasoning_tokens: 2,
});
check('缓存读落到 prompt_tokens_details.cached_tokens', mapped.prompt_tokens_details.cached_tokens, 3);
check('缓存写字段保留', mapped.prompt_tokens_details.cache_write_tokens, 1);
check('思考 token 保留', mapped.completion_tokens_details.reasoning_tokens, 2);

section('3. 工具规格');
const specs = trae.buildToolSpecs({ tools: [tool], tool_choice: 'auto' });
check('mcp_tool_list 只有一个 client server', specs.mcpToolList.length, 1);
check('工具名进 mcp_tool_name', specs.mcpToolName, { client: ['get_weather'] });
check('input_schema 是 JSON 字符串', typeof specs.mcpToolList[0].tools[0].input_schema, 'string');
check('tool_choice=none 不声明工具', trae.buildToolSpecs({ tools: [tool], tool_choice: 'none' }).allowedNames, []);
check('tool_choice 指定工具时只留它', trae.buildToolSpecs({ tools: [tool], tool_choice: { type: 'function', function: { name: 'get_weather' } } }).allowedNames, ['get_weather']);

section('4. 消息折叠');
const folded = await trae.flattenMessages([
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'u1' },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } }],
  },
  { role: 'tool', tool_call_id: 'c1', content: '晴' },
  { role: 'user', content: 'u2' },
]);
check('system 单独取出', folded.systemPrompt, 'sys');
check(
  '用户/助手/工具结果都折叠进 prompt',
  folded.prompt,
  'User: u1\n\nAssistant:\n[Assistant called tool get_weather (call_id=c1) with arguments: {"city":"Beijing"}]\n\nTool result (call_id=c1, name=get_weather):\n晴\n\nUser: u2',
);

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1wAAAABJRU5ErkJggg==';
const withImage = await trae.flattenMessages(
  [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: image } }] }],
  async (_data, _mime) => 'img-1',
);
check('当前轮图片上传并留下编号', withImage.prompt, 'User: 看图\n[Image #1]');
check('当前轮图片返回 image_id', withImage.imageIds, ['img-1']);
const historyImage = await trae.flattenMessages(
  [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: image } }] },
    { role: 'assistant', content: '看到了' },
    { role: 'user', content: '下一步' },
  ],
  async () => 'should-not-upload',
);
check('早前轮次图片不重传', historyImage.imageIds, []);
check('早前轮次图片留占位', historyImage.prompt.includes('历史图片'), true);

section('5. 流式对话（mock fetch）');
let captured = null;
globalThis.fetch = async (url, init) => {
  captured = { url: String(url), init };
  return streamResponse(
    sse([
      ['agent_identity', { agent_type: 'solo_agent', agent_id: 'solo_agent' }],
      ['task_created', { task_id: 'task-1' }],
      ['thought', { reasoning_content: 'think', thought: 'Hello' }],
      ['token_usage', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cache_read_input_tokens: 3, reasoning_tokens: 2 }],
      ['turn_completion', { finish_reason: 'end_turn' }],
    ]),
  );
};
let streamUsage = null;
const streamOutcome = await trae.chatTrae(account, {
  body: { ...basePayload, stream: true },
  onUsage: (usage) => {
    streamUsage = usage;
  },
});
check('走新 create_agent_task 入口', captured.url, 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task');
check('带完整 harness 头', captured.init.headers['x-harness'], '1');
check('加密请求带 pin', /^[0-9a-f]{16}$/u.test(captured.init.headers['x-request-pin']));
const requestBody = JSON.parse(
  decrypt(captured.init.body, captured.init.headers['x-request-pin'], captured.init.headers['x-requested-at']),
);
check('请求 function 是 solo_agent', requestBody.function, 'solo_agent');
check('请求体带工具声明', requestBody.mcp_tool_list.length, 1);
check('请求体不再带明文 tools', 'tools' in requestBody, false);
const streamText = [];
for await (const chunk of streamOutcome.body) streamText.push(chunk);
const streamEvents = openAiEvents(streamText.join(''));
check('流式输出含正文', streamEvents.some((event) => event.choices?.[0]?.delta?.content === 'Hello'));
check('流式输出含思考', streamEvents.some((event) => event.choices?.[0]?.delta?.reasoning_content === 'think'));
check('流式输出含 stop', streamEvents.some((event) => event.choices?.[0]?.finish_reason === 'stop'));
check('流式输出含 usage', streamEvents.some((event) => event.usage?.prompt_tokens === 10));
check('流式输出以 [DONE] 结尾', streamText.join('').trimEnd().endsWith('data: [DONE]'));
check('onUsage 收到映射后的缓存 token', streamUsage.prompt_tokens_details.cached_tokens, 3);

section('6. 非流式对话');
globalThis.fetch = async () =>
  streamResponse(
    sse([
      ['thought', { reasoning_content: 'think', thought: 'Hello' }],
      ['token_usage', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }],
      ['turn_completion', { finish_reason: 'end_turn' }],
    ]),
  );
let jsonUsage = null;
const jsonOutcome = await trae.chatTrae(account, {
  body: { ...basePayload, stream: false },
  onUsage: (usage) => {
    jsonUsage = usage;
  },
});
check('非流式返回 chat.completion', jsonOutcome.body.object, 'chat.completion');
check('非流式 message.content', jsonOutcome.body.choices[0].message.content, 'Hello');
check('非流式 message.reasoning_content', jsonOutcome.body.choices[0].message.reasoning_content, 'think');
check('非流式 finish_reason', jsonOutcome.body.choices[0].finish_reason, 'stop');
check('非流式 usage', jsonOutcome.body.usage.prompt_tokens, 10);
check('非流式 onUsage 也回填', jsonUsage.prompt_tokens, 10);

section('7. 工具调用');
globalThis.fetch = async () =>
  streamResponse(
    sse([
      [
        'tool_call',
        {
          toolcall_id: 'tc1',
          tool_name: 'run_mcp',
          arguments: '{"args":{"city":"Beijing"},"server_name":"client","tool_name":"client_get_weather"}',
        },
      ],
      ['turn_completion', { finish_reason: 'tool_use', task_completion: false }],
    ]),
  );
const toolOutcome = await trae.chatTrae(account, { body: { ...basePayload, stream: true } });
const toolText = [];
for await (const chunk of toolOutcome.body) toolText.push(chunk);
const toolEvents = openAiEvents(toolText.join(''));
const toolDelta = toolEvents.find((event) => event.choices?.[0]?.delta?.tool_calls);
check('run_mcp 拆出真实工具名', toolDelta.choices[0].delta.tool_calls[0].function.name, 'get_weather');
check('工具参数是 JSON 字符串', toolDelta.choices[0].delta.tool_calls[0].function.arguments, '{"city":"Beijing"}');
check('工具调用 finish_reason=tool_calls', toolEvents.some((event) => event.choices?.[0]?.finish_reason === 'tool_calls'));

section('8. 403 access_rejected 不刷新凭据');
let fetchCount = 0;
globalThis.fetch = async () => {
  fetchCount += 1;
  return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
};
let rejected = null;
try {
  await trae.chatTrae(account, { body: basePayload });
} catch (error) {
  rejected = error;
}
check('403 保持 Http 403', rejected?.status, 403);
check('403 业务码 4011 被带出', rejected?.code, 'trae_403_4011');
check('403 只请求一次，不触发 refresh 重试', fetchCount, 1);
check('403 不改内存里的凭据', account.credential.token, 'test-token');

globalThis.fetch = originalFetch;

section('9. HTTP/2 传输');
traeHttp.setTraeTransport(traeHttp.http2Fetch);
const nodeHttp2 = await import('node:http2');
const h2Server = nodeHttp2.createServer();
h2Server.on('stream', (stream, headers) => {
  stream.on('error', () => {});
  if (headers[':path'] === '/echo') {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => {
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(
        JSON.stringify({
          method: headers[':method'],
          test: headers['x-test'],
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    return;
  }
  if (headers[':path'] === '/stream') {
    stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
    stream.write('event:one\ndata:1\n\n');
    setTimeout(() => {
      stream.write('event:two\ndata:2\n\n');
      stream.end();
    }, 5);
    return;
  }
  if (headers[':path'] === '/gzip') {
    const packed = gzipSync(Buffer.from(JSON.stringify({ ok: true })));
    stream.respond({
      ':status': 200,
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(packed.length),
    });
    stream.end(packed);
    return;
  }
  if (headers[':path'] === '/hang') return;
  stream.respond({ ':status': 404 });
  stream.end();
});
await new Promise((resolve) => h2Server.listen(0, '127.0.0.1', resolve));
const h2Address = h2Server.address();
const h2Base = `http://127.0.0.1:${typeof h2Address === 'object' && h2Address ? h2Address.port : 0}`;
const h2Response = await traeHttp.traeFetch(`${h2Base}/echo`, {
  method: 'POST',
  headers: { 'x-test': 'yes' },
  body: 'hello',
});
check('HTTP/2 返回 200', h2Response.status, 200);
const h2Echo = await h2Response.json();
check('HTTP/2 method', h2Echo.method, 'POST');
check('HTTP/2 自定义头', h2Echo.test, 'yes');
check('HTTP/2 POST body', h2Echo.body, 'hello');
const h2StreamResponse = await traeHttp.traeFetch(`${h2Base}/stream`);
let h2StreamText = '';
for await (const chunk of h2StreamResponse.body) h2StreamText += Buffer.from(chunk).toString('utf8');
check('HTTP/2 流式响应完整', h2StreamText, 'event:one\ndata:1\n\nevent:two\ndata:2\n\n');
const h2GzipResponse = await traeHttp.traeFetch(`${h2Base}/gzip`);
check('HTTP/2 自动解 gzip', (await h2GzipResponse.json()).ok, true);
const abortController = new AbortController();
const abortTimer = setTimeout(() => abortController.abort(), 20);
let h2Aborted = false;
try {
  await traeHttp.traeFetch(`${h2Base}/hang`, { signal: abortController.signal });
} catch (error) {
  h2Aborted = error?.name === 'AbortError';
}
clearTimeout(abortTimer);
check('HTTP/2 按 signal 取消', h2Aborted, true);
traeHttp.closeTraeHttp2Sessions();
await new Promise((resolve) => {
  const timer = setTimeout(() => {
    h2Server.closeAllConnections?.();
    resolve(undefined);
  }, 1000);
  h2Server.close(() => {
    clearTimeout(timer);
    resolve(undefined);
  });
});
done();
