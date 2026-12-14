import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import type { SocketUpgradeProxyConfig } from '../types/socket-upgrade';

const attachedServers = new WeakMap<Server, Map<string, SocketUpgradeProxyConfig>>();

const FORWARDED_UPGRADE_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'cookie',
  'authorization',
  'x-enfyra-pat',
  'origin',
  'user-agent',
  'accept-language',
  'cache-control',
  'pragma',
] as const;

const HOP_HEADER_SKIP = new Set([
  'x-enfyra-delivery-hop',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
]);

function isSafeHeaderValue(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

function readSingleOrJoinedHeader(
  headers: IncomingMessage['headers'],
  name: string,
): string | undefined {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value.join(', ');
  return undefined;
}

export function resolveSocketUpgradeTarget(
  rawUrl: string | undefined,
  routePrefix: string,
  appUrl: string,
): URL | null {
  if (!rawUrl || /[\r\n\0]/.test(rawUrl)) return null;
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
  if (/\\|%2f|%5c|%2e/i.test(rawPath)) return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decodedPath.includes('..') || decodedPath.includes('\\')) return null;

  let subPath: string;
  if (routePrefix !== '/') {
    if (rawPath !== routePrefix && !rawPath.startsWith(`${routePrefix}/`)) {
      return null;
    }
    subPath = rawPath.slice(routePrefix.length);
  } else {
    subPath = rawPath;
  }

  if (!/^\/socket\.io(?:\/|$)/.test(subPath)) return null;
  return new URL(`${appUrl}/ws${subPath}${search}`);
}

function buildUpstreamUpgradeHeaders(
  req: IncomingMessage,
  target: URL,
): Record<string, string> {
  const headers: Record<string, string> = {
    connection: 'Upgrade',
    upgrade: 'websocket',
    host: target.host,
    'x-enfyra-delivery-hop': randomUUID(),
  };

  for (const name of FORWARDED_UPGRADE_HEADERS) {
    const value = readSingleOrJoinedHeader(req.headers, name);
    if (value !== undefined && isSafeHeaderValue(value)) {
      headers[name] = value;
    }
  }

  const remoteAddress = req.socket?.remoteAddress;
  const existingXff = readSingleOrJoinedHeader(req.headers, 'x-forwarded-for');
  if (remoteAddress && isSafeHeaderValue(remoteAddress)) {
    headers['x-forwarded-for'] =
      existingXff && isSafeHeaderValue(existingXff)
        ? `${existingXff}, ${remoteAddress}`
        : remoteAddress;
  } else if (existingXff && isSafeHeaderValue(existingXff)) {
    headers['x-forwarded-for'] = existingXff;
  }

  const forwardedHost =
    readSingleOrJoinedHeader(req.headers, 'x-forwarded-host') ??
    readSingleOrJoinedHeader(req.headers, 'host');
  if (forwardedHost && isSafeHeaderValue(forwardedHost)) {
    headers['x-forwarded-host'] = forwardedHost;
  }

  const existingProto = readSingleOrJoinedHeader(req.headers, 'x-forwarded-proto');
  if (existingProto && isSafeHeaderValue(existingProto)) {
    headers['x-forwarded-proto'] = existingProto;
  } else {
    const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    headers['x-forwarded-proto'] = encrypted ? 'https' : 'http';
  }

  return headers;
}

function writeHeaderLines(
  socket: Duplex,
  statusLine: string,
  headers: IncomingMessage['headers'],
  extraLines: string[] = [],
  skipHopHeaders = false,
): void {
  const lines = [statusLine];
  for (const [name, rawValue] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'x-enfyra-delivery-hop') continue;
    if (skipHopHeaders && HOP_HEADER_SKIP.has(lower)) continue;
    if (rawValue === undefined) continue;
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const item of values) {
      if (isSafeHeaderValue(name) && isSafeHeaderValue(item)) {
        lines.push(`${name}: ${item}`);
      }
    }
  }
  for (const line of extraLines) {
    lines.push(line);
  }
  lines.push('', '');
  socket.write(lines.join('\r\n'));
}

function writeSocketErrorResponse(
  socket: Duplex,
  statusCode: number,
  statusText: string,
): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.end(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {}
}

function tunnelUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  target: URL,
  headersTimeout: number,
): void {
  const headers = buildUpstreamUpgradeHeaders(req, target);
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const upstreamReq = requestFn(target, {
    method: 'GET',
    headers,
    ...(target.protocol === 'https:' ? { servername: target.hostname } : {}),
  });

  if (headersTimeout > 0) {
    upstreamReq.setTimeout(headersTimeout);
  }

  let settled = false;

  const abortUpstream = () => {
    if (settled) return;
    settled = true;
    upstreamReq.destroy();
  };

  const detachPreUpgradeListeners = () => {
    clientSocket.off('close', abortUpstream);
    clientSocket.off('error', abortUpstream);
  };

  clientSocket.once('close', abortUpstream);
  clientSocket.once('error', abortUpstream);

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    settled = true;
    upstreamReq.setTimeout(0);
    detachPreUpgradeListeners();

    if (clientSocket.destroyed || !clientSocket.writable) {
      upstreamSocket.destroy();
      return;
    }

    const destroyBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    writeHeaderLines(
      clientSocket,
      'HTTP/1.1 101 Switching Protocols',
      upstreamRes.headers,
    );

    if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') {
      clientSocket.setNoDelay(true);
    }
    if ('setNoDelay' in upstreamSocket && typeof upstreamSocket.setNoDelay === 'function') {
      upstreamSocket.setNoDelay(true);
    }
    if ('setTimeout' in clientSocket && typeof clientSocket.setTimeout === 'function') {
      clientSocket.setTimeout(0);
    }
    if ('setTimeout' in upstreamSocket && typeof upstreamSocket.setTimeout === 'function') {
      upstreamSocket.setTimeout(0);
    }

    if (upstreamHead.length > 0) {
      clientSocket.write(upstreamHead);
    }
    if (head.length > 0) {
      upstreamSocket.write(head);
    }

    clientSocket.on('error', destroyBoth);
    upstreamSocket.on('error', destroyBoth);
    clientSocket.on('close', destroyBoth);
    upstreamSocket.on('close', destroyBoth);

    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });

  upstreamReq.on('response', (upstreamRes) => {
    settled = true;
    upstreamReq.setTimeout(0);
    detachPreUpgradeListeners();

    if (clientSocket.destroyed || !clientSocket.writable) {
      upstreamRes.resume();
      return;
    }

    const statusCode = upstreamRes.statusCode ?? 502;
    const statusMessage = upstreamRes.statusMessage || 'Bad Gateway';
    writeHeaderLines(
      clientSocket,
      `HTTP/1.1 ${statusCode} ${statusMessage}`,
      upstreamRes.headers,
      ['Connection: close'],
      true,
    );
    upstreamRes.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      upstreamRes.destroy();
    });
    upstreamRes.pipe(clientSocket);
  });

  upstreamReq.on('timeout', () => {
    if (settled) return;
    settled = true;
    detachPreUpgradeListeners();
    upstreamReq.destroy();
    writeSocketErrorResponse(clientSocket, 504, 'Gateway Timeout');
  });

  upstreamReq.on('error', () => {
    if (settled) return;
    settled = true;
    detachPreUpgradeListeners();
    writeSocketErrorResponse(clientSocket, 502, 'Bad Gateway');
  });

  upstreamReq.end();
}

export function attachSocketUpgradeProxy(
  server: Server,
  config: SocketUpgradeProxyConfig,
): void {
  let configs = attachedServers.get(server);
  if (configs) {
    configs.set(config.routePrefix, config);
    return;
  }

  configs = new Map([[config.routePrefix, config]]);
  attachedServers.set(server, configs);

  server.on('upgrade', (req, clientSocket, head) => {
    if (req.method !== 'GET') return;
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return;

    let matchedTarget: URL | null = null;
    let matchedConfig: SocketUpgradeProxyConfig | null = null;
    for (const candidate of configs!.values()) {
      const target = resolveSocketUpgradeTarget(
        req.url,
        candidate.routePrefix,
        candidate.appUrl,
      );
      if (target) {
        matchedTarget = target;
        matchedConfig = candidate;
        break;
      }
    }

    if (!matchedTarget || !matchedConfig) return;
    tunnelUpgrade(
      req,
      clientSocket,
      head,
      matchedTarget,
      matchedConfig.headersTimeout,
    );
  });
}
