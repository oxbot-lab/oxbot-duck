// 局域网传输：浏览器经 WebSocket（/ws/bridge）连 RK3566 网关，二进制帧与串口完全一致（OX 帧）。
// 同时附带 CompanionChannel（HTTP POST /api/radxa/rpc 与流媒体基地址 httpBase），供头部感知与第一视角控制使用。

import type { CompanionChannel, Transport, TransportEvents } from './transport';

export const DEFAULT_LAN_PORT = 8080;

export interface LanEndpoint {
  httpBase: string;
  wsUrl: string;
  hostLabel: string;
}

export interface DiscoveredCompanion {
  hostname: string;
  mdns_host: string;
  ip: string;
  ips?: string[];
  port: number;
  endpoint: string;
  mdns_endpoint: string;
  serial: string;
  source: string;
  self?: boolean;
}

export class LanConnectError extends Error {
  constructor(message = 'LAN gateway connection failed') {
    super(message);
    this.name = 'LanConnectError';
  }
}

export class LanHttpsMixedContentError extends Error {
  constructor(message = 'HTTPS page blocked cleartext LAN WebSocket') {
    super(message);
    this.name = 'LanHttpsMixedContentError';
  }
}

/**
 * 把开发板主机名规范成友好的品牌名称：
 * 如 "oxbot-duck-44d2" → "Oxbot Duck · 44d2"；默认镜像名 "radxa-zero3" → "Oxbot Duck"。
 */
export function formatCompanionName(hostname: string | null | undefined): string {
  const clean = (hostname ?? '').trim().replace(/\.local\.?$/i, '');
  if (!clean || /^(?:radxa(?:-zero3)?|armbian|localhost|rk3566)$/i.test(clean)) {
    return 'Oxbot Duck';
  }
  const m = /^(?:oxbot-duck|oxduck|microduck)(?:-(.+))?$/i.exec(clean);
  if (m) {
    return m[1] ? `Oxbot Duck · ${m[1]}` : 'Oxbot Duck';
  }
  return clean;
}

/**
 * 把用户输入的地址（如 "192.168.1.94"、"192.168.1.94:8080"、"oxbot-duck-44d2.local"、"ws://..."）
 * 统一规范成 httpBase、wsUrl 与显示名称。
 */
export function normalizeLanEndpoint(raw: string): LanEndpoint {
  let input = raw.trim();
  if (!input) {
    throw new LanConnectError('empty LAN host');
  }
  if (/^wss?:\/\//i.test(input)) {
    input = input.replace(/^ws/i, 'http');
  } else if (!/^https?:\/\//i.test(input)) {
    input = `http://${input}`;
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new LanConnectError(`invalid LAN host: ${raw}`);
  }
  if (!url.hostname) {
    throw new LanConnectError(`invalid LAN host: ${raw}`);
  }
  const rawHadPort = /:\d+(?:\/|$)/.test(raw.trim());
  if (!url.port && !rawHadPort) {
    url.port = String(DEFAULT_LAN_PORT);
  }

  const httpProto = url.protocol === 'https:' ? 'https:' : 'http:';
  const wsProto = httpProto === 'https:' ? 'wss:' : 'ws:';
  const host = url.host;
  return {
    httpBase: `${httpProto}//${host}`,
    wsUrl: `${wsProto}//${host}/ws/bridge`,
    hostLabel: host,
  };
}

/**
 * 通过本地地面站开发/预览后台（/api/radxa/discover）执行 mDNS（_oxbot_duck._tcp.local.）与 USB 直连（10.55.0.1）自动发现。
 * 纯静态公网服务器没有该接口时安静返回空数组。
 */
export async function discoverLanCompanions(origin?: string): Promise<DiscoveredCompanion[]> {
  const base = origin ?? (typeof location !== 'undefined' ? location.origin : '');
  if (!/^https?:\/\//i.test(base) || typeof fetch !== 'function') {
    return [];
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1600);
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/radxa/discover`, {
      method: 'GET',
      signal: ctrl.signal,
    });
    if (!res.ok) {
      return [];
    }
    const body = (await res.json()) as { ok?: boolean; result?: { devices?: DiscoveredCompanion[] } };
    if (body?.ok && Array.isArray(body.result?.devices)) {
      return body.result.devices;
    }
    return [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export class WebSocketTransport implements Transport {
  readonly port = 'lan' as const;
  readonly simulated = false;
  readonly name: string;
  readonly companion: CompanionChannel;

  private readonly endpoint: LanEndpoint;
  private ws: WebSocket | null = null;
  private events: TransportEvents | null = null;
  private ended = false;
  private rpcSeq = 0;

  constructor(rawHost: string) {
    this.endpoint = normalizeLanEndpoint(rawHost);
    this.name = this.endpoint.hostLabel;
    const httpBase = this.endpoint.httpBase;
    this.companion = {
      kind: 'lan',
      httpBase,
      call: async <T = unknown>(op: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (this.ended || this.ws?.readyState !== WebSocket.OPEN) {
          throw new LanConnectError('LAN session is closed');
        }
        const res = await fetch(`${httpBase}/api/radxa/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: ++this.rpcSeq, op, ...params }),
        });
        const body = (await res.json()) as { ok?: boolean; result?: T; error?: string };
        if (!res.ok || !body.ok) {
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        return body.result as T;
      },
    };
  }

  async start(events: TransportEvents): Promise<void> {
    if (typeof WebSocket === 'undefined') {
      throw new LanConnectError('WebSocket is not supported');
    }
    this.events = events;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.endpoint.wsUrl);
      } catch (err) {
        if (typeof location !== 'undefined' && location.protocol === 'https:' && this.endpoint.wsUrl.startsWith('ws://')) {
          reject(new LanHttpsMixedContentError());
          return;
        }
        reject(new LanConnectError(err instanceof Error ? err.message : 'WebSocket open failed'));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.events = null;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          this.ended = true;
          reject(new LanConnectError('LAN WebSocket connect timeout'));
        }
      }, 4000);

      ws.addEventListener('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      ws.addEventListener('message', (ev: MessageEvent) => {
        if (ev.data instanceof ArrayBuffer) {
          if (ev.data.byteLength > 0) {
            this.events?.data(new Uint8Array(ev.data));
          }
        } else if (ev.data instanceof Uint8Array) {
          if (ev.data.byteLength > 0) {
            this.events?.data(ev.data);
          }
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.events = null;
          this.ended = true;
          if (typeof location !== 'undefined' && location.protocol === 'https:' && this.endpoint.wsUrl.startsWith('ws://')) {
            reject(new LanHttpsMixedContentError());
            return;
          }
          reject(new LanConnectError('LAN WebSocket connection failed'));
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this.events = null;
          this.ended = true;
          reject(new LanConnectError('LAN WebSocket closed during handshake'));
          return;
        }
        this.end(new LanConnectError('LAN WebSocket disconnected'));
      });
    });
  }

  async write(bytes: Uint8Array): Promise<void> {
    const ws = this.ws;
    if (!ws || this.ended || ws.readyState !== WebSocket.OPEN) {
      throw new LanConnectError('LAN WebSocket is not connected');
    }
    ws.send(bytes as Uint8Array<ArrayBuffer>);
  }

  async close(): Promise<void> {
    if (this.ended) {
      return;
    }
    const ws = this.ws;
    this.end(undefined);
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }

  private end(error: unknown): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    const ev = this.events;
    this.events = null;
    ev?.closed(error);
  }
}
