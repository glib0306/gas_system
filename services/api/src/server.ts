import { createServer as createHttpServer, type Server } from 'http';
import { createServer as createHttpsServer, type ServerOptions as TlsOptions } from 'https';
import type { AddressInfo, Socket } from 'net';
import type { Pool } from 'mysql2/promise';
import { silentLogger, type Logger } from '@igpms/shared';
import { createApp } from './app.js';
import type { Bus } from './bus.js';
import type { SessionPolicy } from './sessions.js';
import { attachWebSocket, type WsOptions } from './ws.js';

export interface ApiServerOptions {
  pool: Pool;
  bus: Bus;
  port: number;
  host?: string;
  /** Certificate and key for HTTPS (SRS NFR security: TLS on every interface). Plain HTTP when omitted, for tests only. */
  tls?: TlsOptions;
  mfaKey?: Buffer;
  mfaIssuer?: string;
  sessionPolicy?: SessionPolicy;
  allowedOrigins?: string[];
  /** Built web client folder, served at /. */
  webRoot?: string;
  /** Floor plan image folder. */
  planDir?: string;
  now?: () => number;
  logger?: Logger;
  /** Poll and heartbeat timing for the WebSocket events; tests shorten them. */
  live?: Pick<WsOptions, 'plantPollMs' | 'maintenancePollMs' | 'healthCheckMs' | 'heartbeatTimeoutMs'>;
}

export interface ApiServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

export async function startApi(opts: ApiServerOptions): Promise<ApiServer> {
  const log = opts.logger ?? silentLogger;
  // The service list comes from the WebSocket side, which is created after the app.
  let ws: ReturnType<typeof attachWebSocket> | undefined;
  const app = createApp({
    serviceHealth: () => ws?.services() ?? [],
    pool: opts.pool,
    bus: opts.bus,
    config: opts.bus,
    secureCookies: opts.tls !== undefined,
    logger: log,
    ...(opts.mfaKey !== undefined && { mfaKey: opts.mfaKey }),
    ...(opts.mfaIssuer !== undefined && { mfaIssuer: opts.mfaIssuer }),
    ...(opts.sessionPolicy !== undefined && { sessionPolicy: opts.sessionPolicy }),
    ...(opts.now !== undefined && { now: opts.now }),
    ...(opts.webRoot !== undefined && { webRoot: opts.webRoot }),
    ...(opts.planDir !== undefined && { planDir: opts.planDir }),
  });
  const server: Server = opts.tls === undefined ? createHttpServer(app) : (createHttpsServer(opts.tls, app) as unknown as Server);
  ws = attachWebSocket(server, {
    ...opts.live,
    pool: opts.pool,
    bus: opts.bus,
    logger: log,
    ...(opts.allowedOrigins !== undefined && { allowedOrigins: opts.allowedOrigins }),
    ...(opts.sessionPolicy !== undefined && { sessionPolicy: opts.sessionPolicy }),
    ...(opts.now !== undefined && { now: opts.now }),
  });
  // Node 12 has no server.closeAllConnections(), so open sockets are tracked here.
  const sockets = new Set<Socket>();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const url = `${opts.tls === undefined ? 'http' : 'https'}://${addr.address.includes(':') ? `[${addr.address}]` : addr.address}:${addr.port}`;
  log.info('api listening', { url });
  return {
    server,
    url,
    close: async () => {
      ws?.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
