import type { Server } from 'node:http';
import { defineEventHandler } from 'h3';
import { useRuntimeConfig } from '#imports';
import { attachSocketUpgradeProxy } from './socket-upgrade';

export default defineEventHandler((event) => {
  const server = (event.node.req.socket as { server?: Server } | undefined)?.server;
  if (!server) return;
  const { appUrl, routePrefix, proxy } = useRuntimeConfig().enfyra;
  attachSocketUpgradeProxy(server, {
    appUrl,
    routePrefix,
    headersTimeout: proxy.headersTimeout,
  });
});
