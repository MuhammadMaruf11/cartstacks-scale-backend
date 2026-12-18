import { BadRequestException, Controller, Get, Injectable, Param, PipeTransform, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { parseByteRange } from '../../common/utils/http-range.util';
import { ApiTags } from '@nestjs/swagger';
import { InvoicesService } from './invoices.service';
import { Public } from '../../common/decorators/public.decorator';

// Shape check only (the HMAC signature and expiry are verified by InvoicesService).
const TOKEN_SHAPE = /^v1\.[0-9a-f-]{36}\.\d{9,12}\.[A-Za-z0-9_-]{43}$/;

@Injectable()
class InvoiceTokenPipe implements PipeTransform<string, string> {
  transform(value: string) {
    if (typeof value !== 'string' || value.length > 300 || !TOKEN_SHAPE.test(value)) {
      throw new BadRequestException('Invalid invoice download link');
    }
    return value;
  }
}

// Deliberately a separate controller from InvoicesController, which carries
// a class-level @Roles(SUPER_ADMIN, ADMIN, STAFF) — this route needs no
// interaction with that at all, so it isn't a candidate for
// @Public()-vs-class-level-@Roles() confusion. Its token IS the
// credential: short-lived (60s) and scoped to exactly one invoice (see
// InvoicesService.createDownloadToken / createMyDownloadToken /
// resolveDownloadToken), minted only after the exact same authorization
// check the header-based download used. That makes this a plain,
// self-contained link — not specific to any one download manager — that a
// normal browser, IDM, or any other legitimate download manager can fetch,
// retry, or make range requests against, since re-authenticating never
// depends on a custom Authorization header surviving the request.
@ApiTags('Invoices')
@Controller('invoices')
export class InvoiceDownloadController {
  constructor(private readonly service: InvoicesService) {}

  @Public()
  @Get('download/:token')
  async download(
    // Signed token: v1.<invoiceId>.<exp>.<signature>. A malformed value (e.g. the literal string
    // "undefined" from a client that failed to read the token) is a clear 400 instead of a
    // misleading "expired link" 404; the signature itself is verified by the service.
    @Param('token', InvoiceTokenPipe)
    token: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { invoice, buffer, etag } = await this.service.resolveDownloadToken(token);
    const size = buffer.length;
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${invoice.invoiceNumber}.pdf"`,
      'Accept-Ranges': 'bytes',
      ETag: etag,
      // Not a statement about how many times this URL can be fetched (the token stays valid for
      // repeat/range requests within its 60 s window) — just that nothing upstream should keep its
      // own cached copy under this URL once the token has expired.
      'Cache-Control': 'no-store',
    });

    // If-Range: resume only if the file is still exactly the one the client started; otherwise the
    // range is ignored and the whole current file is sent (RFC 9110 §13.1.5).
    const ifRange = req.headers['if-range'];
    const range = ifRange && ifRange !== etag ? { kind: 'none' as const } : parseByteRange(req.headers.range, size);

    if (range.kind === 'unsatisfiable') {
      res.status(416).set('Content-Range', `bytes */${size}`).end();
      return;
    }
    if (range.kind === 'partial') {
      res
        .status(206)
        .set({
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Content-Length': String(range.end - range.start + 1),
        })
        .end(buffer.subarray(range.start, range.end + 1));
      return;
    }
    res.set('Content-Length', String(size)).status(200).end(buffer);
  }
}
