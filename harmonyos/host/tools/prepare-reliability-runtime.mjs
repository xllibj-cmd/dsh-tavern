#!/usr/bin/env node
// Re-materialize the previously verified v12 source archive into a NEW release.
// Developer-machine tool only. Phone bootstrap never invokes tar or a shell.
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  lstatSync,
  unlinkSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const archive = path.join(repo, 'output/harmonyos-toolchain/dsh-tavern-runtime-v12.tar.gz');
const destination = '/private/tmp/dsh-harmony-runtime-v14';
const expected = 'd293db0b1d73edb332e1b3f3f5befdf10b5e2e1ffc2195b1c28b5b181dc3b196';
if (existsSync(destination)) {
  console.log('Existing v14 source retained; packer must verify its manifest.');
  process.exit(0);
}
const hash = createHash('sha256');
for await (const chunk of createReadStream(archive)) hash.update(chunk);
if (hash.digest('hex') !== expected) throw Error('BASELINE_ARCHIVE_HASH_MISMATCH');
const staging = destination + '.preparing';
if (existsSync(staging)) throw Error('SOURCE_STAGING_EXISTS');
mkdirSync(staging);
execFileSync('tar', ['-xzf', archive, '-C', staging], { timeout: 120000 });
const original = JSON.parse(readFileSync(path.join(staging, 'runtime-manifest.json'), 'utf8'));
if (original.treeSha256 !== 'cddfdb9c8c7e8339e9df062a33c20b7483c89fc2fde26689e3231e6f4604de19')
  throw Error('SOURCE_TREE_BASELINE_MISMATCH');
const removed = [];
let files = 0,
  bytes = 0;
const tree = createHash('sha256');
function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name),
      rel = path.relative(staging, full).split(path.sep).join('/'),
      info = lstatSync(full);
    if (info.isSymbolicLink()) throw Error('SOURCE_LINK_FORBIDDEN');
    if (info.isDirectory()) {
      walk(full);
      continue;
    }
    if (!info.isFile()) throw Error('SOURCE_SPECIAL_FORBIDDEN');
    if (['.yarnrc', '.yarnrc.yml', '.npmrc'].includes(name)) {
      unlinkSync(full);
      removed.push(rel);
      continue;
    }
    if (rel === 'runtime-manifest.json') continue;
    const content = readFileSync(full);
    tree.update(rel + '\0');
    tree.update(content);
    files++;
    bytes += content.length;
  }
}
walk(staging);
writeFileSync(
  path.join(staging, 'runtime-manifest.json'),
  JSON.stringify(
    {
      ...original,
      files,
      bytes,
      treeSha256: tree.digest('hex'),
      sourceArchiveSha256: expected,
      removedOperationalConfigs: removed,
    },
    null,
    2,
  ) + '\n',
);
renameSync(staging, destination);
console.log('Rebuilt verified v14 source; omitted operational config count=' + removed.length);
