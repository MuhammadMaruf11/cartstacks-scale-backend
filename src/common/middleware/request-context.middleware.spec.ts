import { Response } from 'express';
import {
  requestContextMiddleware,
  type RequestWithContext,
} from './request-context.middleware';

describe('requestContextMiddleware', () => {
  it('assigns an opaque request id and returns it in a response header', () => {
    const request = {} as RequestWithContext;
    const headers: Record<string, string> = {};
    const response = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    } as unknown as Response;
    const next = jest.fn();

    requestContextMiddleware(request, response, next);

    expect(request.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(headers['X-Request-Id']).toBe(request.requestId);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
