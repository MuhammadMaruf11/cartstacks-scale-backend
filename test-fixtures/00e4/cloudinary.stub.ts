// The spec replaces uploader.upload_stream / destroy; this only supplies the shape.
export const v2: any = {
  config() {},
  uploader: {
    upload_stream: (_o: any, cb: any) => ({ end: () => cb(new Error('not stubbed')) }),
    destroy: async () => ({ result: 'ok' }),
  },
};
