#!/usr/bin/env node
// Build-machine check only: compare ALL bootstrap rawfiles, never extract the
// HAP or inspect signing configuration, key material or unrelated ZIP members.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const run = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../entry/src/main/resources/rawfile/node-runtime/', import.meta.url));
const prefix = 'resources/rawfile/node-runtime/';
function failure(code, entry = '') {
  return Object.assign(new Error(code + (entry ? ': ' + entry : '')), { code, entry });
}
async function sourceInventory(directory = sourceRoot, parent = '') {
  const entries = [];
  for (const name of await readdir(directory)) {
    const absolute = path.join(directory, name), relative = parent + name;
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw failure('HOST_ARTIFACT_SOURCE_UNSAFE', relative);
    if (info.isDirectory()) entries.push(...await sourceInventory(absolute, relative + '/'));
    else {
      if (!info.isFile()) throw failure('HOST_ARTIFACT_SOURCE_UNSAFE', relative);
      const hash = createHash('sha256'); let bytes = 0;
      for await (const chunk of createReadStream(absolute)) { hash.update(chunk); bytes += chunk.length; }
      if (bytes !== info.size) throw failure('HOST_ARTIFACT_SOURCE_LENGTH_MISMATCH', relative);
      if (bytes === 0) throw failure('HOST_ARTIFACT_SOURCE_EMPTY', relative);
      entries.push({ path: relative, bytes, sha256: hash.digest('hex') });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}
// zipfile reads the central directory (including ZIP64) and checks CRC.
// Only stored bootstrap files are accepted: getRawFd reads a raw HAP slice,
// not decompressed ZIP bytes. Unrelated members are never opened.
// Sizes are bounded by source inventory BEFORE content reads.
const reader = String.raw`
import hashlib, json, stat, sys, zipfile
prefix = 'resources/rawfile/node-runtime/'
limits = json.loads(sys.argv[2])
class Invalid(Exception):
    def __init__(self, code, entry=''):
        self.code, self.entry = code, entry
try:
    result, seen = [], set()
    with zipfile.ZipFile(sys.argv[1]) as z:
        for info in z.infolist():
            name = info.filename
            if name.startswith('resources/rawfile/runtime-payload/') and not info.is_dir() and name not in ('resources/rawfile/runtime-payload/runtime-payload.json','resources/rawfile/runtime-payload/runtime-payload.tar.gz'):
                raise Invalid('HOST_ARTIFACT_UNDECLARED_PAYLOAD', name)
            if name == prefix.rstrip('/'):
                raise Invalid('HOST_ARTIFACT_UNSAFE_PATH')
            if not name.startswith(prefix): continue
            relative = name[len(prefix):]
            if info.is_dir():
                if info.file_size or stat.S_ISLNK(info.external_attr >> 16): raise Invalid('HOST_ARTIFACT_UNSAFE_PATH')
                directory = relative.rstrip('/')
                if directory and not any(p.startswith(directory + '/') for p in limits): raise Invalid('HOST_ARTIFACT_EXTRA', relative)
                continue
            if not relative or '\\' in relative or any(p in ('', '.', '..') for p in relative.split('/')) or any(ord(c) < 32 for c in relative):
                raise Invalid('HOST_ARTIFACT_UNSAFE_PATH')
            if relative in seen: raise Invalid('HOST_ARTIFACT_DUPLICATE', relative)
            seen.add(relative)
            if relative not in limits: raise Invalid('HOST_ARTIFACT_EXTRA', relative)
            if stat.S_ISLNK(info.external_attr >> 16): raise Invalid('HOST_ARTIFACT_UNSAFE_PATH', relative)
            if info.compress_type != zipfile.ZIP_STORED: raise Invalid('HOST_ARTIFACT_NOT_STORED', relative)
            if info.file_size == 0: raise Invalid('HOST_ARTIFACT_EMPTY', relative)
            if info.file_size != limits[relative]: raise Invalid('HOST_ARTIFACT_LENGTH_MISMATCH', relative)
            digest, size = hashlib.sha256(), 0
            with z.open(info) as stream:
                while True:
                    block = stream.read(65536)
                    if not block: break
                    size += len(block)
                    if size > limits[relative]: raise Invalid('HOST_ARTIFACT_LENGTH_MISMATCH', relative)
                    digest.update(block)
            result.append({'path': relative, 'bytes': size, 'sha256': digest.hexdigest()})
    print(json.dumps({'entries': result}))
except Invalid as error:
    print(json.dumps({'errorCode': error.code, 'entry': error.entry}))
except Exception:
    print(json.dumps({'errorCode': 'HOST_ARTIFACT_INVALID_ZIP'}))
`;

export async function verifyHostArtifact(hap) {
  if (typeof hap !== 'string' || !hap) throw failure('HOST_ARTIFACT_PATH_REQUIRED');
  const filename = path.resolve(hap);
  const expected = await sourceInventory();
  if (!expected.length) throw failure('HOST_ARTIFACT_SOURCE_EMPTY');
  let result;
  try {
    const { stdout } = await run('python3', ['-c', reader, filename,
      JSON.stringify(Object.fromEntries(expected.map(entry => [entry.path, entry.bytes])))],
    { timeout: 30000, maxBuffer: 1024 * 1024 });
    result = JSON.parse(stdout);
  } catch { throw failure('HOST_ARTIFACT_READER_FAILED'); }
  if (result.errorCode) throw failure(result.errorCode, result.entry);
  const actual = new Map(result.entries.map(entry => [entry.path, entry]));
  for (const entry of expected) {
    const found = actual.get(entry.path);
    if (!found) throw failure('HOST_ARTIFACT_MISSING', entry.path);
    if (found.bytes !== entry.bytes) throw failure('HOST_ARTIFACT_LENGTH_MISMATCH', entry.path);
    if (found.sha256 !== entry.sha256) throw failure('HOST_ARTIFACT_HASH_MISMATCH', entry.path);
  }
  return { schema: 1, status: 'passed', hap: filename, files: expected.length,
    bytes: expected.reduce((sum, entry) => sum + entry.bytes, 0), entries: expected };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('Usage: node verify-host-artifact.mjs HAP'); process.exitCode = 1;
  } else {
    verifyHostArtifact(process.argv[2]).then(report => console.log(JSON.stringify(report, null, 2)),
      error => { console.error(error.message); process.exitCode = 1; });
  }
}
