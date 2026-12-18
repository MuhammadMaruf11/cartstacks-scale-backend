// Upload hardening tests with a mocked Cloudinary SDK (NO live Cloudinary is contacted).
import { BadGatewayException } from '@nestjs/common';

let behaviour: (cb: (err: any, res?: any) => void) => void;
let throwOnUpload = false;
jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    uploader: {
      upload_stream: jest.fn((_opts: any, cb: any) => {
        if (throwOnUpload) throw new Error('sdk exploded api_secret=XYZ');
        const { PassThrough } = jest.requireActual('stream');
        const s = new PassThrough();
        s.on('finish', () => behaviour(cb));
        s.resume();
        return s;
      }),
    },
  },
}));

import { CloudinaryService } from './cloudinary.service';

const svc = () =>
  new CloudinaryService({
    get: (k: string) => (k === 'cloudinary.baseFolder' ? 'base' : undefined),
  } as any);

const good = {
  public_id: 'base/misc/a',
  secure_url: 'https://res.cloudinary.com/x/a.png',
  url: 'http://res.cloudinary.com/x/a.png',
  format: 'png',
  width: 1,
  height: 1,
  bytes: 10,
};

describe('MediaStorage CloudinaryService.uploadBuffer', () => {
  beforeEach(() => {
    throwOnUpload = false;
  });

  it('returns the mapped result when secure_url and public_id are present', async () => {
    behaviour = (cb) => cb(null, good);
    await expect(svc().uploadBuffer(Buffer.from('x'), 'misc')).resolves.toMatchObject({
      publicId: 'base/misc/a',
      secureUrl: good.secure_url,
    });
  });

  it.each([
    ['missing secure_url', { ...good, secure_url: undefined }],
    ['missing public_id', { ...good, public_id: undefined }],
    ['empty secure_url', { ...good, secure_url: '' }],
    ['no result', undefined],
  ])('%s -> generic 502, nothing returned', async (_l, res) => {
    behaviour = (cb) => cb(null, res);
    await expect(svc().uploadBuffer(Buffer.from('x'), 'misc')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('provider error -> 502 without raw provider details or secrets', async () => {
    behaviour = (cb) => cb({ message: 'Invalid api_secret abc123', http_code: 401 });
    const err: any = await svc()
      .uploadBuffer(Buffer.from('x'), 'misc')
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(err.getResponse())).not.toMatch(/abc123|api_secret|401/);
  });

  it('a synchronous SDK throw -> 502 without leaking the message', async () => {
    throwOnUpload = true;
    const err: any = await svc()
      .uploadBuffer(Buffer.from('x'), 'misc')
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(err.getResponse())).not.toMatch(/XYZ|api_secret/);
  });
});
