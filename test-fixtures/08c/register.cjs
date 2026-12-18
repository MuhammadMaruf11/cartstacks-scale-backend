// PHASE 08C offline harness ONLY: tsx loads these .ts files as CommonJS, so the stubs are wired through Module._resolveFilename.
// Maps the two packages and the two Nest-heavy order-import services that cannot load offline to small stubs.
const Module = require('node:module');
const path = require('node:path');
const original = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === '@nestjs/common') return original.call(this, path.join(__dirname, 'nest-common.stub.ts'), ...rest);
  if (request === '@prisma/client') return original.call(this, path.join(__dirname, 'prisma-client.stub.ts'), ...rest);
  if (/\/import\/order-import(-retention)?\.service$/.test(request)) return original.call(this, path.join(__dirname, 'import-constants.stub.ts'), ...rest);
  return original.call(this, request, ...rest);
};
