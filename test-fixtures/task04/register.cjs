// Task 04 offline harness ONLY: tsx loads .ts as CommonJS, so stubs are wired through Module._resolveFilename.
const Module = require('node:module');
const path = require('node:path');
const original = Module._resolveFilename;
const map = { '@nestjs/common': 'nest-common.stub.ts', '@prisma/client': 'prisma-client.stub.ts', bcrypt: 'bcrypt.stub.ts', '@nestjs/config': 'nest-config.stub.ts', bullmq: 'bullmq.stub.ts', '@nestjs/bullmq': 'nest-bullmq.stub.ts', 'sanitize-html': 'sanitize-html.stub.ts' };
Module._resolveFilename = function (request, ...rest) {
  if (map[request]) return original.call(this, path.join(__dirname, map[request]), ...rest);
  return original.call(this, request, ...rest);
};
