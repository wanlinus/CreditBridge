// create_agent_task 只收上游 image_id：先把当前轮的内联图片传上去，再在 user_input 里引用。
// 历史轮次的图不再重传（否则模型会把旧截图当新附件），只留占位文本。

import crypto from 'node:crypto';
import { crc32 } from 'node:zlib';

import { UpstreamError } from '../../shared/upstream-error.ts';
import { AGENT_BASE, traeHeaders } from './auth.ts';
import { traeFetch } from './http2.ts';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url';
const COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result';
const UPLOAD_TIMEOUT_MS = 60_000;
const IMAGE_CACHE_LIMIT = 256;
const imageCache = new Map<string, string>();

function invalidImage(message: string) {
  return new UpstreamError(400, message, { code: 'trae_invalid_image' });
}

export function parseInlineImage(rawUrl: string, limitBytes: number) {
  const value = String(rawUrl || '').trim();
  if (!value) throw invalidImage('图片 URL 为空');
  if (!value.startsWith('data:')) {
    throw invalidImage('Trae 新版对话只支持内联 data URL 图片，不支持远程 URL');
  }
  const comma = value.indexOf(',');
  if (comma < 0) throw invalidImage('图片 data URL 格式不对');
  const header = value.slice(5, comma).toLowerCase();
  const matched = /^image\/(png|jpeg|webp|gif);base64$/u.exec(header);
  if (!matched) throw invalidImage('只支持 png / jpeg / webp / gif 的 base64 图片');
  const mime = `image/${matched[1]}`;
  const encoded = value.slice(comma + 1);
  if (encoded.length > Math.ceil(limitBytes / 3) * 4) throw invalidImage('图片超过大小上限');
  const data = Buffer.from(encoded, 'base64');
  if (!data.length) throw invalidImage('图片内容为空');
  if (data.length > limitBytes) throw invalidImage('图片超过大小上限');
  return { data, mime, ext: MIME_TO_EXT[mime] };
}

function unwrapEnvelope(document: any): any {
  if (!document || typeof document !== 'object') return {};
  for (const key of ['Result', 'result', 'data', 'Data']) {
    const inner = document[key];
    if (!inner || typeof inner !== 'object') continue;
    if (
      inner.store_infos !== undefined ||
      inner.upload_hosts !== undefined ||
      inner.success_oids !== undefined ||
      inner.override_resource_id !== undefined ||
      inner.overrideResourceId !== undefined ||
      inner.uploadHosts !== undefined ||
      inner.session_key !== undefined ||
      inner.sessionKey !== undefined
    ) {
      return inner;
    }
  }
  return document;
}

function firstUploadHost(value: any): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) return item.trim();
    if (item && typeof item === 'object') {
      for (const key of ['host', 'url', 'upload_host', 'domain']) {
        if (typeof item[key] === 'string' && item[key].trim()) return item[key].trim();
      }
    }
  }
  return '';
}

function findOverrideId(value: any): string {
  if (Array.isArray(value)) {
    for (const inner of value) {
      const found = findOverrideId(inner);
      if (found) return found;
    }
  } else if (value && typeof value === 'object') {
    for (const key of ['override_resource_id', 'overrideResourceId']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    for (const inner of Object.values(value)) {
      const found = findOverrideId(inner);
      if (found) return found;
    }
  }
  return '';
}

async function postJson(credential: any, pathname: string, payload: any): Promise<any> {
  const response = await traeFetch(`${AGENT_BASE}${pathname}`, {
    method: 'POST',
    headers: { ...traeHeaders(credential), Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new UpstreamError(502, `Trae 图片上传接口失败（HTTP ${response.status}）：${text.slice(0, 160)}`, {
      code: 'trae_image_upload',
    });
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** 上传一张当前轮图片，返回 create_agent_task 可引用的 image_id。 */
export async function uploadTraeImage(credential: any, data: Buffer, mime: string): Promise<string> {
  const ext = MIME_TO_EXT[mime];
  if (!ext) throw invalidImage(`不支持的图片类型：${mime}`);
  const cacheKey = `${credential?.userId || ''}:${crypto.createHash('sha256').update(data).digest('hex')}`;
  const cached = imageCache.get(cacheKey);
  if (cached) return cached;

  const envelope = unwrapEnvelope(
    await postJson(credential, UPLOAD_URL_PATH, {
      targets: [`${crypto.randomUUID()}.${ext}`],
      biz_type: 'image',
    }),
  );
  const store = Array.isArray(envelope.store_infos) && envelope.store_infos[0] && typeof envelope.store_infos[0] === 'object'
    ? envelope.store_infos[0]
    : {};
  const storeUri = store.store_uri || store.storeUri || '';
  const authorization = store.auth || store.Authorization || '';
  const sessionKey = envelope.session_key || envelope.sessionKey || '';
  let override = store.override_resource_id || store.overrideResourceId || findOverrideId(envelope);
  if (typeof storeUri !== 'string' || !storeUri) {
    throw new UpstreamError(502, 'Trae 图片上传接口没有返回 store_uri', { code: 'trae_image_upload' });
  }

  let putUrl = storeUri;
  if (!/^https?:\/\//u.test(putUrl)) {
    let host = firstUploadHost(envelope.upload_hosts) || firstUploadHost(envelope.uploadHosts);
    if (!host) throw new UpstreamError(502, 'Trae 图片上传接口没有返回 upload_hosts', { code: 'trae_image_upload' });
    if (!host.includes('://')) host = `https://${host}`;
    putUrl = `${host.replace(/\/+$/u, '')}/${storeUri.replace(/^\/+/u, '')}`;
  }

  // 对象存储上传域名不支持 HTTP/2，PUT 仍走 HTTP/1.1。
  const put = await fetch(putUrl, {
    method: 'PUT',
    headers: {
      ...(authorization ? { Authorization: authorization } : {}),
      'Content-CRC32': crc32(data).toString(16).padStart(8, '0'),
      'Content-Type': mime,
    },
    body: data,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!put.ok) {
    const text = await put.text().catch(() => '');
    throw new UpstreamError(502, `Trae 图片上传失败（HTTP ${put.status}）：${text.slice(0, 160)}`, {
      code: 'trae_image_upload',
    });
  }
  await put.text().catch(() => '');

  try {
    const committed = await postJson(credential, COMMIT_PATH, {
      oids: [storeUri],
      success_oids: [storeUri],
      session_key: sessionKey,
      biz_type: 'image',
    });
    const found = findOverrideId(committed);
    if (found) override = found;
  } catch {
    // commit 是 best-effort：PUT 已成功时不让它把整次对话判失败。
  }

  const imageId = override || storeUri;
  if (imageCache.size >= IMAGE_CACHE_LIMIT) {
    const first = imageCache.keys().next().value;
    if (first !== undefined) imageCache.delete(first);
  }
  imageCache.set(cacheKey, imageId);

  return imageId;
}
