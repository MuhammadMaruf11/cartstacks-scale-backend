// PHASE 02 fallback harness ONLY (real @nestjs/common is not installable offline). Mirrors the parts of the Nest
// exception API that media.service.ts / the specs use. Real Jest + real Nest are the authority when available.
export const Injectable = () => (target: any) => target;
export class HttpException extends Error {
  constructor(public response: any, public status: number) {
    super(typeof response === 'string' ? response : response?.message);
  }
  getResponse() { return this.response; }
  getStatus() { return this.status; }
}
export class BadRequestException extends HttpException { constructor(m?: any) { super(m, 400); } }
export class ForbiddenException extends HttpException { constructor(m?: any) { super(m, 403); } }
export class NotFoundException extends HttpException { constructor(m?: any) { super(m, 404); } }
export class ConflictException extends HttpException { constructor(m?: any) { super(m, 409); } }
export class BadGatewayException extends HttpException { constructor(m?: any) { super(m, 502); } }
export class Logger { constructor(_n?: string) {} error() {} warn() {} log() {} debug() {} }
