#!/usr/bin/env node
/**
 * Build-time deterministic runtime payload packer.
 *
 * Input is a staged HarmonyOS Tavern runtime tree. Output is a single
 * USTAR/Gzip archive plus a small manifest intended for HAP rawfile
 * packaging. No package manager, shell command or network access is used.
 */
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { createWriteStream } from 'node:fs';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const defaultSource = path.join(repository, 'output/harmonyos-toolchain/dsh-tavern-runtime-v12');
const defaultDestination = path.join(
  repository,
  'harmonyos/host/entry/src/main/resources/rawfile/runtime-payload'
);

const digest = value => createHash('sha256').update(value).digest('hex');
const octal = (value, width) => value.toString(8).padStart(width, '0') + '\0';

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function assertNoOverlap(source, destination) {
  if (contains(source, destination) || contains(destination, source)) {
    throw new Error('Source/destination overlap');
  }
  const protectedPaths = [
    path.join(repository, 'output/harmonyos-toolchain/dsh-runtime'),
    path.join(repository, 'output/harmonyos-toolchain/dsh-runtime-device'),
  ];
  for (const protectedPath of protectedPaths) {
    if (contains(protectedPath, destination) || contains(destination, protectedPath)) {
      throw new Error('Protected P2 runtime path: ' + destination);
    }
  }
}

function collectEntries(root, directory = root, entries = []) {
  for (const name of readdirSync(directory).sort()) {
    const absolute = path.join(directory, name);
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    const info = lstatSync(absolute);
    if (info.isSymbolicLink()) throw new Error('Runtime payload symlink is forbidden: ' + absolute);
    if (info.isDirectory()) {
      entries.push({ relative, absolute, isDirectory: true, size: 0 });
      collectEntries(root, absolute, entries);
      continue;
    }
    if (!info.isFile()) throw new Error('Runtime payload special file is forbidden: ' + absolute);
    if (/\.(node|dylib|dll|so)(?:\.\d+)*$/.test(name)) {
      throw new Error('Runtime payload native binary is forbidden: ' + absolute);
    }
    entries.push({ relative, absolute, isDirectory: false, size: info.size });
  }
  return entries;
}

function splitTarName(relative) {
  const name = Buffer.from(relative, 'utf8');
  if (name.length <= 100) return { name: relative, prefix: '' };
  const parts = relative.split('/');
  while (parts.length > 1) {
    const prefix = parts.slice(0, -1).join('/');
    const base = parts[parts.length - 1];
    if (Buffer.from(prefix, 'utf8').length <= 155 && Buffer.from(base, 'utf8').length <= 100) {
      return { name: base, prefix };
    }
    parts.pop();
  }
  throw new Error('Runtime payload path is too long for USTAR: ' + relative);
}

function tarHeader(relative, size, isDirectory) {
  const { name, prefix } = splitTarName(relative);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(isDirectory ? '0000755\0' : '0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(octal(size, 11), 124, 12, 'ascii');
  header.write(octal(0, 11), 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(isDirectory ? '5' : '0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function writeTruncated(destination, value) {
  const temporary = destination + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, destination);
}

export async function packageRuntimePayload(options = {}) {
  const source = path.resolve(options.source || defaultSource);
  const destination = path.resolve(options.destination || defaultDestination);
  const archiveName = options.archiveName || 'runtime-payload.tar.gz';
  const manifestName = options.manifestName || 'runtime-payload.json';
  const runtimeSequence = Number.isInteger(options.runtimeSequence) ? options.runtimeSequence : 13;
  if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error('Runtime payload source is missing: ' + source);
  assertNoOverlap(source, destination);

  const runtimeManifestPath = path.join(source, 'runtime-manifest.json');
  if (!existsSync(runtimeManifestPath)) throw new Error('Runtime manifest is missing: ' + runtimeManifestPath);
  const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf8'));
  const entries = collectEntries(source);
  const files = entries.filter(entry => !entry.isDirectory && entry.relative !== 'runtime-manifest.json');
  if (files.length === 0) throw new Error('Runtime payload is empty');

  mkdirSync(destination, { recursive: true });
  const archivePath = path.join(destination, archiveName);
  const manifestPath = path.join(destination, manifestName);
  const temporaryArchive = archivePath + '.tmp';
  rmSync(temporaryArchive, { force: true });

  const archiveHash = createHash('sha256');
  const treeHash = createHash('sha256');
  let bytes = 0;
  const gzip = createGzip({ level: 9, memLevel: 9, strategy: 0, mtime: 0 });
  const hashing = new Transform({
    transform(chunk, encoding, callback) {
      archiveHash.update(chunk);
      callback(null, chunk);
    }
  });
  const output = createWriteStream(temporaryArchive, { mode: 0o644 });
  const archivePipeline = pipeline(gzip, hashing, output);

  try {
    for (const entry of entries) {
      const header = tarHeader(entry.relative, entry.size, entry.isDirectory);
      if (!gzip.write(header) || (entry.isDirectory && !gzip.write(Buffer.alloc(0)))) {
        await new Promise(resolve => gzip.once('drain', resolve));
      }
      if (entry.isDirectory) continue;
      const content = readFileSync(entry.absolute);
      if (content.length !== entry.size) throw new Error('Runtime payload file changed while packaging: ' + entry.relative);
      if (entry.relative !== 'runtime-manifest.json') {
        treeHash.update(entry.relative + '\0');
        treeHash.update(content);
        bytes += content.length;
      }
      if (!gzip.write(content)) await new Promise(resolve => gzip.once('drain', resolve));
      const padding = entry.size % 512 === 0 ? 0 : 512 - entry.size % 512;
      if (padding !== 0 && !gzip.write(Buffer.alloc(padding))) {
        await new Promise(resolve => gzip.once('drain', resolve));
      }
    }
    if (!gzip.write(Buffer.alloc(1024))) await new Promise(resolve => gzip.once('drain', resolve));
    gzip.end();
    await archivePipeline;
  } catch (error) {
    gzip.destroy();
    rmSync(temporaryArchive, { force: true });
    throw error;
  }

  const archiveSha256 = archiveHash.digest('hex');
  const treeSha256 = treeHash.digest('hex');
  if (runtimeManifest.treeSha256 !== treeSha256) {
    rmSync(temporaryArchive, { force: true });
    throw new Error('Runtime tree hash differs from staged manifest');
  }
  if (runtimeManifest.files !== files.length || runtimeManifest.bytes !== bytes) {
    rmSync(temporaryArchive, { force: true });
    throw new Error('Runtime inventory differs from staged manifest');
  }

  const shortHash = archiveSha256.slice(0, 8);
  const payloadManifest = {
    schema: 1,
    kind: 'harmony-tavern-runtime-payload',
    runtimeSequence,
    runtimeDirectory: `dsh-tavern-runtime-v${runtimeSequence}-${shortHash}`,
    dshVersion: runtimeManifest.dshVersion,
    tavernVersion: runtimeManifest.tavernVersion,
    archive: {
      name: archiveName,
      format: 'ustar-gzip',
      sha256: archiveSha256,
      bytes: statSync(temporaryArchive).size,
    },
    runtime: {
      files: files.length,
      bytes,
      treeSha256,
      manifestSha256: digest(readFileSync(runtimeManifestPath)),
    },
    profile: runtimeManifest.profile,
  };

  renameSync(temporaryArchive, archivePath);
  writeTruncated(manifestPath, payloadManifest);
  return payloadManifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {};
    for (let index = 2; index < process.argv.length; index++) {
      const name = process.argv[index];
      if (name === '--runtime-sequence') {
        const value = Number(process.argv[++index]);
        if (!Number.isInteger(value) || value < 1) throw new Error('Invalid runtime sequence');
        options.runtimeSequence = value;
        continue;
      }
      if (!['--source', '--destination', '--archive-name', '--manifest-name'].includes(name) || !process.argv[index + 1]) {
        throw new Error('Usage: package-runtime-payload.mjs [--source PATH] [--destination DIR] [--runtime-sequence N]');
      }
      options[name.slice(2)] = process.argv[++index];
    }
    const manifest = await packageRuntimePayload(options);
    console.log(`Packaged runtime ${manifest.runtimeDirectory}: ${manifest.runtime.files} files, archive sha256=${manifest.archive.sha256}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
