import type { ErrorRequestHandler } from 'express';
import type { Logger } from '@igpms/shared';

/** An error with an HTTP status and a stable code for clients. Body: {error: {code, message, requestId}}. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const badRequest = (message: string, code = 'BAD_REQUEST') => new ApiError(400, code, message);

export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    const requestId = res.locals.requestId as string | undefined;
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, requestId } });
      return;
    }
    // Body parser errors carry a status (400 for bad JSON, 413 for too large).
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: { code: status === 413 ? 'TOO_LARGE' : 'BAD_REQUEST', message: 'invalid request body', requestId } });
      return;
    }
    log.error('request failed', { requestId, method: req.method, path: req.path, err: String((err as Error)?.stack ?? err) });
    res.status(500).json({ error: { code: 'INTERNAL', message: 'internal error', requestId } });
  };
}
