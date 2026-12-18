// Unit-level: the download handler streams the file itself (@Res) so the global { success, data } envelope cannot wrap
// it. No real HTTP server, PostgreSQL or Docker is involved.
import { NotFoundException } from '@nestjs/common';
import { Readable, Writable } from 'stream';
import { BackupsController } from './backups.controller';

function fakeRes() {
  const chunks: Buffer[] = [];
  const res: any = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  res.headers = {} as Record<string, string>;
  res.set = (h: Record<string, string>) => Object.assign(res.headers, h);
  res.destroy = jest.fn(Writable.prototype.destroy.bind(res));
  return { res, chunks };
}

describe('BackupsController.download', () => {
  it('sends the raw file bytes with attachment headers (not a JSON envelope) and returns nothing', async () => {
    const svc: any = {
      openForDownload: jest.fn(async () => ({
        stream: Readable.from([Buffer.from('PGDMP-'), Buffer.from('bytes')]),
        fileName: 'bikubuy-manual-2026-01-01T00-00-00Z.dump',
      })),
    };
    const { res, chunks } = fakeRes();
    const out = await new BackupsController(svc).download('3f1c2d9e-1111-4222-8333-444455556666', res);
    expect(out).toBeUndefined();
    expect(Buffer.concat(chunks).toString()).toBe('PGDMP-bytes');
    expect(res.headers['Content-Type']).toBe('application/octet-stream');
    expect(res.headers['Content-Disposition']).toBe('attachment; filename="bikubuy-manual-2026-01-01T00-00-00Z.dump"');
    expect(res.headers['Cache-Control']).toBe('no-store');
  });

  it('a missing/removed backup is thrown BEFORE any header or byte is written (ordinary JSON 404)', async () => {
    const svc: any = { openForDownload: jest.fn(async () => { throw new NotFoundException('The backup file is no longer on disk'); }) };
    const { res, chunks } = fakeRes();
    await expect(new BackupsController(svc).download('3f1c2d9e-1111-4222-8333-444455556666', res)).rejects.toBeInstanceOf(NotFoundException);
    expect(res.headers).toEqual({});
    expect(chunks).toHaveLength(0);
  });

  it('a stream error mid-download aborts the connection instead of ending a truncated file as complete', async () => {
    const broken = new Readable({ read() { this.push(Buffer.from('half')); this.destroy(new Error('disk read error')); } });
    const svc: any = { openForDownload: jest.fn(async () => ({ stream: broken, fileName: 'bikubuy-manual-x.dump' })) };
    const { res } = fakeRes();
    await new BackupsController(svc).download('3f1c2d9e-1111-4222-8333-444455556666', res);
    expect(res.destroy).toHaveBeenCalled();
  });
});
