/** Minimal structured logger. Services log one JSON object per line. */
export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export function jsonLogger(service: string): Logger {
  const line = (level: string, msg: string, data?: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...data })}\n`);
  return {
    info: (m, d) => line('info', m, d),
    warn: (m, d) => line('warn', m, d),
    error: (m, d) => line('error', m, d),
  };
}

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
