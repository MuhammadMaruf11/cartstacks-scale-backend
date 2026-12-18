// PHASE 08C offline harness ONLY: real @nestjs/common cannot be installed offline. Behaves like the real exceptions for `.message` / `.getStatus()`.
export const Injectable = () => (target: unknown) => target;
export class Logger { constructor(_n?: string) {} log() {} warn() {} error() {} debug() {} }
export class HttpException extends Error {
  constructor(public readonly response: unknown, public readonly status: number) {
    super(typeof response === 'string' ? response : String((response as { message?: unknown })?.message ?? 'error'));
  }
  getStatus() { return this.status; }
}
export class BadRequestException extends HttpException { constructor(m?: unknown) { super(m ?? 'Bad Request', 400); } }
export class ForbiddenException extends HttpException { constructor(m?: unknown) { super(m ?? 'Forbidden', 403); } }
export class NotFoundException extends HttpException { constructor(m?: unknown) { super(m ?? 'Not Found', 404); } }
export class ConflictException extends HttpException { constructor(m?: unknown) { super(m ?? 'Conflict', 409); } }
export class ServiceUnavailableException extends HttpException { constructor(m?: unknown) { super(m ?? 'Service Unavailable', 503); } }
export class UnprocessableEntityException extends HttpException { constructor(m?: unknown) { super(m ?? 'Unprocessable Entity', 422); } }
