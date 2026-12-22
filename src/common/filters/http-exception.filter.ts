import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { sanitizeErrorText } from '../utils/sanitize-error';
import { RequestWithContext } from '../middleware/request-context.middleware';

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
      const {
        message: m,
        statusCode: _statusCode,
        ...rest
      } = body as Record<string, unknown>;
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

function sanitizeValue(value: unknown, key?: string, depth = 0): unknown {
  if (depth > 8) return '[redacted]';
  if (
    key &&
    /password|passwd|secret|token|authorization|cookie|credential|api.?key|private.?key|access.?key|email|phone|mobile|address|customer|user(name|id)?/i.test(
      key,
    )
  ) {
    return '[redacted]';
  }
  if (typeof value === 'string') return sanitizeErrorText(value, 2000);
  if (Array.isArray(value))
    return value.map((item) => sanitizeValue(item, undefined, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        sanitizeValue(child, childKey, depth + 1),
      ]),
    );
  }
  return value;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithContext>();
    const requestId = request.requestId ?? 'unassigned';

    const isHttpException = exception instanceof HttpException;
    const status = isHttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const { message, errors, code, extra } = normalize(
      exception,
      isHttpException,
    );
    const safeMessage = sanitizeErrorText(message, 2000);
    const safeErrors = errors?.map((error) => sanitizeErrorText(error, 2000));
    const safeExtra = sanitizeValue(extra) as Record<string, unknown>;

    if (!isHttpException) {
      const error =
        exception instanceof Error ? exception : new Error(String(exception));
      try {
        this.logger.error(
          JSON.stringify({
            event: 'http.unhandled_exception',
            requestId,
            method: request.method,
            path: request.path,
            statusCode: status,
            errorName: sanitizeErrorText(error.name, 120),
            stack: sanitizeErrorText(error.stack ?? error.message, 4000),
          }),
        );
      } catch {
        // Logging must never turn a handled HTTP error into a second failure.
      }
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
      ...safeExtra,
      statusCode: status,
      path: request.path,
      timestamp: new Date().toISOString(),
      message: safeMessage,
      ...(safeErrors ? { errors: safeErrors } : {}),
      ...(code ? { code } : {}),
    });
  }
}
