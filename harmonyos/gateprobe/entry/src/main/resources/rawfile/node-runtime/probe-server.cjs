'use strict';

// P1 gate only: no Tavern data, model credentials, loopback service, or plugin loading.
// Node runs jitless on the pinned OHOS libnode build, so undici/fetch is unavailable
// (no WebAssembly). DNS/TLS/streaming is exercised through the classic node:https stack.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const HTTPS_URL = 'https://nodejs.org/dist/v24.2.0/node-v24.2.0-headers.tar.gz';
const TARGET_BYTES = 1024 * 1024;

function writeStatus(statusPath, value) {
  const file = statusPath || '/dev/null';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temporary, file);
}

function probeHttps() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const report = {
      url: HTTPS_URL,
      transport: 'node:https',
      targetBytes: TARGET_BYTES,
      status: 'running',
      bytes: 0,
      chunks: 0,
      firstChunkMs: null,
      elapsedMs: null,
      sha256Prefix: null,
      cancelled: false
    };
    const hash = crypto.createHash('sha256');
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      report.elapsedMs = Date.now() - started;
      report.status = report.cancelled && report.bytes >= TARGET_BYTES ? 'passed' : 'failed';
      resolve(report);
    };
    const request = https.get(HTTPS_URL, (response) => {
      report.httpStatus = response.statusCode;
      if (response.statusCode !== 200) {
        response.resume();
        finish(new Error('HTTP ' + response.statusCode));
        return;
      }
      response.on('data', (chunk) => {
        if (report.firstChunkMs === null) report.firstChunkMs = Date.now() - started;
        hash.update(chunk);
        report.bytes += chunk.length;
        report.chunks += 1;
        if (report.bytes >= TARGET_BYTES) {
          report.cancelled = true;
          report.sha256Prefix = hash.digest('hex').slice(0, 32);
          response.destroy();
          finish();
        }
      });
      response.on('error', (error) => finish(error));
      response.on('end', () => {
        if (!report.sha256Prefix) report.sha256Prefix = hash.digest('hex').slice(0, 32);
        finish();
      });
    });
    request.setTimeout(30000, () => request.destroy(new Error('TIMEOUT')));
    request.on('error', (error) => finish(error));
  });
}

async function startProbe(options) {
  const configuration = options && typeof options === 'object' ? options : {};
  const root = String(configuration.root || '');
  const statusPath = String(configuration.statusPath || '');
  if (!root || !path.isAbsolute(root)) throw new Error('INVALID_PROBE_ROOT');
  const runtime = { node: process.version, platform: process.platform, arch: process.arch };
  try {
    const https = await probeHttps();
    const report = { runtime, root, https };
    writeStatus(statusPath, report);
    return Object.freeze({
      root,
      statusPath,
      close() { writeStatus(statusPath, report); }
    });
  } catch (error) {
    const report = {
      runtime,
      root,
      https: { status: 'failed', error: String(error && error.message || error) }
    };
    writeStatus(statusPath, report);
    throw Object.assign(new Error(report.https.error), { stage: 'https' });
  }
}

module.exports = { startProbe };
