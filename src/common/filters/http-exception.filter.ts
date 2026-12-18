import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

const CODE_TOKEN = /^([A-Z][A-Z0-9_]{2,})(?::|$)/;

function normalize(exception: unknown, isHttpException: boolean) {
  let message = 'Internal server error';
  let errors: string[] | undefined;
  let extra: Record<string, unknown> = {};

  if (isHttpException) {
    const body = (exception as HttpException).getResponse();
    if (typeof body === 'string') {
      message = body;
    } else if (body && typeof body === 'object') {
      const { message: m, statusCode: _statusCode, ...rest } = body as Record<string, unknown>;
      void _statusCode;
      extra = rest;
      if (Array.isArray(m)) {
        errors = m.map((x) => String(x));
        message = errors.join(', ');
      } else if (typeof m === 'string') {
        message = m;
      } else {
        message = (exception as HttpException).message;
      }
    } else {
      message = (exception as HttpException).message;
    }
  }

  const explicit = extra.code;
  const code =
    typeof explicit === 'string' && explicit
      ? explicit
      : CODE_TOKEN.exec(message)?.[1];
  // `code` is re-added explicitly by the caller; don't duplicate it in extra.
  delete extra.code;
  return { message, errors, code, extra };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const isHttpException = exception instanceof HttpException;
    const status = isHttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const { message, errors, code, extra } = normalize(exception, isHttpException);

    if (!isHttpException) {
      // Unexpected errors always get logged with stack trace.
      this.logger.error(
        `${request.method} ${request.url}`,
        (exception as Error)?.stack,
      );
    }

    // ERROR-RESPONSE CONTRACT (Pre-V1 stabilization). `message` is ALWAYS a
    // plain string (validation arrays are joined with ", " and also exposed as
    // `errors`). Any structured fields the throwing code attached — `code`,
    // `details`, `references`, `canAutoAssociate`, … — are kept at the TOP
    // level instead of being buried inside `message` (previously
    // `message` was Nest's whole body object, which made `data.message` an
    // object for every built-in exception). `code` is the machine-readable
    // identifier (explicit `code`, else a leading UPPER_SNAKE token such as
    // ROLE_NOT_ALLOWED / PERMISSION_DENIED). The reserved keys below are set
    // last so a thrown body can never override them.
    response.status(status).json({
      ...extra,
      statusCode: status,
      path: request.url,
      timestamp: new Date().toISOString(),
      message,
      ...(errors ? { errors } : {}),
      ...(code ? { code } : {}),
    });
  }
}
