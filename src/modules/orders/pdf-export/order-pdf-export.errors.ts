/**
 * 12CD - the one error type of the All Orders PDF export. Dependency free (like the 12CC invoice export core) so the pure rules
 * run under plain `node --test`; the Nest service maps it to the matching HTTP exception and keeps `code` + `details` in the body.
 */
export class PdfExportError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  // explicit fields (no constructor parameter properties) so the file runs under plain node type-stripping
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PdfExportError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
