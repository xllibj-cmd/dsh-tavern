'use strict';

const fetchShim = require('./fetch-shim.js');
const http = require('node:http');
const https = require('node:https');

class ShimDispatcher {
  constructor(options = {}) {
    this.options = options && typeof options === 'object' ? { ...options } : {};
    this.connect = this.options.connect && typeof this.options.connect === 'object' ? { ...this.options.connect } : undefined;
    this.closed = false;
    this.destroyed = false;
  }
  async close() {
    this.closed = true;
  }
  async destroy() {
    this.closed = true;
    this.destroyed = true;
  }
}

class ShimAgent extends ShimDispatcher {}
class ShimPool extends ShimDispatcher {
  constructor(origin, options = {}) {
    super(options);
    this.origin = origin;
  }
}
class ShimClient extends ShimPool {}
class ShimProxyAgent extends ShimDispatcher {
  constructor(options = {}) {
    const normalized = typeof options === 'string' ? { uri: options } : (options || {});
    super(normalized);
    this.uri = normalized.uri;
  }
}
class ShimEnvHttpProxyAgent extends ShimDispatcher {}

let globalDispatcher = new ShimAgent();

function getGlobalDispatcher() {
  return globalDispatcher;
}

function setGlobalDispatcher(dispatcher) {
  if (dispatcher && typeof dispatcher === 'object') {
    globalDispatcher = dispatcher;
  }
}

function undiciFetch(input, init) {
  const fn = typeof globalThis.fetch === 'function' ? globalThis.fetch : fetchShim.shimFetch;
  return fn(input, init);
}

// Minimal stand-in for undici's low-level request(): same response shape
// ({ statusCode, headers, trailers, body: Readable }) on top of node:http(s).
// Dispatcher and timeout options are accepted and ignored, like the shim agents.
function request(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(String(url));
    const lib = target.protocol === 'http:' ? http : https;
    const headers = flattenHeaders(init.headers);
    const method = String(init.method || 'POST').toUpperCase();
    const req = lib.request(target, { method, headers }, (res) => {
      resolve({ statusCode: res.statusCode, headers: res.headers, trailers: {}, body: res });
    });
    req.on('error', reject);
    if (init.signal) {
      const onAbort = () => req.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      if (init.signal.aborted) return onAbort();
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
    const body = init.body;
    if (body == null) return req.end();
    if (typeof body.pipe === 'function') return body.pipe(req);
    req.end(typeof body === 'string' ? body : Buffer.from(body));
  });
}

// undici accepts either a flat [name, value, ...] list or a plain record.
function flattenHeaders(headers) {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    const out = {};
    for (let index = 0; index + 1 < headers.length; index += 2) out[String(headers[index])] = headers[index + 1];
    return out;
  }
  return { ...headers };
}

// Every property below must stay a plain identifier or literal: cjs-module-lexer drops
// the whole object as soon as one value is a conditional expression, which hides every
// named export from ESM importers such as "import { Agent } from 'undici'".
const HeadersImpl = typeof globalThis.Headers === 'function' ? globalThis.Headers : fetchShim.Headers;
const RequestImpl = typeof globalThis.Request === 'function' ? globalThis.Request : fetchShim.Request;
const ResponseImpl = typeof globalThis.Response === 'function' ? globalThis.Response : fetchShim.Response;
const FormDataImpl = typeof globalThis.FormData === 'function' ? globalThis.FormData : fetchShim.FormData;
const BlobImpl = typeof globalThis.Blob === 'function' ? globalThis.Blob : fetchShim.Blob;
const FileImpl = typeof globalThis.File === 'function' ? globalThis.File : fetchShim.File;

module.exports = {
  fetch: undiciFetch,
  request,
  Headers: HeadersImpl,
  Request: RequestImpl,
  Response: ResponseImpl,
  FormData: FormDataImpl,
  Blob: BlobImpl,
  File: FileImpl,
  Dispatcher: ShimDispatcher,
  Agent: ShimAgent,
  Pool: ShimPool,
  Client: ShimClient,
  ProxyAgent: ShimProxyAgent,
  EnvHttpProxyAgent: ShimEnvHttpProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
};