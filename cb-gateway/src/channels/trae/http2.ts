// Trae 官方客户端走 HTTP/2。这里用 node:http2 直连并复用同一 host 的 session；
// TLS 指纹仍是 Node 的，不是 TTNet 的 aha。

import http2 from 'node:http2';
import { Readable } from 'node:stream';
import type { Transform } from 'node:stream';
import * as zlib from 'node:zlib';

export interface TraeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
}

export type TraeFetch = (input: string, init?: TraeFetchInit) => Promise<Response>;

const sessions = new Map<string, http2.ClientHttp2Session>();
const pending = new Map<http2.ClientHttp2Session, number>();

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function forget(origin: string, session: http2.ClientHttp2Session) {
  if (sessions.get(origin) === session) sessions.delete(origin);
}

function retain(session: http2.ClientHttp2Session) {
  pending.set(session, (pending.get(session) || 0) + 1);
  session.ref();
}

function release(session: http2.ClientHttp2Session) {
  const left = (pending.get(session) || 0) - 1;
  if (left > 0) {
    pending.set(session, left);
    return;
  }
  pending.delete(session);
  session.unref();
}

function sessionFor(origin: string) {
  const current = sessions.get(origin);
  if (current && !current.closed && !current.destroyed) return current;
  const session = http2.connect(origin);
  sessions.set(origin, session);
  session.on('error', () => forget(origin, session));
  session.on('close', () => forget(origin, session));
  session.on('goaway', () => {
    forget(origin, session);
    try {
      session.close();
    } catch {
      /* session 已经关了 */
    }
  });
  // 空闲连接不拖住进程；有请求时 retain 再 ref 回来。
  session.unref();
  return session;
}

function decoderFor(encoding: string): Transform | null {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd': {
      const factory = (zlib as any).createZstdDecompress;
      return typeof factory === 'function' ? factory() : null;
    }
    default:
      return null;
  }
}

function acceptedEncodings() {
  const encodings = ['gzip', 'deflate', 'br'];
  if (typeof (zlib as any).createZstdDecompress === 'function') encodings.push('zstd');
  return encodings.join(', ');
}

export async function http2Fetch(input: string, init: TraeFetchInit = {}): Promise<Response> {
  const target = new URL(input);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error(`不支持的协议：${target.protocol}`);
  const signal = init.signal;
  if (signal?.aborted) throw abortError();

  const method = (init.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers || {})) {
    const lower = key.toLowerCase();
    if (['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'host'].includes(lower)) continue;
    headers[lower] = String(value);
  }
  headers[':method'] = method;
  headers[':scheme'] = target.protocol.slice(0, -1);
  headers[':authority'] = target.host;
  headers[':path'] = target.pathname + target.search;
  if (!('accept-encoding' in headers)) headers['accept-encoding'] = acceptedEncodings();
  if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));

  const session = sessionFor(target.origin);
  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let request: http2.ClientHttp2Stream | undefined;
    let decoder: Transform | null = null;
    let releasePending: (() => void) | null = null;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      const error = abortError();
      releasePending?.();
      if (!settled) {
        settled = true;
        cleanup();
        request?.close(http2.constants.NGHTTP2_CANCEL);
        reject(error);
      } else {
        request?.destroy(error);
        decoder?.destroy(error);
      }
    };

    try {
      request = session.request(headers);
    } catch (error) {
      reject(error);
      return;
    }
    const req = request;
    retain(session);
    let released = false;
    releasePending = () => {
      if (released) return;
      released = true;
      release(session);
    };
    req.on('error', (error) => {
      cleanup();
      releasePending?.();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    req.on('close', () => {
      cleanup();
      releasePending?.();
    });
    req.on('response', (incoming) => {
      if (settled) return;
      const status = Number(incoming[':status']) || 0;
      if (status < 200 || status > 599) {
        settled = true;
        cleanup();
        req.close(http2.constants.NGHTTP2_CANCEL);
        reject(new Error(`HTTP/2 状态码不对：${status}`));
        return;
      }
      settled = true;

      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(incoming)) {
        if (key.startsWith(':') || value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, String(item));
        else responseHeaders.set(key, String(value));
      }

      if (status === 204 || status === 205 || status === 304) {
        cleanup();
        req.resume();
        resolve(new Response(null, { status, headers: responseHeaders }));
        return;
      }

      const encoding = String(incoming['content-encoding'] || '').toLowerCase().trim();
      if (encoding && encoding !== 'identity') {
        decoder = decoderFor(encoding.split(',')[0].trim());
        if (!decoder) {
          cleanup();
          req.close(http2.constants.NGHTTP2_CANCEL);
          reject(new Error(`不支持的 content-encoding：${encoding}`));
          return;
        }
        req.on('error', (error) => decoder?.destroy(error));
        decoder.on('error', (error) => req.destroy(error));
        responseHeaders.delete('content-encoding');
        responseHeaders.delete('content-length');
      }

      const body = decoder ? req.pipe(decoder) : req;
      const webBody = Readable.toWeb(body as any) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(webBody, { status, headers: responseHeaders }));
    });

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.end(init.body);
  });
}

let transport: TraeFetch = http2Fetch;

export function traeFetch(input: string, init?: TraeFetchInit) {
  return transport(input, init);
}

/** 测试里换成假 transport（例如转发到 globalThis.fetch）；生产保持 http2。 */
export function setTraeTransport(next: TraeFetch) {
  transport = next;
}

export function closeTraeHttp2Sessions() {
  for (const session of sessions.values()) {
    try {
      session.close();
    } catch {
      /* 已经关了 */
    }
  }
  sessions.clear();
}
