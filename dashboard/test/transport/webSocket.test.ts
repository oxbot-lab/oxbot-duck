// 局域网 WebSocket 传输、地址规范化与 mDNS 发现接口测试。

import { expect, test, vi } from 'vitest';
import { discoverLanCompanions, formatCompanionName, LanConnectError, normalizeLanEndpoint } from '../../src/transport/webSocket';

test('normalizeLanEndpoint 支持裸 IP、.local 域名、带端口、http(s) 与 ws(s)', () => {
  expect(normalizeLanEndpoint('192.168.1.94')).toEqual({
    httpBase: 'http://192.168.1.94:8080',
    wsUrl: 'ws://192.168.1.94:8080/ws/bridge',
    hostLabel: '192.168.1.94:8080',
  });
  expect(normalizeLanEndpoint('oxbot-duck-44d2.local')).toEqual({
    httpBase: 'http://oxbot-duck-44d2.local:8080',
    wsUrl: 'ws://oxbot-duck-44d2.local:8080/ws/bridge',
    hostLabel: 'oxbot-duck-44d2.local:8080',
  });
  expect(normalizeLanEndpoint('  oxbot-duck-44d2.local:9000/  ')).toEqual({
    httpBase: 'http://oxbot-duck-44d2.local:9000',
    wsUrl: 'ws://oxbot-duck-44d2.local:9000/ws/bridge',
    hostLabel: 'oxbot-duck-44d2.local:9000',
  });
  expect(normalizeLanEndpoint('https://duck-lan.example.com:8443/')).toEqual({
    httpBase: 'https://duck-lan.example.com:8443',
    wsUrl: 'wss://duck-lan.example.com:8443/ws/bridge',
    hostLabel: 'duck-lan.example.com:8443',
  });
  expect(normalizeLanEndpoint('ws://192.168.1.94:8080/ws/bridge')).toEqual({
    httpBase: 'http://192.168.1.94:8080',
    wsUrl: 'ws://192.168.1.94:8080/ws/bridge',
    hostLabel: '192.168.1.94:8080',
  });
  expect(() => normalizeLanEndpoint('')).toThrow(LanConnectError);
});

test('discoverLanCompanions 读取本地服务发现列表，纯静态服务无此接口时返回空列表', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            devices: [
              {
                hostname: 'oxbot-duck-44d2',
                mdns_host: 'oxbot-duck-44d2.local',
                ip: '192.168.1.94',
                port: 8080,
                endpoint: '192.168.1.94:8080',
                mdns_endpoint: 'oxbot-duck-44d2.local:8080',
                serial: '0DE81709',
                source: 'mdns',
              },
            ],
          },
        }),
      ),
    ),
  );
  const devs = await discoverLanCompanions('http://127.0.0.1:5173');
  expect(devs).toHaveLength(1);
  expect(devs[0]?.hostname).toBe('oxbot-duck-44d2');
  expect(formatCompanionName('oxbot-duck-44d2')).toBe('Oxbot Duck · 44d2');
  expect(formatCompanionName('radxa-zero3')).toBe('Oxbot Duck');

  vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }));
  expect(await discoverLanCompanions('https://duck.oxbot.cn')).toEqual([]);
  vi.unstubAllGlobals();
});
