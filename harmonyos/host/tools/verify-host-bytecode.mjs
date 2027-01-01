#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readExact(fd, buffer, offset, length, position) {
  let done = 0;
  while (done < length) {
    const count = readSync(fd, buffer, offset + done, length - done, position + done);
    if (count <= 0) throw new Error('Invalid ZIP archive');
    done += count;
  }
}

function readZipEntry(hap, targetName, maxBytes) {
  const fd = openSync(hap, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 22) throw new Error('Invalid ZIP archive');
    const tailSize = Math.min(fileSize, 65557);
    const tailOffset = fileSize - tailSize;
    const tail = Buffer.alloc(tailSize);
    readExact(fd, tail, 0, tailSize, tailOffset);
    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailSize) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error('Invalid ZIP archive');
    let entryCount = tail.readUInt16LE(eocdPos + 10);
    let cdSize = tail.readUInt32LE(eocdPos + 12);
    let cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorOffset = tailOffset + eocdPos - 20;
      const locator = Buffer.alloc(20);
      readExact(fd, locator, 0, 20, locatorOffset);
      if (locator.readUInt32LE(0) !== 0x07064b50) throw new Error('Invalid ZIP64 locator');
      const zip64Offset = Number(locator.readBigUInt64LE(8));
      const zip64 = Buffer.alloc(56);
      readExact(fd, zip64, 0, 56, zip64Offset);
      if (zip64.readUInt32LE(0) !== 0x06064b50) throw new Error('Invalid ZIP64 EOCD');
      entryCount = Number(zip64.readBigUInt64LE(32));
      cdSize = Number(zip64.readBigUInt64LE(40));
      cdOffset = Number(zip64.readBigUInt64LE(48));
    }
    const cd = Buffer.alloc(cdSize);
    readExact(fd, cd, 0, cdSize, cdOffset);
    let pos = 0;
    const matches = [];
    for (let i = 0; i < entryCount; i++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('Invalid central directory');
      const method = cd.readUInt16LE(pos + 10);
      const expectedCrc = cd.readUInt32LE(pos + 16);
      let compressedSize = cd.readUInt32LE(pos + 20);
      let uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      let localOffset = cd.readUInt32LE(pos + 42);
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      pos += 46 + nameLen + extraLen + commentLen;
      if (name !== targetName) continue;
      if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        let ep = 0;
        while (ep + 4 <= extra.length) {
          const id = extra.readUInt16LE(ep);
          const sz = extra.readUInt16LE(ep + 2);
          ep += 4;
          if (id === 0x0001) {
            let cur = ep;
            if (uncompressedSize === 0xffffffff) {
              uncompressedSize = Number(extra.readBigUInt64LE(cur));
              cur += 8;
            }
            if (compressedSize === 0xffffffff) {
              compressedSize = Number(extra.readBigUInt64LE(cur));
              cur += 8;
            }
            if (localOffset === 0xffffffff) {
              localOffset = Number(extra.readBigUInt64LE(cur));
            }
            break;
          }
          ep += sz;
        }
      }
      matches.push({ method, expectedCrc, compressedSize, uncompressedSize, localOffset });
    }
    if (matches.length !== 1 || matches[0].uncompressedSize <= 0 || matches[0].uncompressedSize > maxBytes) {
      throw new Error('Invalid bytecode entry');
    }
    const item = matches[0];
    const local = Buffer.alloc(30);
    readExact(fd, local, 0, 30, item.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid local header');
    const dataOffset = item.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const compressed = Buffer.alloc(item.compressedSize);
    readExact(fd, compressed, 0, item.compressedSize, dataOffset);
    const raw = item.method === 0 ? compressed : item.method === 8 ? inflateRawSync(compressed) : null;
    if (!raw || raw.length !== item.uncompressedSize || crc32(raw) >>> 0 !== item.expectedCrc >>> 0) {
      throw new Error('Invalid bytecode entry');
    }
    return raw;
  } finally {
    closeSync(fd);
  }
}

export function assertHostPageBytecode(disassembly) {
  for (const name of ['aboutToAppear', 'initialRender', 'startHost']) {
    const line = disassembly
      .split('\n')
      .find(
        (line) =>
          line.startsWith('.function ') &&
          line.includes('&entry.src.main.ets.pages.Index&.') &&
          line.includes('#' + name + '('),
      );
    if (!line)
      throw Object.assign(new Error('HOST_PAGE_BYTECODE_MISSING_' + name), { code: 'HOST_PAGE_BYTECODE_MISSING' });
  }
  return { status: 'passed', requiredFunctions: ['aboutToAppear', 'initialRender', 'startHost'] };
}

export function verifyHostBytecode(hap, disassembler) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'dsh-host-abc-'));
  try {
    const bytes = readZipEntry(hap, 'ets/modules.abc', 10 * 1024 * 1024);
    const binary = path.join(temporary, 'modules.abc'),
      output = path.join(temporary, 'modules.pa');
    writeFileSync(binary, bytes);
    execFileSync(disassembler, [binary, output], { timeout: 30000 });
    return assertHostPageBytecode(readFileSync(output, 'utf8'));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: verify-host-bytecode.mjs HAP ARK_DISASM');
    console.log(JSON.stringify(verifyHostBytecode(process.argv[2], process.argv[3])));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
