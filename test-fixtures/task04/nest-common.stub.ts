// V1.1.0 Task 04 offline harness ONLY: real @nestjs/common cannot be installed offline. Same idea as test-fixtures/08c, plus Optional + UnauthorizedException.
export const Injectable = () => (target: unknown) => target;
export const Optional = () => () => undefined;
export class Logger {
  static errors: unknown[][] = [];
  /** every log line of every level, for tests that assert what is (not) logged */
  static lines: { level: string; msg: string }[] = [];
  constructor(_n?: string) {}
  log(m?: unknown) { Logger.lines.push({ level: 'log', msg: String(m) }); }
  warn(m?: unknown) { Logger.lines.push({ level: 'warn', msg: String(m) }); }
  debug(m?: unknown) { Logger.lines.push({ level: 'debug', msg: String(m) }); }
  error(...a: unknown[]) { Logger.errors.push(a); Logger.lines.push({ level: 'error', msg: String(a[0]) }); }
}
export class HttpException extends Error {
  constructor(public readonly response: unknown, public readonly status: number) {
    super(typeof response === 'string' ? response : String((response as { message?: unknown })?.message ?? 'error'));
  }
  getStatus() { return this.status; }
}
export class BadRequestException extends HttpException { constructor(m?: unknown) { super(m ?? 'Bad Request', 400); } }
export class UnauthorizedException extends HttpException { constructor(m?: unknown) { super(m ?? 'Unauthorized', 401); } }
export class NotFoundException extends HttpException { constructor(m?: unknown) { super(m ?? 'Not Found', 404); } }
export class ConflictException extends HttpException { constructor(m?: unknown) { super(m ?? 'Conflict', 409); } }
export class ForbiddenException extends HttpException { constructor(m?: unknown) { super(m ?? 'Forbidden', 403); } }
export class ServiceUnavailableException extends HttpException { constructor(m?: unknown) { super(m ?? 'Service Unavailable', 503); } }
export class UnprocessableEntityException extends HttpException { constructor(m?: unknown) { super(m ?? 'Unprocessable Entity', 422); } }
export class InternalServerErrorException extends HttpException { constructor(m?: unknown) { super(m ?? 'Internal Server Error', 500); } }
