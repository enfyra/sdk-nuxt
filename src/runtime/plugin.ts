import { defineNuxtPlugin, useRuntimeConfig } from '#app';
import { EnfyraClient } from '@enfyra/sdk-core';

export default defineNuxtPlugin((nuxtApp) => {
  const config = useRuntimeConfig();
  const event = nuxtApp.ssrContext?.event;
  let client: EnfyraClient;

  if (event) {
    const incoming = event.node.req.headers;
    const cookieMap = parseCookieHeader(
      typeof incoming.cookie === 'string' ? incoming.cookie : '',
    );
    const serializeCookies = () =>
      Array.from(cookieMap.entries())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
    client = new EnfyraClient({
      baseUrl: `${config.enfyra.appUrl}/api`,
      headers: {
        ...(typeof incoming.cookie === 'string'
          ? { cookie: incoming.cookie }
          : {}),
        ...(typeof incoming.authorization === 'string'
          ? { authorization: incoming.authorization }
          : {}),
      },
      onRawResponse: (response) => {
        const setCookies = getSetCookieHeaders(response.headers);
        for (const cookie of setCookies) {
          appendSetCookie(event.node.res, cookie);
          applySetCookieToMap(cookieMap, cookie);
        }
        if (setCookies.length > 0) {
          const updated = serializeCookies();
          if (updated) client.getHttpClient().setHeader('cookie', updated);
          else client.getHttpClient().removeHeader('cookie');
        }
      },
      auth: {
        strategy: 'cookie',
        cookieBridgePrefix: config.enfyra.routePrefix,
      },
    });
  } else {
    const baseUrl = config.public.enfyra.baseUrl;
    client = new EnfyraClient({
      baseUrl,
      auth: {
        strategy: 'cookie',
        cookieBridgePrefix: baseUrl,
      },
    });
  }

  return {
    provide: { enfyra: client },
  };
});

function getSetCookieHeaders(headers: Headers): string[] {
  const extended = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof extended.getSetCookie === 'function') {
    return extended.getSetCookie();
  }
  const value = headers.get('set-cookie');
  return value ? [value] : [];
}

function appendSetCookie(
  res: {
    appendHeader?(name: string, value: string): void;
    getHeader(name: string): number | string | string[] | undefined;
    setHeader(name: string, value: string | string[]): void;
  },
  cookie: string,
): void {
  if (res.appendHeader) {
    res.appendHeader('set-cookie', cookie);
    return;
  }
  const current = res.getHeader('set-cookie');
  const values = Array.isArray(current)
    ? [...current, cookie]
    : typeof current === 'string'
      ? [current, cookie]
      : [cookie];
  res.setHeader('set-cookie', values);
}

function parseCookieHeader(header: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) map.set(name, value);
  }
  return map;
}

function applySetCookieToMap(map: Map<string, string>, header: string): void {
  const segments = header.split(';');
  const first = segments[0]?.trim();
  if (!first) return;
  const idx = first.indexOf('=');
  if (idx === -1) return;
  const name = first.slice(0, idx).trim();
  const value = first.slice(idx + 1).trim();
  if (!name) return;

  let expired = value === '';
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]?.trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq === -1) continue;
    const attr = seg.slice(0, eq).trim().toLowerCase();
    const val = seg.slice(eq + 1).trim();
    if (attr === 'max-age' && /^-?\d+$/.test(val) && Number(val) <= 0) {
      expired = true;
    } else if (attr === 'expires') {
      const ts = Date.parse(val);
      if (!Number.isNaN(ts) && ts <= Date.now()) expired = true;
    }
  }
  if (expired) map.delete(name);
  else map.set(name, value);
}
