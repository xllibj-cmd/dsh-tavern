#!/usr/bin/env node
/**
 * Build-time deterministic runtime payload packer.
 *
 * Input is a staged HarmonyOS Tavern runtime tree. Output is a single
 * USTAR/Gzip archive plus a small manifest intended for HAP rawfile
 * packaging. Git HEAD is read at build time only; no shell or network access is used.
 */
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { createWriteStream, realpathSync, openSync, readSync, fstatSync, closeSync, constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAILY_RUNTIME_SOURCE } from './prepare-daily-runtime.mjs';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const defaultSource = DAILY_RUNTIME_SOURCE;
const defaultDestination = path.join(repository, 'harmonyos/host/entry/src/main/resources/resfile/runtime-payload');

const digest = (value) => createHash('sha256').update(value).digest('hex');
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

function assertRepositoryMirror(source, relative, repositoryRelative, options = {}) {
  const runtimeRoot = path.join(source, relative);
  const repositoryRoot = path.join(repository, repositoryRelative);
  for (const root of [runtimeRoot, repositoryRoot]) {
    if (!existsSync(root) || !statSync(root).isDirectory())
      throw new Error('RUNTIME_SOURCE_DRIFT: missing mirror ' + root);
  }
  const forbidden = new Set([
    '.git',
    '.bin',
    '.pnpm',
    '.DS_Store',
    '.env',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    'coverage',
    'tests',
    'test',
  ]);
  function collect(root) {
    const files = new Map();
    function walk(directory) {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (forbidden.has(entry.name)) continue;
        if (options.omitModules && entry.isDirectory() && entry.name === 'node_modules') continue;
        const filename = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('RUNTIME_SOURCE_DRIFT: link in ' + filename);
        if (entry.isDirectory()) {
          walk(filename);
          continue;
        }
        if (!entry.isFile()) throw new Error('RUNTIME_SOURCE_DRIFT: special file ' + filename);
        files.set(path.relative(root, filename).split(path.sep).join('/'), digest(readFileSync(filename)));
      }
    }
    walk(root);
    return files;
  }
  const runtimeFiles = collect(runtimeRoot);
  const repositoryFiles = collect(repositoryRoot);
  if (runtimeFiles.size !== repositoryFiles.size) {
    throw new Error(`RUNTIME_SOURCE_DRIFT: ${relative} count ${runtimeFiles.size} != ${repositoryFiles.size}`);
  }
  for (const [name, expected] of repositoryFiles) {
    if (runtimeFiles.get(name) !== expected) throw new Error('RUNTIME_SOURCE_DRIFT: ' + relative + '/' + name);
  }
}

export function assertRuntimeMatchesRepository(source) {
  const aggregate = 'node_modules/dsh-profile-tavern';
  for (const name of ['lib', 'prompts']) {
    assertRepositoryMirror(source, `${aggregate}/tavern-plugin/${name}`, `tavern-plugin/${name}`);
  }
  for (const name of [
    'dsh-tavern-remote',
    'dsh-better-sidebar',
    'dsh-dream-skin',
    'dsh-image-gen',
    'dsh-tavern-card-memory',
  ]) {
    assertRepositoryMirror(source, `${aggregate}/tavern-plugin/packages/${name}`, `tavern-plugin/packages/${name}`);
  }
  assertRepositoryMirror(source, 'node_modules/dsh-web-mobile', 'node_modules/dsh-web-mobile', { omitModules: true });
  for (const [runtimeFile, repositoryFile] of [
    [`${aggregate}/tavern-plugin/package.json`, 'tavern-plugin/package.json'],
    [`${aggregate}/tavern-plugin/cordis.patch.yml`, 'tavern-plugin/cordis.patch.yml'],
    [`${aggregate}/plugin.patch.yml`, 'plugin.patch.yml'],
    [`${aggregate}/cordis.patch.yml`, 'cordis.patch.yml'],
    [`${aggregate}/LICENSE`, 'LICENSE'],
    [`${aggregate}/config/dsh-compatibility.json`, 'config/dsh-compatibility.json'],
    [`${aggregate}/config/plugin-web.patch.yml`, 'config/plugin-web.patch.yml'],
    [`${aggregate}/config/plugin-web.LICENSE`, 'config/plugin-web.LICENSE'],
  ]) {
    if (
      digest(readFileSync(path.join(source, runtimeFile))) !==
      digest(readFileSync(path.join(repository, repositoryFile)))
    ) {
      throw new Error('RUNTIME_SOURCE_DRIFT: ' + runtimeFile);
    }
  }
}

function assertCanonicalPath(target, allowMissing = false) {
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new Error('Runtime payload symlink is forbidden: ' + current);
      if (!info.isDirectory()) throw new Error('Runtime payload non-directory: ' + current);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') return;
      throw error;
    }
  }
  if (realpathSync(target) !== path.resolve(target)) throw new Error('Non-canonical runtime path: ' + target);
}

function assertPublicName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
    throw new Error('Invalid payload output name');
  }
}

function assertNotSecret(relative) {
  const parts = relative.toLowerCase().split('/');
  const name = parts.at(-1);
  // Exact operational names/extensions, never broad 'key'/'profile' substring
  // matching: packages such as object-keys and keys.js are public code.
  if (
    parts.some((part) => ['.ssh', '.aws', '.gnupg', '.git'].includes(part)) ||
    ['data', 'profiles', 'signing'].includes(parts[0]) ||
    /^\.env(?:\.|$)/.test(name) ||
    [
      '.npmrc',
      '.yarnrc',
      '.yarnrc.yml',
      'id_rsa',
      'id_ed25519',
      'id_ecdsa',
      'signing-config.json',
      'signingconfig.json',
      'credentials.json',
    ].includes(name) ||
    /\.(p12|pfx|p7b|jks|keystore|mobileprovision|provisionprofile)$/.test(name)
  ) {
    throw new Error('Runtime payload secret/private file is forbidden: ' + relative);
  }
}

function collectEntries(root, inventory, directory = root, entries = [], totals = { files: 0, bytes: 0 }) {
  for (const name of readdirSync(directory).sort()) {
    const absolute = path.join(directory, name);
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    const info = lstatSync(absolute);
    assertNotSecret(relative);
    if (info.isSymbolicLink()) throw new Error('Runtime payload symlink is forbidden: ' + absolute);
    if (info.isDirectory()) {
      entries.push({ relative, absolute, isDirectory: true, size: 0 });
      collectEntries(root, inventory, absolute, entries, totals);
      continue;
    }
    if (!info.isFile()) throw new Error('Runtime payload special file is forbidden: ' + absolute);
    if (/\.(node|dylib|dll|so)(?:\.\d+)*$/.test(name)) {
      throw new Error('Runtime payload native binary is forbidden: ' + absolute);
    }
    if (relative !== 'runtime-manifest.json') {
      totals.files++;
      if (totals.files > inventory.files || info.size > inventory.bytes - totals.bytes)
        throw new Error('Runtime inventory exceeds staged manifest');
      totals.bytes += info.size;
    }
    entries.push({ relative, absolute, isDirectory: false, size: info.size, info });
  }
  return entries;
}

function splitTarName(relative) {
  const name = Buffer.from(relative, 'utf8');
  if (name.length <= 100) return { name: relative, prefix: '' };
  for (let index = relative.lastIndexOf('/'); index > 0; index = relative.lastIndexOf('/', index - 1)) {
    const prefix = relative.slice(0, index);
    const base = relative.slice(index + 1);
    if (Buffer.from(prefix, 'utf8').length <= 155 && Buffer.from(base, 'utf8').length <= 100) {
      return { name: base, prefix };
    }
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
  const runtimeSequence = Number.isInteger(options.runtimeSequence) ? options.runtimeSequence : 15;
  assertPublicName(archiveName);
  assertPublicName(manifestName);
  if (archiveName === manifestName || archiveName + '.tmp' === manifestName || manifestName + '.tmp' === archiveName)
    throw new Error('Conflicting payload output names');
  // Inspect raw components before path.resolve can hide a link followed by '..'.
  const absoluteInput = (value) => (path.isAbsolute(value) ? value : process.cwd() + path.sep + value);
  assertCanonicalPath(absoluteInput(options.source || defaultSource));
  assertCanonicalPath(absoluteInput(options.destination || defaultDestination), true);
  if (!existsSync(source) || !statSync(source).isDirectory())
    throw new Error('Runtime payload source is missing: ' + source);
  assertNoOverlap(source, destination);

  const runtimeManifestPath = path.join(source, 'runtime-manifest.json');
  const manifestInfo = lstatSync(runtimeManifestPath);
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) throw new Error('Runtime manifest symlink/special file');
  if (!existsSync(runtimeManifestPath)) throw new Error('Runtime manifest is missing: ' + runtimeManifestPath);
  const manifestContent = readFileSync(runtimeManifestPath);
  const runtimeManifest = JSON.parse(manifestContent);
  if (
    !Number.isSafeInteger(runtimeManifest.files) ||
    runtimeManifest.files < 1 ||
    !Number.isSafeInteger(runtimeManifest.bytes) ||
    runtimeManifest.bytes < 0 ||
    !/^[a-f0-9]{64}$/.test(runtimeManifest.treeSha256 || '')
  )
    throw new Error('Invalid runtime inventory');
  if (runtimeManifest.refresh?.strategy === 'repository-owned-code-refresh-v1') {
    assertRuntimeMatchesRepository(source);
  }
  const entries = collectEntries(source, runtimeManifest);
  const files = entries.filter((entry) => !entry.isDirectory && entry.relative !== 'runtime-manifest.json');
  if (files.length === 0) throw new Error('Runtime payload is empty');

  const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repository,
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
  mkdirSync(destination, { recursive: true });
  const archivePath = path.join(destination, archiveName);
  const manifestPath = path.join(destination, manifestName);
  const temporaryArchive = archivePath + '.tmp';
  for (const filename of [archivePath, manifestPath, temporaryArchive, manifestPath + '.tmp']) {
    try {
      const info = lstatSync(filename);
      if (info.isSymbolicLink() || !info.isFile())
        throw new Error('Runtime payload output symlink/special file: ' + filename);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  rmSync(temporaryArchive, { force: true });

  const archiveHash = createHash('sha256');
  const treeHash = createHash('sha256');
  let bytes = 0;
  const gzip = createGzip({ level: 9, memLevel: 9, strategy: 0, mtime: 0 });
  const hashing = new Transform({
    transform(chunk, _encoding, callback) {
      archiveHash.update(chunk);
      callback(null, chunk);
    },
  });
  // Readable.from + pipeline propagate backpressure and destroy every stream on
  // either producer or destination failure. No orphaned drain/error promises.
  async function* tarChunks() {
    for (const entry of entries) {
      yield tarHeader(entry.relative, entry.size, entry.isDirectory);
      if (entry.isDirectory) continue;
      const current = lstatSync(entry.absolute);
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.ino !== entry.info.ino ||
        current.dev !== entry.info.dev
      ) {
        throw new Error('Runtime payload file changed while packaging: ' + entry.relative);
      }
      const fd = openSync(
        entry.absolute,
        constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
      );
      let total = 0;
      const isManifest = entry.relative === 'runtime-manifest.json';
      const fileHash = isManifest ? createHash('sha256') : treeHash;
      try {
        const opened = fstatSync(fd);
        if (
          !opened.isFile() ||
          opened.ino !== current.ino ||
          opened.dev !== current.dev ||
          opened.size !== entry.size
        ) {
          throw new Error('Runtime payload file changed while packaging: ' + entry.relative);
        }
        if (!isManifest) fileHash.update(entry.relative + '\0');
        for (;;) {
          // Each yielded buffer is owned by the pipeline, not reused while gzip
          // may still hold it; at most stream highWaterMarks plus one chunk live.
          const chunk = Buffer.allocUnsafe(64 * 1024);
          const count = readSync(fd, chunk, 0, chunk.length, null);
          if (!count) break;
          total += count;
          if (total > entry.size) throw new Error('Runtime payload file changed while packaging: ' + entry.relative);
          const content = chunk.subarray(0, count);
          fileHash.update(content);
          if (!isManifest) bytes += count;
          yield content;
        }
        const after = fstatSync(fd),
          named = lstatSync(entry.absolute);
        if (
          total !== entry.size ||
          after.size !== entry.size ||
          after.mtimeMs !== entry.info.mtimeMs ||
          after.ctimeMs !== entry.info.ctimeMs ||
          named.isSymbolicLink() ||
          named.ino !== current.ino ||
          named.dev !== current.dev
        ) {
          throw new Error('Runtime payload file changed while packaging: ' + entry.relative);
        }
        if (isManifest && fileHash.digest('hex') !== digest(manifestContent))
          throw new Error('Runtime manifest changed while packaging');
      } finally {
        closeSync(fd);
      }
      const padding = (512 - (entry.size % 512)) % 512;
      if (padding) yield Buffer.alloc(padding);
    }
    yield Buffer.alloc(1024);
  }
  try {
    await pipeline(Readable.from(tarChunks()), gzip, hashing, createWriteStream(temporaryArchive, { mode: 0o644 }));
  } catch (error) {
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
    hostCompatibility: runtimeManifest.dshVersion === '0.2.2-rc.5' ? 'harmony-v36-v1' : 'harmony-basic-v1',
    sourceRevision,
    ...(runtimeManifest.cliRuntimeLockSha256 === undefined
      ? {}
      : { cliRuntimeLockSha256: runtimeManifest.cliRuntimeLockSha256 }),
    ...(runtimeManifest.tavernLockSha256 === undefined ? {} : { tavernLockSha256: runtimeManifest.tavernLockSha256 }),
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
      manifestSha256: digest(manifestContent),
    },
    profile: runtimeManifest.profile,
    ...(runtimeManifest.refresh === undefined ? {} : { runtimeRefresh: runtimeManifest.refresh }),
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
      if (
        !['--source', '--destination', '--archive-name', '--manifest-name'].includes(name) ||
        !process.argv[index + 1]
      ) {
        throw new Error(
          'Usage: package-runtime-payload.mjs [--source PATH] [--destination DIR] [--runtime-sequence N]',
        );
      }
      options[name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = process.argv[++index];
    }
    const manifest = await packageRuntimePayload(options);
    console.log(
      `Packaged runtime ${manifest.runtimeDirectory}: ${manifest.runtime.files} files, archive sha256=${manifest.archive.sha256}`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
