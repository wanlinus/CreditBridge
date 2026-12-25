// Trae CN 对话：官方 3.4.44 的 SOLO 入口 `create_agent_task`。
// 旧的 llm_utils_chat 已不再对第三方放行；请求体必须用 masticate 加密（AES-256-GCM），
// SSE 事件名和字段也变了，所以这里整条链路按新抓包重写，不保留旧协议兼容。

import crypto from 'node:crypto';

import type { Account, ChatOutcome, ChatRequest } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { UpstreamError } from '../../shared/upstream-error.ts';
import { asCredentialError } from '../../shared/credential-error.ts';
import { beijingDate, beijingWeekday } from '../../shared/clock.ts';
import {
  AGENT_BASE,
  TRAE_APP_VERSION,
  effectiveDeviceId,
  refreshTraeCredential,
  traeHeaders,
} from './auth.ts';
import { TRAE_AGENT_VARIABLES } from './agent-profile.ts';
import { parseInlineImage, uploadTraeImage } from './images.ts';
import { traeFetch } from './http2.ts';

const CREATE_TASK_PATH = '/api/agent/v3/create_agent_task';
const CHAT_TIMEOUT_MS = 600_000;
const PROBE_TIMEOUT_MS = 60_000;
const IMAGE_LIMIT_BYTES = 8 * 1024 * 1024;
const IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
const HISTORICAL_IMAGE_PLACEHOLDER = '[历史图片（早前轮次已发过，本轮未重新附上）]';
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// 客户端内置的 masticate 基密钥（3.4.44 实测可用；换客户端版本时跟着换）。
const MASTICATE_BASE_KEY = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex');
// conversation_id 在进程内按「账号 + 首条用户消息」稳定，重启换盐避免复用陈旧会话。
const BOOT_SALT = crypto.randomBytes(8).toString('hex');

let logSink: any = null;
export function setUpstreamLogger(fn: any) {
  logSink = fn;
}
function log(...args: unknown[]) {
  if (logSink) logSink(`[trae-upstream] ${args.join(' ')}`);
}

function hex(bytes: number) {
  return crypto.randomBytes(bytes).toString('hex');
}

class AgentStreamError extends Error {
  code: string;
  constructor(message: string, code = '') {
    super(message);
    this.name = 'AgentStreamError';
    this.code = code;
  }
}

export interface ChatProbeResult {
  ok: boolean;
  code: string;
  reason: 'access' | 'model';
}

interface ToolSlot {
  id: string;
  name: string;
  fragments: any[];
}

interface AgentFinal {
  type: 'final';
  toolCalls: any[];
  finishReason: string;
  usage: any | null;
}

type AgentEvent =
  | { type: 'delta'; content?: string; reasoning?: string }
  | AgentFinal;

// ---------------------------------------------------------------------------
// masticate 请求体加密
// ---------------------------------------------------------------------------

export function masticateEncrypt(plaintext: string) {
  const salt = crypto.randomBytes(8);
  const nonce = crypto.randomBytes(12);
  const requestedAt = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(MASTICATE_BASE_KEY);
  for (let i = 0; i < 8; i += 1) key[i] ^= salt[i];
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(requestedAt));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
  };
}

// ---------------------------------------------------------------------------
// OpenAI messages → create_agent_task 的单条 user_input
// ---------------------------------------------------------------------------

function contentParts(content: any): any[] {
  if (content === undefined || content === null) return [];
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) return content;
  if (typeof content === 'object') return [content];
  return [String(content)];
}

function partText(part: any): string {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';
  const type = String(part.type || '').toLowerCase();
  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    const value = part.text ?? part.content;
    return value === undefined || value === null ? '' : String(value);
  }
  if (!type && typeof part.text === 'string') return part.text;
  return '';
}

function imageOfPart(part: any): { isImage: boolean; url: string } {
  if (!part || typeof part !== 'object') return { isImage: false, url: '' };
  const direct = part.image_url;
  if (direct && typeof direct === 'object' && typeof direct.url === 'string' && direct.url) {
    return { isImage: true, url: direct.url };
  }
  if (typeof direct === 'string' && direct) return { isImage: true, url: direct };
  const type = String(part.type || '').toLowerCase();
  const likelyImage = type === 'image_url' || type === 'image' || type === 'input_image' || 'image_url' in part;
  if (!likelyImage) return { isImage: false, url: '' };
  for (const key of ['url', 'image', 'data']) {
    const value = part[key];
    if (typeof value === 'string' && value) return { isImage: true, url: value };
    if (value && typeof value === 'object' && typeof value.url === 'string' && value.url) {
      return { isImage: true, url: value.url };
    }
  }
  if (part.source && typeof part.source === 'object') {
    const source = part.source;
    if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
      const media = typeof source.media_type === 'string' && source.media_type ? source.media_type : 'image/png';
      return { isImage: true, url: `data:${media};base64,${source.data}` };
    }
    if (typeof source.url === 'string' && source.url) return { isImage: true, url: source.url };
    if (typeof source.data === 'string' && source.data) return { isImage: true, url: source.data };
  }
  if (typeof part.file_id === 'string' && part.file_id) return { isImage: true, url: `file_id:${part.file_id}` };
  return { isImage: true, url: '' };
}

export async function flattenMessages(
  messages: any[],
  uploadImage?: (data: Buffer, mime: string) => Promise<string>,
): Promise<{ prompt: string; systemPrompt: string; imageIds: string[] }> {
  if (!Array.isArray(messages)) throw new UpstreamError(400, 'messages 必须是数组', { code: 'trae_invalid_request' });

  let turnStart = messages.length;
  if (messages.length > 0) {
    const last = messages[messages.length - 1];
    if (last && String(last.role || '').trim().toLowerCase() === 'user') {
      turnStart = messages.length - 1;
      while (turnStart > 0) {
        const previous = messages[turnStart - 1];
        if (previous && String(previous.role || '').trim().toLowerCase() === 'user') turnStart -= 1;
        else break;
      }
    }
  }

  const callNames = new Map<string, string>();
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      const fn = call.function && typeof call.function === 'object' ? call.function : {};
      const id = typeof call.id === 'string' ? call.id : '';
      const name = String(fn.name || call.name || '').trim();
      if (id && name) callNames.set(id, name);
    }
  }

  const imageIds: string[] = [];
  let remaining = IMAGE_TOTAL_BYTES;

  const renderParts = async (content: any, current: boolean): Promise<string> => {
    const pieces: string[] = [];
    for (const part of contentParts(content)) {
      if (typeof part === 'string') {
        if (part) pieces.push(part);
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const image = imageOfPart(part);
      if (image.isImage) {
        if (!uploadImage) throw new UpstreamError(400, '当前请求没有图片上传能力', { code: 'trae_invalid_image' });
        if (!current) {
          pieces.push(HISTORICAL_IMAGE_PLACEHOLDER);
          continue;
        }
        const limit = Math.min(IMAGE_LIMIT_BYTES, remaining);
        const parsed = parseInlineImage(image.url, limit);
        const imageId = await uploadImage(parsed.data, parsed.mime);
        remaining -= parsed.data.length;
        imageIds.push(imageId);
        pieces.push(`[Image #${imageIds.length}]`);
        continue;
      }
      const text = partText(part);
      if (text) {
        pieces.push(text);
        continue;
      }
      if (!('text' in part)) {
        try {
          const serialized = JSON.stringify(part);
          if (serialized && serialized !== '{}') pieces.push(serialized);
        } catch {
          /* 无法序列化的对象直接丢弃 */
        }
      }
    }
    return pieces.join('\n').trim();
  };

  const blocks: string[] = [];
  const systemParts: string[] = [];
  let seenNonSystem = false;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '').trim().toLowerCase() || 'user';
    if (role === 'system' || role === 'developer') {
      const text = await renderParts(message.content, false);
      if (text) systemParts.push(text);
      continue;
    }
    seenNonSystem = true;
    const text = await renderParts(message.content, role === 'user' && index >= turnStart);
    if (role === 'user') {
      blocks.push(`User: ${text}`);
    } else if (role === 'assistant') {
      let output = 'Assistant:';
      if (text) output += ` ${text}`;
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (!call || typeof call !== 'object') continue;
          const fn = call.function && typeof call.function === 'object' ? call.function : {};
          const name = String(fn.name || call.name || '').trim();
          let args = fn.arguments;
          if (args === undefined || args === null) args = '{}';
          if (typeof args !== 'string') {
            try {
              args = JSON.stringify(args);
            } catch {
              args = '{}';
            }
          }
          output += `\n[Assistant called tool ${name} (call_id=${String(call.id || '')}) with arguments: ${args}]`;
        }
      }
      blocks.push(output);
    } else if (role === 'tool' || role === 'function') {
      const callId = String(message.tool_call_id || '');
      const name = String(message.name || callNames.get(callId) || '');
      blocks.push(`Tool result (call_id=${callId}${name ? `, name=${name}` : ''}):\n${text}`);
    } else {
      blocks.push(`${role}: ${text}`);
    }
  }

  if (!seenNonSystem || blocks.length === 0) {
    throw new UpstreamError(400, 'messages 里没有可发送给 Trae 的内容', { code: 'trae_invalid_request' });
  }
  return { prompt: blocks.join('\n\n'), systemPrompt: systemParts.join('\n\n'), imageIds };
}

// ---------------------------------------------------------------------------
// tools → mcp_tool_list
// ---------------------------------------------------------------------------

export function buildToolSpecs(payload: any) {
  const empty = () => ({ mcpToolList: [] as any[], mcpToolName: {} as Record<string, string[]>, allowedNames: [] as string[] });
  let choiceName = '';
  const choice = payload?.tool_choice;
  if (typeof choice === 'string') {
    const value = choice.trim().toLowerCase();
    if (value === 'none') return empty();
    if (value && !['auto', 'required', 'any'].includes(value)) choiceName = choice.trim();
  } else if (choice && typeof choice === 'object') {
    if (String(choice.type || '').toLowerCase() === 'none') return empty();
    const fn = choice.function && typeof choice.function === 'object' ? choice.function : choice;
    choiceName = String(fn.name || '').trim();
  }

  const tools = Array.isArray(payload?.tools) ? payload.tools : [];
  const specs: any[] = [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool;
    const name = String(fn.name || '').trim();
    if (!name || seen.has(name) || (choiceName && name !== choiceName)) continue;
    let schema = '{"type":"object","properties":{}}';
    const parameters = fn.parameters;
    if (typeof parameters === 'string') {
      try {
        const parsed = JSON.parse(parameters);
        if (parsed && typeof parsed === 'object') schema = parameters;
      } catch {
        /* 参数不是 JSON，退回空 schema */
      }
    } else if (parameters && typeof parameters === 'object') {
      try {
        schema = JSON.stringify(parameters);
      } catch {
        /* 保留空 schema */
      }
    }
    specs.push({
      name,
      full_label: `client_${name}`,
      description: typeof fn.description === 'string' ? fn.description : '',
      input_schema: schema,
    });
    names.push(name);
    seen.add(name);
  }
  if (!specs.length) return empty();
  return {
    mcpToolList: [{ server_name: 'client', defer_loading_server_name: 'client', tools: specs }],
    mcpToolName: { client: names },
    allowedNames: names,
  };
}

// ---------------------------------------------------------------------------
// conversation_id / 请求体
// ---------------------------------------------------------------------------

function firstUserText(messages: any[]): string {
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (String(message.role || '').trim().toLowerCase() !== 'user') continue;
    const parts: string[] = [];
    for (const part of contentParts(message.content)) {
      const text = partText(part);
      if (text) parts.push(text);
    }
    const joined = parts.join('\n').trim();
    if (joined) return joined;
  }
  try {
    return JSON.stringify(messages.slice(0, 1));
  } catch {
    return 'empty';
  }
}

function deriveConversationId(messages: any[], scope: string): string {
  const basis = `trae-agent-v3|${BOOT_SALT}|${scope}|${firstUserText(messages)}`;
  const digest = crypto.createHash('sha256').update(basis).digest();
  const raw = Buffer.from(digest.subarray(0, 16));
  raw[6] = (raw[6] & 0x0f) | 0x40;
  raw[8] = (raw[8] & 0x3f) | 0x80;
  const value = raw.toString('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

function mapReasoningLevel(effort: any): string {
  if (effort === undefined || effort === null || effort === '') return 'high';
  const value = String(effort).toLowerCase();
  if (value === 'off' || value === 'none') return '';
  if (value === 'minimal' || value === 'low' || value === 'light') return 'light';
  if (value === 'medium' || value === 'high') return 'high';
  if (value === 'xhigh' || value === 'max' || value === 'extra_high') return 'extra_high';
  return 'high';
}

async function buildAgentRequestBody(account: Account, credential: any, payload: any) {
  const model = typeof payload?.model === 'string' ? payload.model.trim() : '';
  if (!model) throw new UpstreamError(400, '缺少 model', { code: 'trae_invalid_request' });
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const flatten = await flattenMessages(messages, (data, mime) => uploadTraeImage(credential, data, mime));
  const tools = buildToolSpecs(payload);
  const now = Date.now();
  const today = beijingDate(now);
  const weekday = WEEKDAY_NAMES[beijingWeekday(now)] || 'Sunday';
  const uid = String(credential.userId || account.profile?.uid || '');
  const deviceId = effectiveDeviceId(credential);
  const variables: Record<string, unknown> = { ...TRAE_AGENT_VARIABLES };
  variables.powered_by = model;
  variables.date = today;
  variables.current_time = `${today.replace(/-/gu, '')} 00:00:00, ${weekday}`;
  variables.custom_agent_prompt = flatten.systemPrompt || null;
  variables.unique_user_id = deviceId || uid;
  variables.raw_input = flatten.prompt;
  variables.input = flatten.prompt;

  const queryItems: any[] = [{ type: 'text', data: { content: flatten.prompt } }];
  const userMessages: any[] = [{ type: 'text', text_content: flatten.prompt }];
  for (const id of flatten.imageIds) {
    queryItems.push({ type: 'image', data: { image_id: id } });
    userMessages.push({ type: 'image', image_id: id });
  }
  const query = JSON.stringify(queryItems);
  const rawRules = flatten.systemPrompt
    ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flatten.systemPrompt, rule_type: 'always_apply' }]
    : [];
  const body: Record<string, any> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveConversationId(messages, String(account.id || uid)),
    session_id: hex(12),
    user_id: uid,
    device_id: deviceId,
    ide_version: TRAE_APP_VERSION || '3.4.44',
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.token, user_scope: 'marscode' },
    query,
    user_input: { id: hex(12), messages: userMessages, query },
    history_id_list: [],
    missing_history: null,
    available_tool_list: [],
    mcp_tool_list: tools.mcpToolList,
    mcp_tool_name: tools.mcpToolName,
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: rawRules,
  };
  const effort = mapReasoningLevel(payload?.reasoning_effort);
  if (effort) body.reasoning_effort_level = effort;
  return { body, allowedNames: tools.allowedNames };
}

// ---------------------------------------------------------------------------
// tool call 合并 / 拆 run_mcp
// ---------------------------------------------------------------------------

function mergeToolArgs(fragments: any[]): Record<string, any> {
  const slots = new Map<string, { s: string; raw: any; hasRaw: boolean; isStr: boolean }>();
  const order: string[] = [];
  for (const fragment of fragments) {
    let object: any = null;
    if (fragment && typeof fragment === 'object' && !Array.isArray(fragment)) {
      object = fragment;
    } else if (typeof fragment === 'string') {
      try {
        const parsed = JSON.parse(fragment);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) object = parsed;
      } catch {
        /* 非 JSON 片段忽略 */
      }
    }
    if (!object) continue;
    for (const [key, value] of Object.entries(object)) {
      let slot = slots.get(key);
      if (!slot) {
        slot = { s: '', raw: undefined, hasRaw: false, isStr: false };
        slots.set(key, slot);
        order.push(key);
      }
      if (typeof value === 'string') {
        if (!value) {
          if (!slot.isStr && !slot.hasRaw) slot.isStr = true;
          continue;
        }
        slot.isStr = true;
        if (slot.s && value.startsWith(slot.s)) slot.s = value;
        else slot.s += value;
      } else if (value !== null && value !== undefined) {
        slot.raw = value;
        slot.hasRaw = true;
        slot.isStr = false;
      }
    }
  }
  if (!order.length) {
    for (let i = fragments.length - 1; i >= 0; i -= 1) {
      const value = fragments[i];
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch {
          /* 继续往前找 */
        }
      }
    }
    return {};
  }
  const out: Record<string, any> = {};
  for (const key of order) {
    const slot = slots.get(key)!;
    if (slot.isStr) out[key] = slot.s;
    else if (slot.hasRaw) out[key] = slot.raw;
  }
  return out;
}

function unwrapToolCall(name: string, args: Record<string, any>, allowed: Set<string>): [string, Record<string, any>] {
  if (name === 'run_mcp') {
    let inner = typeof args.tool_name === 'string' ? args.tool_name : typeof args.name === 'string' ? args.name : '';
    if (inner) {
      inner = inner.trim();
      if (allowed.size && !allowed.has(inner) && inner.startsWith('client_') && allowed.has(inner.slice(7))) {
        inner = inner.slice(7);
      }
      let realArgs: any = args.args !== undefined ? args.args : args.arguments;
      if (typeof realArgs === 'string') {
        if (!realArgs.trim()) realArgs = {};
        else {
          try {
            realArgs = JSON.parse(realArgs);
          } catch {
            realArgs = { arguments: realArgs };
          }
        }
      }
      if (!realArgs || typeof realArgs !== 'object' || Array.isArray(realArgs)) realArgs = {};
      return [inner, realArgs];
    }
  }
  return [name, args && typeof args === 'object' && !Array.isArray(args) ? args : {}];
}

function finalizeToolCalls(
  slots: Map<string, ToolSlot>,
  order: string[],
  allowed: Set<string>,
): any[] {
  const calls: any[] = [];
  for (const key of order) {
    const slot = slots.get(key);
    if (!slot) continue;
    const [name, args] = unwrapToolCall(slot.name, mergeToolArgs(slot.fragments), allowed);
    if (!name) continue;
    let encoded = '{}';
    try {
      encoded = JSON.stringify(args ?? {});
    } catch {
      encoded = '{}';
    }
    calls.push({
      index: calls.length,
      id: slot.id || `call_${hex(12)}`,
      type: 'function',
      function: { name, arguments: encoded },
    });
  }
  return calls;
}

// ---------------------------------------------------------------------------
// SSE 解码
// ---------------------------------------------------------------------------

function parseSseFrame(frame: string): { event: string; data: any } {
  let event = '';
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/u)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  let raw = dataLines.join('\n');
  if (!event && !dataLines.length && frame.trim().startsWith('{')) raw = frame.trim();
  if (!raw.trim()) return { event, data: null };
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: raw };
  }
}

function errorOfData(data: any): { code: string; message: string } {
  let code: any = null;
  let message = '';
  if (data && typeof data === 'object') {
    code = data.code ?? null;
    message = String(data.message || data.msg || '');
    if (data.error && typeof data.error === 'object') {
      if (code === null || code === undefined) code = data.error.code ?? null;
      if (!message) message = String(data.error.message || '');
    } else if (data.error && typeof data.error === 'string') {
      if (!message) message = data.error;
    }
  } else if (typeof data === 'string') {
    message = data;
  }
  if (!message) message = code === null || code === undefined ? 'Trae upstream error' : String(code);
  return { code: code === null || code === undefined ? '' : String(code), message };
}

function mapFinishReason(reason: string): string {
  const value = String(reason || '').toLowerCase();
  if (value === 'end_turn') return 'stop';
  if (value === 'tool_use') return 'tool_calls';
  if (value === 'max_tokens') return 'length';
  return value;
}

export function mapTraeTokenUsage(data: any): any | null {
  const source = data && typeof data === 'object' && data.usage && typeof data.usage === 'object' ? data.usage : data;
  if (!source || typeof source !== 'object' || typeof source.prompt_tokens !== 'number') return null;
  const counter = (value: any) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
  const cacheRead = counter(source.cache_read_input_tokens);
  const cacheWrite = counter(source.cache_creation_input_tokens);
  const details: Record<string, number> = {};
  if (cacheRead !== undefined) details.cached_tokens = cacheRead;
  if (cacheWrite !== undefined) details.cache_write_tokens = cacheWrite;
  return {
    prompt_tokens: source.prompt_tokens,
    completion_tokens: typeof source.completion_tokens === 'number' ? source.completion_tokens : 0,
    total_tokens: typeof source.total_tokens === 'number' ? source.total_tokens : 0,
    ...(typeof source.reasoning_tokens === 'number' ? { completion_tokens_details: { reasoning_tokens: source.reasoning_tokens } } : {}),
    ...(Object.keys(details).length ? { prompt_tokens_details: details } : {}),
  };
}

function mergeUsage(previous: any | null, incoming: any): any {
  if (!incoming) return previous;
  const next: any = previous ? { ...previous } : {};
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'prompt_tokens_details' || key === 'completion_tokens_details') {
      next[key] = { ...(previous?.[key] || {}), ...(value as any) };
    } else {
      next[key] = value;
    }
  }
  if (typeof next.total_tokens !== 'number' || next.total_tokens === 0) {
    next.total_tokens = (Number(next.prompt_tokens) || 0) + (Number(next.completion_tokens) || 0);
  }
  return next;
}

async function* readAgentEvents(
  stream: any,
  allowedNames: string[],
  onUsage: (usage: any) => void,
): AsyncGenerator<AgentEvent> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const slots = new Map<string, ToolSlot>();
  const order: string[] = [];
  const allowed = new Set(allowedNames);
  let usage: any = null;
  let finishReason = '';
  let sawTurnCompletion = false;
  let sawText = false;
  let sawReasoning = false;
  let firstEvent = true;

  const handleFrame = (frame: string): AgentEvent[] => {
    if (!frame.trim()) return [];
    const { event, data } = parseSseFrame(frame);
    if (firstEvent) {
      firstEvent = false;
      const looksLikeError =
        (event === '' && data && typeof data === 'object' && (data.code !== undefined || data.error !== undefined)) ||
        event === 'error';
      if (looksLikeError) {
        const detail = errorOfData(data);
        throw new AgentStreamError(detail.message, detail.code);
      }
    }
    if (event === 'error') {
      const detail = errorOfData(data);
      throw new AgentStreamError(detail.message, detail.code);
    }
    if (!data || typeof data !== 'object') return [];

    if (event === 'thought') {
      const reasoning = typeof data.reasoning_content === 'string' ? data.reasoning_content : '';
      const content = typeof data.thought === 'string' ? data.thought : '';
      if (reasoning) sawReasoning = true;
      if (content) sawText = true;
      return reasoning || content ? [{ type: 'delta', content, reasoning }] : [];
    }
    if (event === 'output' || event === 'message') {
      const reasoning = typeof data.reasoning_content === 'string' ? data.reasoning_content : '';
      const content = typeof data.response === 'string' ? data.response : typeof data.content === 'string' ? data.content : '';
      if (reasoning) sawReasoning = true;
      if (content) sawText = true;
      return reasoning || content ? [{ type: 'delta', content, reasoning }] : [];
    }
    if (event === 'tool_call') {
      const id = String(data.toolcall_id || data.tool_call_id || data.toolCallId || '').trim();
      const name = String(data.tool_name || data.name || '').trim();
      if (!id && !name) return [];
      const key = id || `name:${name}`;
      let slot = slots.get(key);
      if (!slot) {
        slot = { id, name, fragments: [] };
        slots.set(key, slot);
        order.push(key);
      }
      if (name) slot.name = name;
      const args = data.arguments !== undefined ? data.arguments : data.args;
      if (args !== undefined && args !== null && args !== '') slot.fragments.push(args);
      return [];
    }
    if (event === 'token_usage') {
      const mapped = mapTraeTokenUsage(data);
      if (mapped) {
        usage = mergeUsage(usage, mapped);
        onUsage(usage);
      }
      return [];
    }
    if (event === 'turn_completion') {
      sawTurnCompletion = true;
      const reason = String(data.finish_reason || data.stop_reason || '').trim();
      if (reason) {
        const mapped = mapFinishReason(reason);
        if (['stop', 'tool_calls', 'length', 'content_filter'].includes(mapped)) finishReason = mapped;
      }
      return [];
    }
    if (event === 'done' || event === 'chat_done') {
      sawTurnCompletion = true;
      const reason = String(data.finish_reason || data.stop_reason || '').trim();
      if (reason) finishReason = mapFinishReason(reason);
      return [];
    }
    return [];
  };

  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let match = /\r?\n\r?\n/u.exec(buffer);
    while (match) {
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      for (const event of handleFrame(frame)) yield event;
      match = /\r?\n\r?\n/u.exec(buffer);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const event of handleFrame(buffer)) yield event;
  }

  const toolCalls = finalizeToolCalls(slots, order, allowed);
  const visible = sawText || sawReasoning;
  if (!sawTurnCompletion) {
    throw new AgentStreamError(visible || toolCalls.length ? 'Trae 流在 turn_completion 前结束' : 'Trae 流没有返回内容', 'truncated');
  }
  if (!visible && toolCalls.length === 0) {
    throw new AgentStreamError('Trae 流没有返回内容', 'empty');
  }
  let finalReason = finishReason;
  if (toolCalls.length > 0) {
    finalReason = finishReason === 'length' ? 'length' : 'tool_calls';
  } else if (!finalReason) {
    finalReason = 'stop';
  }
  yield { type: 'final', toolCalls, finishReason: finalReason, usage };
}

// ---------------------------------------------------------------------------
// OpenAI 帧
// ---------------------------------------------------------------------------

function openAiChunk(id: any, model: any, delta: any, finishReason?: any, usage?: any) {
  const chunk: any = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: finishReason === undefined
      ? [{ index: 0, delta, finish_reason: null }]
      : [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function openAiErrorChunk(message: string) {
  return `data: ${JSON.stringify({ error: { message, type: 'trae_upstream_error', code: 'trae_error' } })}\n\n`;
}

function errorFromResponse(status: number, text: string) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const detail = errorOfData(parsed);
      return detail;
    }
  } catch {
    /* 非 JSON 错误体 */
  }
  return { code: '', message: text || `HTTP ${status}` };
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

export async function chatTrae(account: Account, request: ChatRequest): Promise<ChatOutcome> {
  const started = Date.now();
  const payload = request.body || {};
  const requestedModel = typeof payload.model === 'string' ? payload.model : '';
  if (!requestedModel) throw new UpstreamError(400, '缺少 model', { code: 'trae_invalid_request' });
  const completionId = `chatcmpl-tre-${crypto.randomUUID().replace(/-/gu, '').slice(0, 20)}`;
  const wantsStream = payload.stream !== false;

  const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

  const credentialFor = async (forceRefresh = false) => {
    try {
      return await usableCredential(account, refreshTraeCredential, forceRefresh ? { forceRefresh: true } : {});
    } catch (error: any) {
      log(`trae chat credential error: ${error.message}`);
      throw asCredentialError(error, 'Trae 凭据不可用') ?? new UpstreamError(502, error.message, { code: 'trae_no_credential' });
    }
  };

  const prepare = async (credential: any) => {
    try {
      const built = await buildAgentRequestBody(account, credential, payload);
      const encrypted = masticateEncrypt(JSON.stringify(built.body));
      return {
        body: encrypted.body,
        headers: traeHeaders(credential, { pin: encrypted.pin, requestedAt: encrypted.requestedAt }),
        allowedNames: built.allowedNames,
      };
    } catch (error: any) {
      if (error instanceof UpstreamError) throw error;
      throw new UpstreamError(502, `Trae 请求构造失败：${error.message}`, { code: 'trae_prepare' });
    }
  };

  const send = async (headers: Record<string, string>, body: string) => {
    try {
      return await traeFetch(`${AGENT_BASE}${CREATE_TASK_PATH}`, { method: 'POST', headers, body, signal });
    } catch (error: any) {
      log(`trae chat transport error: ${error.message}`);
      throw new UpstreamError(502, `Trae 请求发送失败：${error.message}`, { code: 'trae_transport' });
    }
  };

  let credential = await credentialFor();
  let prepared = await prepare(credential);
  let response = await send(prepared.headers, prepared.body);

  if (response.status === 401) {
    log('trae chat got 401; refreshing credential and retrying once');
    await response.text().catch(() => '');
    credential = await credentialFor(true);
    prepared = await prepare(credential);
    response = await send(prepared.headers, prepared.body);
  }

  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 2000);
    log(`trae chat upstream http ${response.status}: ${text.slice(0, 400)}`);
    const detail = errorFromResponse(response.status, text);
    throw new UpstreamError(response.status, `Trae upstream http ${response.status}: ${text}`, {
      code: detail.code ? `trae_${response.status}_${detail.code}` : `trae_${response.status}`,
    });
  }
  if (!response.body) throw new UpstreamError(502, 'Trae 响应没有 body', { code: 'trae_empty_response' });

  let usage: any = null;
  const onStreamUsage = (next: any) => {
    usage = next;
  };
  const bodyStream = readAgentEvents(response.body, prepared.allowedNames, onStreamUsage);

  if (wantsStream) {
    const stream = (async function* (): AsyncGenerator<string> {
      let sawToolCall = false;
      try {
        for await (const event of bodyStream) {
          if (event.type === 'delta') {
            const delta: any = {};
            if (event.reasoning) delta.reasoning_content = event.reasoning;
            if (event.content) delta.content = event.content;
            if (Object.keys(delta).length) yield openAiChunk(completionId, requestedModel, delta);
            continue;
          }
          for (const call of event.toolCalls) {
            sawToolCall = true;
            yield openAiChunk(completionId, requestedModel, {
              tool_calls: [{ index: call.index, id: call.id, type: 'function', function: call.function }],
            });
          }
          yield openAiChunk(completionId, requestedModel, {}, event.finishReason);
          if (event.usage) {
            yield `data: ${JSON.stringify({
              id: completionId,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: requestedModel,
              choices: [],
              usage: event.usage,
            })}\n\n`;
          }
          yield 'data: [DONE]\n\n';
        }
      } catch (error: any) {
        if (error?.name === 'AgentStreamError') {
          log(`trae chat stream error: ${error.message}${error.code ? ` (code ${error.code})` : ''}`);
          yield openAiErrorChunk(error.message);
          yield 'data: [DONE]\n\n';
        } else {
          log(`trae chat stream error: ${error.message}`);
          throw error;
        }
      } finally {
        request.onUsage?.(usage);
        log(
          `trae chat done account=${account.id} model=${requestedModel} tools=${sawToolCall} status=done ${Date.now() - started}ms`,
        );
      }
    })();
    return {
      kind: 'stream',
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
      body: stream,
    };
  }

  const content: string[] = [];
  const reasoning: string[] = [];
  let final: AgentFinal | null = null;
  try {
    for await (const event of bodyStream) {
      if (event.type === 'delta') {
        if (event.content) content.push(event.content);
        if (event.reasoning) reasoning.push(event.reasoning);
      } else {
        final = event;
      }
    }
  } catch (error: any) {
    if (error?.name === 'AgentStreamError') {
      log(`trae chat failed account=${account.id} model=${requestedModel}: ${error.message}`);
      throw new UpstreamError(502, error.message, { code: 'trae_upstream_error' });
    }
    throw error;
  } finally {
    request.onUsage?.(usage);
  }
  if (!final) throw new UpstreamError(502, 'Trae 流没有正常结束', { code: 'trae_upstream_error' });
  const toolCalls = final.toolCalls.map((call) => ({
    id: call.id,
    type: call.type,
    function: call.function,
  }));
  const message: any = {
    role: 'assistant',
    content: content.join(''),
    ...(reasoning.length ? { reasoning_content: reasoning.join('') } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
  const result = {
    id: completionId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: final.finishReason }],
    ...(final.usage ? { usage: final.usage } : {}),
  };
  log(`trae chat done account=${account.id} model=${requestedModel} content=${content.join('').length > 0} tools=${toolCalls.length} status=200 ${Date.now() - started}ms`);
  return { kind: 'json', status: 200, body: result };
}

// ---------------------------------------------------------------------------
// 探测 / 登录后验证
// ---------------------------------------------------------------------------

export async function probeChatCapability(credential: any): Promise<ChatProbeResult> {
  const { fetchModels } = await import('./models.ts');
  const models = await fetchModels(credential);
  const model = models.find((item) => /deepseek/iu.test(item.id)) || models[0];
  if (!model) return { ok: false, code: 'no_model', reason: 'model' };
  const accountLike = {
    id: String(credential.userId || 'probe'),
    profile: { uid: credential.userId },
  } as unknown as Account;
  const built = await buildAgentRequestBody(accountLike, credential, {
    model: model.id,
    messages: [{ role: 'user', content: 'ping' }],
    stream: true,
  });
  const encrypted = masticateEncrypt(JSON.stringify(built.body));
  const headers = traeHeaders(credential, { pin: encrypted.pin, requestedAt: encrypted.requestedAt });
  let response: Response;
  try {
    response = await traeFetch(`${AGENT_BASE}${CREATE_TASK_PATH}`, {
      method: 'POST',
      headers,
      body: encrypted.body,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (error: any) {
    throw new UpstreamError(502, `Trae 探测请求失败：${error.message}`, { code: 'trae_transport' });
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 1000);
    const detail = errorFromResponse(response.status, text);
    const access = response.status === 403 || response.status === 401 || detail.code === '4011' || /access_rejected/iu.test(text);
    return {
      ok: false,
      code: detail.code || `http_${response.status}`,
      reason: access ? 'access' : 'model',
    };
  }
  try {
    let sawContent = false;
    for await (const event of readAgentEvents(response.body!, built.allowedNames, () => {})) {
      if (event.type === 'delta' && (event.content || event.reasoning)) sawContent = true;
      if (event.type === 'final') {
        if (sawContent || event.toolCalls.length > 0) return { ok: true, code: '', reason: 'model' };
      }
    }
    return { ok: sawContent, code: sawContent ? '' : 'no_output', reason: 'model' };
  } catch (error: any) {
    if (error?.name === 'AgentStreamError') {
      return { ok: false, code: error.code || 'stream_error', reason: 'access' };
    }
    throw error;
  }
}

export async function probeAccountChat(account: Account): Promise<ChatProbeResult> {
  const credential = await usableCredential(account, refreshTraeCredential);
  return probeChatCapability(credential);
}
