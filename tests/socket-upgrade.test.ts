import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { createApp, toNodeListener } from 'h3';
import { io, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '../src/runtime/server/proxy';
import upgradeMiddleware from '../src/runtime/server/socket-upgrade.middleware';
import { resolveSocketUpgradeTarget } from '../src/runtime/server/socket-upgrade';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const servers: Server[] = [];
const clients: Socket[] = [];
const sockets = new Set<Duplex>();

const config = vi.hoisted(() => ({
  enfyra: {
    appUrl: '',
    routePrefix: '/enfyra',
    proxy: {
      headersTimeout: 300_000,
      bodyTimeout: 300_000,
    },
  },
}));

vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test port');
  }
  return `http://127.0.0.1:${address.port}`;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function encodeWsCloseFrame(): Buffer {
  return Buffer.from([0x88, 0x00]);
}

function encodeWsPongFrame(payload: Buffer): Buffer {
  const len = Math.min(payload.length, 125);
  return Buffer.concat([Buffer.from([0x8a, len]), payload.subarray(0, len)]);
}

function parseWsFrames(
  buffer: Buffer,
): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!;
    const second = buffer[offset + 1]!;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const raw = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (maskKey) {
      for (let i = 0; i < raw.length; i++) {
        raw[i] = raw[i]! ^ maskKey[i % 4]!;
      }
    }
    frames.push({ opcode, payload: raw });
    offset = cursor + payloadLen;
  }
  return { frames, rest: buffer.subarray(offset) };
}

function acceptWebSocket(req: IncomingMessage, socket: Duplex): { sendText: (t: string) => void; onText: (fn: (t: string) => void) => void; close: () => void } {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  const key = String(req.headers['sec-websocket-key'] || '');
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );

  const handlers: Array<(text: string) => void> = [];
  let pending: Buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    const parsed = parseWsFrames(pending);
    pending = parsed.rest;
    for (const frame of parsed.frames) {
      if (frame.opcode === 0x8) {
        socket.end(encodeWsCloseFrame());
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(encodeWsPongFrame(frame.payload));
        continue;
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x0) {
        const text = frame.payload.toString('utf8');
        for (const fn of handlers) fn(text);
      }
    }
  });

  return {
    sendText: (text: string) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsTextFrame(text));
      }
    },
    onText: (fn) => handlers.push(fn),
    close: () => {
      if (!socket.destroyed) socket.destroy();
    },
  };
}

function attachMockEngineIoUpstream(onInspect?: (req: IncomingMessage) => void) {
  let upstreamSocketClosed = false;
  let pollingGetCount = 0;
  let pollingPostCount = 0;
  let wsUpgradeCount = 0;
  const queuedPackets: string[] = [];

  const server = createServer((req, res) => {
    onInspect?.(req);
    const url = req.url || '';
    if (!url.startsWith('/ws/socket.io')) {
      res.writeHead(404).end();
      return;
    }
    const hasSid = url.includes('sid=');
    if (req.method === 'GET' && !hasSid) {
      pollingGetCount++;
      res.writeHead(200, { 'content-type': 'text/plain; charset=UTF-8' });
      res.end(
        '0{"sid":"test-sid-1","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
      );
      return;
    }
    if (req.method === 'POST' && hasSid) {
      pollingPostCount++;
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        for (const pkt of body.split('\x1e')) {
          if (pkt.startsWith('40/chat')) {
            queuedPackets.push('40/chat,{"sid":"chat-sid-1"}');
          }
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('ok');
      });
      return;
    }
    if (req.method === 'GET' && hasSid) {
      pollingGetCount++;
      const payload = queuedPackets.length > 0 ? queuedPackets.splice(0).join('\x1e') : '6';
      res.writeHead(200, { 'content-type': 'text/plain; charset=UTF-8' });
      res.end(payload);
      return;
    }
    res.writeHead(400).end();
  });

  server.on('upgrade', (req, socket) => {
    onInspect?.(req);
    if (!req.url?.startsWith('/ws/socket.io')) {
      socket.destroy();
      return;
    }
    wsUpgradeCount++;
    socket.on('close', () => {
      upstreamSocketClosed = true;
    });
    const ws = acceptWebSocket(req, socket);
    const hasSid = req.url.includes('sid=');
    if (!hasSid) {
      ws.sendText(
        '0{"sid":"ws-direct-1","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
      );
    }
    ws.onText((text) => {
      if (text === '2probe') {
        ws.sendText('3probe');
        return;
      }
      if (text === '5') {
        if (queuedPackets.length > 0) {
          for (const pkt of queuedPackets.splice(0)) ws.sendText(pkt);
        }
        return;
      }
      if (text.startsWith('40/chat')) {
        ws.sendText('40/chat,{"sid":"chat-ws-1"}');
        return;
      }
      if (text.startsWith('42/chat,')) {
        const parsed = JSON.parse(text.slice('42/chat,'.length));
        if (parsed[0] === 'ping') {
          ws.sendText(`42/chat,${JSON.stringify(['pong', parsed[1]])}`);
        }
      }
    });
  });

  return {
    server,
    stats: () => ({
      pollingGetCount,
      pollingPostCount,
      wsUpgradeCount,
      upstreamSocketClosed,
    }),
  };
}

async function createProxyServer(extraUpgrade?: (req: IncomingMessage, socket: Duplex) => void) {
  const app = createApp().use(upgradeMiddleware).use(handler);
  const server = createServer(toNodeListener(app));
  if (extraUpgrade) {
    server.on('upgrade', (req, socket) => {
      if (req.url?.startsWith('/_nuxt/')) {
        extraUpgrade(req, socket);
      }
    });
  }
  const url = await listen(server);
  await fetch(`${url}/_warmup`);
  return url;
}

beforeEach(() => {
  config.enfyra.routePrefix = '/enfyra';
  config.enfyra.proxy.headersTimeout = 300_000;
  config.enfyra.proxy.bodyTimeout = 300_000;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  for (const s of sockets) {
    try {
      s.destroy();
    } catch {}
  }
  sockets.clear();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('sdk-nuxt transparent WebSocket upgrade proxy', () => {
  it('upgrades real socket.io-client polling connection to websocket and forwards headers', async () => {
    const seen: Array<{ url: string; hop: string | undefined; cookie: string | undefined; origin: string | undefined }> = [];
    const upstream = attachMockEngineIoUpstream((req) => {
      seen.push({
        url: req.url || '',
        hop: req.headers['x-enfyra-delivery-hop'] as string | undefined,
        cookie: req.headers.cookie,
        origin: req.headers.origin,
      });
    });
    config.enfyra.appUrl = await listen(upstream.server);

    const proxyUrl = await createProxyServer();
    const client = io(`${proxyUrl}/chat`, {
      path: '/enfyra/socket.io',
      transports: ['polling', 'websocket'],
      upgrade: true,
      reconnection: false,
      extraHeaders: {
        cookie: 'accessToken=abc123',
        origin: 'https://console.example.test',
      },
    });
    clients.push(client);

    await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 3000 });
    await vi.waitFor(
      () => expect(client.io.engine?.transport?.name).toBe('websocket'),
      { timeout: 3000 },
    );

    const reply = await new Promise<unknown>((resolve) => {
      client.on('pong', resolve);
      client.emit('ping', { ok: 42 });
    });
    expect(reply).toEqual({ ok: 42 });

    const stats = upstream.stats();
    expect(stats.wsUpgradeCount).toBe(1);
    const wsReq = seen.find((entry) => entry.url.includes('transport=websocket'));
    expect(wsReq?.url).toContain('/ws/socket.io/?EIO=4&transport=websocket');
    expect(wsReq?.cookie).toBe('accessToken=abc123');
    expect(wsReq?.origin).toBe('https://console.example.test');
    expect(wsReq?.hop).toMatch(/^[0-9a-f-]{36}$/);

    client.disconnect();
    await vi.waitFor(() => expect(upstream.stats().upstreamSocketClosed).toBe(true), {
      timeout: 2000,
    });
  });

  it('connects with direct websocket-only transport and query without slash', async () => {
    const seenUrls: string[] = [];
    const upstream = attachMockEngineIoUpstream((req) => {
      seenUrls.push(req.url || '');
    });
    config.enfyra.appUrl = await listen(upstream.server);

    const proxyUrl = await createProxyServer();
    const client = io(`${proxyUrl}/chat`, {
      path: '/enfyra/socket.io',
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(client);

    await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 3000 });
    expect(client.io.engine?.transport?.name).toBe('websocket');
    expect(upstream.stats().pollingGetCount).toBe(0);
    expect(upstream.stats().wsUpgradeCount).toBe(1);

    const resolved = resolveSocketUpgradeTarget(
      '/enfyra/socket.io?EIO=4&transport=websocket',
      '/enfyra',
      'http://127.0.0.1:3000',
    );
    expect(resolved?.pathname).toBe('/ws/socket.io');
    expect(resolved?.search).toBe('?EIO=4&transport=websocket');
    expect(seenUrls.some((u) => u.startsWith('/ws/socket.io'))).toBe(true);
  });

  it('ignores non-matching paths, traversal attempts, and non-Enfyra HMR upgrades', () => {
    expect(
      resolveSocketUpgradeTarget('/enfyra/socket.io/../api', '/enfyra', 'http://127.0.0.1:3000'),
    ).toBeNull();
    expect(
      resolveSocketUpgradeTarget('/enfyra/socket.io%2f..', '/enfyra', 'http://127.0.0.1:3000'),
    ).toBeNull();
    expect(
      resolveSocketUpgradeTarget('/enfyra/socket.io-evil?EIO=4', '/enfyra', 'http://127.0.0.1:3000'),
    ).toBeNull();
    expect(
      resolveSocketUpgradeTarget('/_nuxt/hmr', '/enfyra', 'http://127.0.0.1:3000'),
    ).toBeNull();
  });

  it('does not hijack non-Enfyra WebSocket upgrades such as Vite HMR', async () => {
    const upstream = attachMockEngineIoUpstream();
    config.enfyra.appUrl = await listen(upstream.server);
    let hmrSeen = false;
    const proxyUrl = await createProxyServer((_req, socket) => {
      hmrSeen = true;
      const ws = acceptWebSocket(_req, socket);
      ws.sendText('hmr-ok');
    });

    const target = new URL(proxyUrl);
    const responseText = await new Promise<string>((resolve, reject) => {
      import('node:http').then(({ request }) => {
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: '/_nuxt/hmr',
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
            },
          },
        );
        req.on('upgrade', (_res, socket, head) => {
          sockets.add(socket);
          const check = (buf: Buffer) => {
            const parsed = parseWsFrames(buf);
            if (parsed.frames[0]) {
              socket.destroy();
              resolve(parsed.frames[0].payload.toString('utf8'));
            }
          };
          if (head.length > 0) check(head);
          socket.on('data', check);
        });
        req.on('error', reject);
        req.end();
      });
    });

    expect(hmrSeen).toBe(true);
    expect(responseText).toBe('hmr-ok');
    expect(upstream.stats().wsUpgradeCount).toBe(0);
  });

  it('forwards upstream non-101 rejection and returns 502 when upstream is unreachable', async () => {
    const rejectServer = createServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden origin');
    });
    rejectServer.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 9\r\n\r\nForbidden');
    });
    config.enfyra.appUrl = await listen(rejectServer);
    const proxyUrl = await createProxyServer();
    const target = new URL(proxyUrl);

    const { statusCode, body } = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      import('node:http').then(({ request }) => {
        const req = request({
          hostname: target.hostname,
          port: target.port,
          path: '/enfyra/socket.io/?EIO=4&transport=websocket',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
          },
        });
        req.on('response', (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
        });
        req.on('error', reject);
        req.end();
      });
    });
    expect(statusCode).toBe(403);
    expect(body).toBe('Forbidden');

    // Closed upstream -> 502 Bad Gateway
    const closedServer = createServer();
    const deadUrl = await listen(closedServer);
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));
    config.enfyra.appUrl = deadUrl;
    const deadTarget = new URL(await createProxyServer());

    const badStatus = await new Promise<number>((resolve, reject) => {
      import('node:http').then(({ request }) => {
        const req = request({
          hostname: deadTarget.hostname,
          port: deadTarget.port,
          path: '/enfyra/socket.io/?EIO=4&transport=websocket',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
          },
        });
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode || 0));
        });
        req.on('error', reject);
        req.end();
      });
    });
    expect(badStatus).toBe(502);
  });
});
