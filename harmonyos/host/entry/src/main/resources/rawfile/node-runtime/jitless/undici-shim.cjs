'use strict';

const fetchShim = require('./fetch-shim.js');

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

module.exports = {
  fetch: undiciFetch,
  Headers: typeof globalThis.Headers === 'function' ? globalThis.Headers : fetchShim.Headers,
  Request: typeof globalThis.Request === 'function' ? globalThis.Request : fetchShim.Request,
  Response: typeof globalThis.Response === 'function' ? globalThis.Response : fetchShim.Response,
  FormData: typeof globalThis.FormData === 'function' ? globalThis.FormData : fetchShim.FormData,
  Blob: typeof globalThis.Blob === 'function' ? globalThis.Blob : fetchShim.Blob,
  File: typeof globalThis.File === 'function' ? globalThis.File : fetchShim.File,
  Dispatcher: ShimDispatcher,
  Agent: ShimAgent,
  Pool: ShimPool,
  Client: ShimClient,
  ProxyAgent: ShimProxyAgent,
  EnvHttpProxyAgent: ShimEnvHttpProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
};