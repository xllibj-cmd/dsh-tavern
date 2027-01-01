#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../entry/src/main/resources/rawfile/node-runtime/', import.meta.url));
const prefix = 'resources/rawfile/node-runtime/';
const rawfilePayloadPrefix = 'resources/rawfile/runtime-payload/';
const resfilePayloadPrefix = 'resources/resfile/runtime-payload/';
const allowedPayloadEntries = new Set([
  'resources/resfile/runtime-payload/runtime-payload.json',
  'resources/resfile/runtime-payload/runtime-payload.tar.gz',
  'resources/rawfile/runtime-payload/runtime-payload.json',
  'resources/rawfile/runtime-payload/runtime-payload.tar.gz',
]);

function failure(code, entry = '') {
  return Object.assign(new Error(code + (entry ? ': ' + entry : '')), { code, entry });
}

async function sourceInventory(directory = sourceRoot, parent = '') {
  const entries = [];
  for (const name of await readdir(directory)) {
    const absolute = path.join(directory, name),
      relative = parent + name;
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw failure('HOST_ARTIFACT_SOURCE_UNSAFE', relative);
    if (info.isDirectory()) entries.push(...(await sourceInventory(absolute, relative + '/')));
    else {
      if (!info.isFile()) throw failure('HOST_ARTIFACT_SOURCE_UNSAFE', relative);
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of createReadStream(absolute)) {
        hash.update(chunk);
        bytes += chunk.length;
      }
      if (bytes !== info.size) throw failure('HOST_ARTIFACT_SOURCE_LENGTH_MISMATCH', relative);
      if (bytes === 0) throw failure('HOST_ARTIFACT_SOURCE_EMPTY', relative);
      entries.push({ path: relative, bytes, sha256: hash.digest('hex') });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function readExact(fd, buffer, offset, length, position) {
  let done = 0;
  while (done < length) {
    const count = readSync(fd, buffer, offset + done, length - done, position + done);
    if (count <= 0) throw failure('HOST_ARTIFACT_INVALID_ZIP');
    done += count;
  }
}

function readUInt64AsSafe(buf, offset) {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw failure('HOST_ARTIFACT_INVALID_ZIP');
  return Number(value);
}

function locateCentralDirectory(fd, fileSize) {
  if (fileSize < 22) throw failure('HOST_ARTIFACT_INVALID_ZIP');
  const tailSize = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailSize;
  const tail = Buffer.alloc(tailSize);
  readExact(fd, tail, 0, tailSize, tailOffset);
  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailSize) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) throw failure('HOST_ARTIFACT_INVALID_ZIP');
  let entryCount = tail.readUInt16LE(eocdPos + 10);
  let cdSize = tail.readUInt32LE(eocdPos + 12);
  let cdOffset = tail.readUInt32LE(eocdPos + 16);
  const eocdFileOffset = tailOffset + eocdPos;
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorOffset = eocdFileOffset - 20;
    if (locatorOffset < 0) throw failure('HOST_ARTIFACT_INVALID_ZIP');
    const locator = Buffer.alloc(20);
    readExact(fd, locator, 0, 20, locatorOffset);
    if (locator.readUInt32LE(0) !== 0x07064b50) throw failure('HOST_ARTIFACT_INVALID_ZIP');
    const zip64Offset = readUInt64AsSafe(locator, 8);
    if (zip64Offset < 0 || zip64Offset + 56 > fileSize) throw failure('HOST_ARTIFACT_INVALID_ZIP');
    const zip64 = Buffer.alloc(56);
    readExact(fd, zip64, 0, 56, zip64Offset);
    if (zip64.readUInt32LE(0) !== 0x06064b50) throw failure('HOST_ARTIFACT_INVALID_ZIP');
    entryCount = readUInt64AsSafe(zip64, 32);
    cdSize = readUInt64AsSafe(zip64, 40);
    cdOffset = readUInt64AsSafe(zip64, 48);
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) throw failure('HOST_ARTIFACT_INVALID_ZIP');
  return { entryCount, cdSize, cdOffset };
}

function parseZip64Extra(extra, needUncompressed, needCompressed, needLocalOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (id === 0x0001) {
      let cursor = pos;
      const result = {};
      if (needUncompressed) {
        if (cursor + 8 > pos + size) throw failure('HOST_ARTIFACT_INVALID_ZIP');
        result.uncompressedSize = readUInt64AsSafe(extra, cursor);
        cursor += 8;
      }
      if (needCompressed) {
        if (cursor + 8 > pos + size) throw failure('HOST_ARTIFACT_INVALID_ZIP');
        result.compressedSize = readUInt64AsSafe(extra, cursor);
        cursor += 8;
      }
      if (needLocalOffset) {
        if (cursor + 8 > pos + size) throw failure('HOST_ARTIFACT_INVALID_ZIP');
        result.localHeaderOffset = readUInt64AsSafe(extra, cursor);
      }
      return result;
    }
    pos += size;
  }
  throw failure('HOST_ARTIFACT_INVALID_ZIP');
}

function inspectHapZip(filename, limits) {
  let fd;
  try {
    fd = openSync(filename, 'r');
  } catch {
    throw failure('HOST_ARTIFACT_READER_FAILED');
  }
  try {
    const fileSize = fstatSync(fd).size;
    const { entryCount, cdSize, cdOffset } = locateCentralDirectory(fd, fileSize);
    const cd = Buffer.alloc(cdSize);
    readExact(fd, cd, 0, cdSize, cdOffset);
    const limitKeys = Object.keys(limits);
    const result = [];
    const seen = new Set();
    let pos = 0;
    for (let index = 0; index < entryCount; index++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
        throw failure('HOST_ARTIFACT_INVALID_ZIP');
      }
      const method = cd.readUInt16LE(pos + 10);
      const expectedCrc = cd.readUInt32LE(pos + 16);
      let compressedSize = cd.readUInt32LE(pos + 20);
      let uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const externalAttr = cd.readUInt32LE(pos + 38);
      let localHeaderOffset = cd.readUInt32LE(pos + 42);
      const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cd.length) throw failure('HOST_ARTIFACT_INVALID_ZIP');
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      pos = headerEnd;

      const needU = uncompressedSize === 0xffffffff;
      const needC = compressedSize === 0xffffffff;
      const needL = localHeaderOffset === 0xffffffff;
      if (needU || needC || needL) {
        const z64 = parseZip64Extra(extra, needU, needC, needL);
        if (needU) uncompressedSize = z64.uncompressedSize;
        if (needC) compressedSize = z64.compressedSize;
        if (needL) localHeaderOffset = z64.localHeaderOffset;
      }

      const isDir = name.endsWith('/');
      const isSymlink = ((externalAttr >>> 16) & 0o170000) === 0o120000;
      if (
        (name.startsWith(rawfilePayloadPrefix) || name.startsWith(resfilePayloadPrefix)) &&
        !isDir &&
        !allowedPayloadEntries.has(name)
      ) {
        throw failure('HOST_ARTIFACT_UNDECLARED_PAYLOAD', name);
      }
      if (name === prefix.slice(0, -1)) {
        throw failure('HOST_ARTIFACT_UNSAFE_PATH');
      }
      if (!name.startsWith(prefix)) continue;
      const relative = name.slice(prefix.length);
      if (isDir) {
        if (uncompressedSize !== 0 || isSymlink) throw failure('HOST_ARTIFACT_UNSAFE_PATH');
        const directory = relative.replace(/\/+$/, '');
        if (directory && !limitKeys.some((p) => p.startsWith(directory + '/'))) {
          throw failure('HOST_ARTIFACT_EXTRA', relative);
        }
        continue;
      }
      if (
        !relative ||
        relative.includes('\\') ||
        relative.split('/').some((p) => p === '' || p === '.' || p === '..') ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: path safety checks must reject raw control bytes
        /[\x00-\x1f]/.test(relative)
      ) {
        throw failure('HOST_ARTIFACT_UNSAFE_PATH');
      }
      if (seen.has(relative)) throw failure('HOST_ARTIFACT_DUPLICATE', relative);
      seen.add(relative);
      if (!Object.hasOwn(limits, relative)) throw failure('HOST_ARTIFACT_EXTRA', relative);
      if (isSymlink) throw failure('HOST_ARTIFACT_UNSAFE_PATH', relative);
      if (method !== 0) throw failure('HOST_ARTIFACT_NOT_STORED', relative);
      if (uncompressedSize === 0) throw failure('HOST_ARTIFACT_EMPTY', relative);
      if (uncompressedSize !== limits[relative] || compressedSize !== uncompressedSize) {
        throw failure('HOST_ARTIFACT_LENGTH_MISMATCH', relative);
      }
      if (localHeaderOffset + 30 > fileSize) throw failure('HOST_ARTIFACT_INVALID_ZIP');
      const localHeader = Buffer.alloc(30);
      readExact(fd, localHeader, 0, 30, localHeaderOffset);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) throw failure('HOST_ARTIFACT_INVALID_ZIP');
      const localNameLen = localHeader.readUInt16LE(26);
      const localExtraLen = localHeader.readUInt16LE(28);
      const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
      if (dataOffset + uncompressedSize > fileSize) throw failure('HOST_ARTIFACT_INVALID_ZIP');

      const hash = createHash('sha256');
      let remaining = uncompressedSize;
      let readOffset = dataOffset;
      let actualCrc = 0;
      const chunk = Buffer.alloc(Math.min(65536, uncompressedSize));
      while (remaining > 0) {
        const size = Math.min(chunk.length, remaining);
        readExact(fd, chunk, 0, size, readOffset);
        const slice = size === chunk.length ? chunk : chunk.subarray(0, size);
        hash.update(slice);
        actualCrc = crc32(slice, actualCrc);
        readOffset += size;
        remaining -= size;
      }
      if (actualCrc >>> 0 !== expectedCrc >>> 0) throw failure('HOST_ARTIFACT_INVALID_ZIP');
      result.push({ path: relative, bytes: uncompressedSize, sha256: hash.digest('hex') });
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

export async function verifyHostArtifact(hap) {
  if (typeof hap !== 'string' || !hap) throw failure('HOST_ARTIFACT_PATH_REQUIRED');
  const filename = path.resolve(hap);
  const expected = await sourceInventory();
  if (!expected.length) throw failure('HOST_ARTIFACT_SOURCE_EMPTY');
  const limits = Object.fromEntries(expected.map((entry) => [entry.path, entry.bytes]));
  const entries = inspectHapZip(filename, limits);
  const actual = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of expected) {
    const found = actual.get(entry.path);
    if (!found) throw failure('HOST_ARTIFACT_MISSING', entry.path);
    if (found.bytes !== entry.bytes) throw failure('HOST_ARTIFACT_LENGTH_MISMATCH', entry.path);
    if (found.sha256 !== entry.sha256) throw failure('HOST_ARTIFACT_HASH_MISMATCH', entry.path);
  }
  return {
    schema: 1,
    status: 'passed',
    hap: filename,
    files: expected.length,
    bytes: expected.reduce((sum, entry) => sum + entry.bytes, 0),
    entries: expected,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('Usage: node verify-host-artifact.mjs HAP');
    process.exitCode = 1;
  } else {
    verifyHostArtifact(process.argv[2]).then(
      (report) => console.log(JSON.stringify(report, null, 2)),
      (error) => {
        console.error(error.message);
        process.exitCode = 1;
      },
    );
  }
}
