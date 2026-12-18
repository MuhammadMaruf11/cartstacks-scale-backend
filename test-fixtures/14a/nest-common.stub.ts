// CR01 fallback harness ONLY (real @nestjs/common is not installable offline). Provides just what questions.service.ts imports.
export const Injectable = () => (target: unknown) => target;
export class HttpException extends Error {
  constructor(public readonly response: unknown, public readonly status: number) { super(typeof response === 'string' ? response : (response as { message?: string })?.message ?? 'error'); }
}
export class BadRequestException extends HttpException { constructor(message?: string) { super(message ?? 'Bad Request', 400); } }
export class NotFoundException extends HttpException { constructor(message?: string) { super(message ?? 'Not Found', 404); } }
