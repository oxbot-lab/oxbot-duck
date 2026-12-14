import dgram from 'node:dgram';
import type { IncomingMessage, ServerResponse } from 'node:http';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { buildStamp } from './scripts/buildStamp.ts';

const MDNS_GROUP = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE_TYPE = '_oxbot_duck._tcp.local.';

interface DiscoveredDevice {
  hostname: string;
  mdns_host: string;
  ip: string;
  ips: string[];
  port: number;
  endpoint: string;
  mdns_endpoint: string;
  serial: string;
  source: string;
  self?: boolean;
}

function encodeDnsName(name: string): Buffer {
  const parts = name.replace(/^\.+|\.+$/g, '').split('.').filter(Boolean);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8').subarray(0, 63);
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeDnsName(buf: Buffer, offset: number): [string, number] {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;
  let hops = 0;
  while (pos < buf.length && hops < 32) {
    hops += 1;
    const len = buf[pos]!;
    if (len === 0) {
      if (!jumped) nextOffset = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return ['', buf.length];
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1]!;
      if (!jumped) {
        nextOffset = pos + 2;
        jumped = true;
      }
      pos = ptr;
      continue;
    }
    pos += 1;
    if (pos + len > buf.length) return ['', buf.length];
    labels.push(buf.subarray(pos, pos + len).toString('utf8'));
    pos += len;
    if (!jumped) nextOffset = pos;
  }
  return [labels.length ? `${labels.join('.')}.` : '', nextOffset];
}

function parseMdnsResponse(buf: Buffer, sourceIp: string): DiscoveredDevice[] {
  if (buf.length < 12) return [];
  const flags = buf.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return [];
  const qdcount = buf.readUInt16BE(4);
  const totalRr = Math.min(64, buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10));
  let pos = 12;
  for (let i = 0; i < qdcount; i++) {
    [, pos] = decodeDnsName(buf, pos);
    pos += 4;
    if (pos > buf.length) return [];
  }
  const srvMap = new Map<string, { target: string; port: number }>();
  const txtMap = new Map<string, Record<string, string>>();
  const aMap = new Map<string, string[]>();
  const instances = new Set<string>();

  for (let i = 0; i < totalRr && pos + 10 <= buf.length; i++) {
    let name: string;
    [name, pos] = decodeDnsName(buf, pos);
    if (!name || pos + 10 > buf.length) break;
    const rtype = buf.readUInt16BE(pos);
    const rdlen = buf.readUInt16BE(pos + 8);
    pos += 10;
    if (pos + rdlen > buf.length) break;
    const rdataStart = pos;
    const rdata = buf.subarray(pos, pos + rdlen);
    pos += rdlen;
    const lname = name.toLowerCase();

    if (rtype === 12 && lname === SERVICE_TYPE) {
      const [inst] = decodeDnsName(buf, rdataStart);
      if (inst) instances.add(inst.toLowerCase());
    } else if (rtype === 33 && rdlen > 6) {
      const port = rdata.readUInt16BE(4);
      const [target] = decodeDnsName(buf, rdataStart + 6);
      srvMap.set(lname, { target: target.toLowerCase(), port });
      if (lname.endsWith(`.${SERVICE_TYPE}`)) instances.add(lname);
    } else if (rtype === 16) {
      const kv: Record<string, string> = {};
      let o = 0;
      while (o < rdata.length) {
        const l = rdata[o]!;
        o += 1;
        if (!l || o + l > rdata.length) break;
        const s = rdata.subarray(o, o + l).toString('utf8');
        o += l;
        const eq = s.indexOf('=');
        if (eq > 0) kv[s.slice(0, eq)] = s.slice(eq + 1);
      }
      txtMap.set(lname, kv);
      if (lname.endsWith(`.${SERVICE_TYPE}`)) instances.add(lname);
    } else if (rtype === 1 && rdlen === 4) {
      const ip = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
      const list = aMap.get(lname) ?? [];
      if (!list.includes(ip)) list.push(ip);
      aMap.set(lname, list);
    }
  }

  const out: DiscoveredDevice[] = [];
  for (const inst of instances) {
    const txt = txtMap.get(inst) ?? {};
    const srv = srvMap.get(inst);
    const port = srv?.port ?? (Number(txt.port) || 8080);
    const ips = [...(srv ? (aMap.get(srv.target) ?? []) : [])];
    if (txt.ip && !ips.includes(txt.ip)) ips.unshift(txt.ip);
    if (sourceIp && sourceIp !== '127.0.0.1' && !ips.includes(sourceIp)) ips.unshift(sourceIp);
    const host = txt.host || inst.split('.')[0] || 'oxduck-rk3566';
    const mdnsHost = txt.mdns || `${host}.local`;
    const primaryIp = ips[0] ?? mdnsHost;
    out.push({
      hostname: host,
      mdns_host: mdnsHost,
      ip: primaryIp,
      ips,
      port,
      endpoint: `${primaryIp}:${port}`,
      mdns_endpoint: `${mdnsHost}:${port}`,
      serial: txt.serial ?? '',
      source: 'mdns',
      self: false,
    });
  }
  return out;
}

async function discoverLocalCompanions(): Promise<DiscoveredDevice[]> {
  const byHost = new Map<string, DiscoveredDevice>();
  const mdnsTask = new Promise<void>((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve();
    };
    const timer = setTimeout(finish, 480);
    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    sock.on('message', (msg, rinfo) => {
      for (const dev of parseMdnsResponse(msg, rinfo.address)) {
        byHost.set(dev.hostname, dev);
      }
    });
    sock.bind(0, () => {
      try {
        const head = Buffer.alloc(12);
        head.writeUInt16BE(0x4f58, 0);
        head.writeUInt16BE(1, 4);
        const tail = Buffer.alloc(4);
        tail.writeUInt16BE(12, 0); // PTR
        tail.writeUInt16BE(0x8001, 2); // IN | QU
        const pkt = Buffer.concat([head, encodeDnsName(SERVICE_TYPE), tail]);
        sock.send(pkt, MDNS_PORT, MDNS_GROUP);
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });

  const usbDirectTask = (async () => {
    try {
      const res = await fetch('http://10.55.0.1:8080/api/radxa/health', { signal: AbortSignal.timeout(380) });
      if (!res.ok) return;
      const body = (await res.json()) as { ok?: boolean; result?: { system?: { companion?: string; hostname?: string; http_port?: number } } };
      const sys = body?.result?.system;
      if (sys?.companion === 'rk3566') {
        const host = sys.hostname || 'oxduck-usb';
        const port = sys.http_port || 8080;
        if (!byHost.has(host)) {
          byHost.set(host, {
            hostname: host,
            mdns_host: `${host}.local`,
            ip: '10.55.0.1',
            ips: ['10.55.0.1'],
            port,
            endpoint: `10.55.0.1:${port}`,
            mdns_endpoint: `${host}.local:${port}`,
            serial: '',
            source: 'usb-direct',
            self: false,
          });
        }
      }
    } catch {
      /* ignore */
    }
  })();

  await Promise.all([mdnsTask, usbDirectTask]);
  return [...byHost.values()].sort((a, b) => a.hostname.localeCompare(b.hostname));
}

function oxduckLanDiscoveryPlugin(): Plugin {
  const attach = (middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void }) => {
    middlewares.use((req, res, next) => {
      if (req.method === 'GET' && req.url?.split('?')[0] === '/api/radxa/discover') {
        void discoverLocalCompanions().then((devices) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: true, result: { devices } }));
        });
        return;
      }
      next();
    });
  };
  return {
    name: 'oxduck-lan-discovery',
    configureServer(server) {
      attach(server.middlewares);
    },
    configurePreviewServer(server) {
      attach(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [react(), oxduckLanDiscoveryPlugin()],
  // 这一版从哪个提交编的，页面上显示（src/app/build.ts）
  define: {
    __BUILD__: JSON.stringify(buildStamp()),
  },
  // Web Serial 和 Web Bluetooth 只在安全上下文里有：localhost 算，局域网 IP 不算
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  build: {
    license: { fileName: 'THIRD-PARTY-LICENSES.md' },
    target: 'es2022',
    sourcemap: false,
    rolldownOptions: { input: { index: 'index.html', assembly: 'assembly-tutorial/index.html' } },
  },
  // 默认在 Node 里跑；页面的测试（.test.tsx）在文件开头写 @vitest-environment jsdom
  test: { include: ['test/**/*.test.{ts,tsx}', 'assembly-tutorial/src/**/*.test.ts'], environment: 'node' },
});
