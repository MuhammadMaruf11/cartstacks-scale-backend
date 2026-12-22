import { randomUUID } from 'node:crypto';
import { NextFunction, Request, Response } from 'express';

export interface RequestWithContext extends Request {
  requestId?: string;
}

/** Assign an opaque server-generated correlation id to each HTTP request. */
export function requestContextMiddleware(
  request: RequestWithContext,
  response: Response,
  next: NextFunction,
) {
  const requestId = randomUUID();
  request.requestId = requestId;
  response.setHeader('X-Request-Id', requestId);
  next();
}
