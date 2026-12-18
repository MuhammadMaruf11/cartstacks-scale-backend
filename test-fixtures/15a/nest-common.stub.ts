// MP15A fallback harness ONLY (real @nestjs/common is not installable offline).
export const Injectable = () => (target: unknown) => target;
export class Logger { constructor(_n?: string) {} log() {} warn() {} error() {} debug() {} }
export class HttpException extends Error { constructor(public readonly response: unknown, public readonly status: number) { super(typeof response === 'string' ? response : 'error'); } }
export class BadRequestException extends HttpException { constructor(m?: string) { super(m ?? 'Bad Request', 400); } }
export class NotFoundException extends HttpException { constructor(m?: string) { super(m ?? 'Not Found', 404); } }
export class ConflictException extends HttpException { constructor(m?: string) { super(m ?? 'Conflict', 409); } }
