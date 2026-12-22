import {
  BadRequestException,
  Logger,
  type ArgumentsHost,
} from '@nestjs/common';
import type { Response } from 'express';
import { AllExceptionsFilter } from './http-exception.filter';

function makeHost(request: Record<string, unknown>) {
  let statusCode = 0;
  let body: unknown;
  const response = {
    status: (value: number) => {
      statusCode = value;
      return response;
    },
    json: (value: unknown) => {
      body = value;
      return response;
    },
  } as unknown as Response;
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;
  return {
    host,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
}

describe('AllExceptionsFilter', () => {
  it('preserves the HTTP status and structured code while redacting credentials and omitting query strings', () => {
    const capture = makeHost({
      method: 'POST',
      url: '/v1/orders?email=buyer@example.com&token=eyJabc.def.ghi',
      path: '/v1/orders',
      requestId: 'request-1',
    });
    const exception = new BadRequestException({
      code: 'ORDER_INVALID',
      message: 'Invalid token: eyJabcdefgh.abcdefgh.abcdef',
      details: {
        accessToken: 'private-value',
        email: 'buyer@example.com',
        phone: '01712345678',
        field: 'total',
      },
    });

    new AllExceptionsFilter().catch(exception, capture.host);

    expect(capture.statusCode).toBe(400);
    expect(capture.body).toMatchObject({
      code: 'ORDER_INVALID',
      path: '/v1/orders',
      message: 'Invalid token: ***',
      details: {
        accessToken: '[redacted]',
        email: '[redacted]',
        phone: '[redacted]',
        field: 'total',
      },
    });
    expect(JSON.stringify(capture.body)).not.toMatch(
      /buyer@example\.com|private-value|eyJ/,
    );
  });

  it('returns a generic server error for unexpected failures without including the thrown detail', () => {
    const capture = makeHost({
      method: 'GET',
      url: '/v1/orders?token=private',
      path: '/v1/orders',
      requestId: 'request-2',
    });
    const filter = new AllExceptionsFilter();
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    filter.catch(new Error('password=private'), capture.host);

    expect(capture.statusCode).toBe(500);
    expect(capture.body).toMatchObject({
      statusCode: 500,
      path: '/v1/orders',
      message: 'Internal server error',
    });
    expect(errorSpy).toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0][0])).not.toContain('private');
    errorSpy.mockRestore();
  });
});
