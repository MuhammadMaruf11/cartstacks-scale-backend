// Offline stub (00E1 tests only): the real @nestjs/common is not installed in the verification sandbox.
export const Injectable = () => (target: any) => target;
export class HttpException extends Error { constructor(public response: any, public status: number) { super(typeof response === 'string' ? response : response?.message); } }
export class BadRequestException extends HttpException { constructor(m?: any) { super(m, 400); } }
export class BadGatewayException extends HttpException { constructor(m?: any) { super(m, 502); } }
export class ConflictException extends HttpException { constructor(m?: any) { super(m, 409); } }
export class NotFoundException extends HttpException { constructor(m?: any) { super(m, 404); } }
export class UnauthorizedException extends HttpException { constructor(m?: any) { super(m, 401); } }
export class Logger { constructor(_n?: string) {} error() {} warn() {} log() {} }
