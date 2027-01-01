import { createReadStream } from 'node:fs';
import { access, readFile, mkdir, cp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const lock = JSON.parse(await readFile(path.join(project, 'runtime.lock.json'), 'utf8'));
const source = process.env.DSH_PROBE_RUNTIME_DIR || path.resolve(project, '../../output/harmonyos-toolchain/runtime');
try {
  for (const asset of [lock.library, lock.headers]) {
    const file = path.join(source, asset.filename);
    try {
      await access(file);
    } catch {
      throw new Error(`RUNTIME_ASSET_MISSING: ${asset.filename}`);
    }
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    if (digest.digest('hex') !== asset.sha256) throw new Error(`RUNTIME_HASH_MISMATCH: ${asset.filename}`);
  }
  const library = await readFile(path.join(source, lock.library.filename));
  if (
    !library.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) ||
    library[4] !== 2 ||
    library[5] !== 1 ||
    library.readUInt16LE(18) !== 183
  )
    throw new Error('RUNTIME_ABI_MISMATCH: expected little-endian 64-bit AArch64 ELF');
  const extraction = path.join(source, 'verified-headers');
  await mkdir(extraction, { recursive: true });
  const unpack = spawnSync('tar', ['-xzf', path.join(source, lock.headers.filename), '-C', extraction], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (unpack.status !== 0)
    throw new Error('HEADERS_EXTRACTION_FAILED: ' + (unpack.stderr || unpack.error?.message || 'tar failed'));
  const headers = path.join(extraction, `node-v${lock.nodeVersion}`, 'include/node');
  const version = await readFile(path.join(headers, 'node_version.h'), 'utf8');
  for (const [part, value] of [
    ['MAJOR', 24],
    ['MINOR', 2],
    ['PATCH', 0],
  ])
    if (!new RegExp(`#define NODE_${part}_VERSION\\s+${value}\\b`).test(version))
      throw new Error('HEADERS_VERSION_MISMATCH');
  const destination = path.join(project, 'entry/libs/arm64-v8a');
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  await cp(path.join(source, lock.library.filename), path.join(destination, lock.library.filename));
  // Extract the verified archive directly: copying a cloud-synced extraction tree
  // can pull in thousands of unrelated conflict copies and needlessly stall builds.
  const destinationHeaders = path.join(project, 'entry/src/main/cpp/node-headers');
  await mkdir(destinationHeaders, { recursive: true });
  const installHeaders = spawnSync(
    'tar',
    ['-xzf', path.join(source, lock.headers.filename), '--strip-components=3', '-C', destinationHeaders],
    { encoding: 'utf8', timeout: 60000 },
  );
  if (installHeaders.status !== 0)
    throw new Error(
      'HEADERS_INSTALL_FAILED: ' + (installHeaders.stderr || installHeaders.error?.message || 'tar failed'),
    );
  console.log('Pinned OHOS ARM64 runtime and official matching headers prepared; device execution NOT verified.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
