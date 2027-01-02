// 无 WASM 运行环境（鸿蒙宿主以 --jitless 启动，WebAssembly 不存在）下的 xxhash-wasm 替身。
// 导出名与 st-prompt-template 引擎 K() 解构的 xxhash-wasm 导出一一对应；
// 算法为 XXH32 / XXH64 参考实现，结果与引擎内置的 wasm 模块逐位一致。
const MASK64 = 0xffffffffffffffffn;
const P32_1 = 2654435761;
const P32_2 = 2246822519;
const P32_3 = 3266489917;
const P32_4 = 668265263;
const P32_5 = 374761393;
const P64_1 = 11400714785074694791n;
const P64_2 = 14029467366897019727n;
const P64_3 = 1609587929392839161n;
const P64_4 = 9650029242287828579n;
const P64_5 = 2870177450012600261n;

const rotl32 = (x, r) => ((x << r) | (x >>> (32 - r))) >>> 0;
const rotl64 = (x, r) => ((x << r) | (x >> (64n - r))) & MASK64;
const readU32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const readU64 = (b, i) => BigInt(readU32(b, i)) | (BigInt(readU32(b, i + 4)) << 32n);

function xxh32Bytes(bytes, seed = 0) {
  const len = bytes.length;
  let h32,
    i = 0;
  if (len >= 16) {
    let v1 = (seed + P32_1 + P32_2) >>> 0;
    let v2 = (seed + P32_2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - P32_1) >>> 0;
    const limit = len - 16;
    while (i <= limit) {
      v1 = Math.imul(rotl32((v1 + Math.imul(readU32(bytes, i), P32_2)) >>> 0, 13), P32_1) >>> 0;
      i += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(readU32(bytes, i), P32_2)) >>> 0, 13), P32_1) >>> 0;
      i += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(readU32(bytes, i), P32_2)) >>> 0, 13), P32_1) >>> 0;
      i += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(readU32(bytes, i), P32_2)) >>> 0, 13), P32_1) >>> 0;
      i += 4;
    }
    h32 = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else {
    h32 = (seed + P32_5) >>> 0;
  }
  h32 = (h32 + len) >>> 0;
  while (i + 4 <= len) {
    h32 = Math.imul(rotl32((h32 + Math.imul(readU32(bytes, i), P32_3)) >>> 0, 17), P32_4) >>> 0;
    i += 4;
  }
  while (i < len) {
    h32 = Math.imul(rotl32((h32 + Math.imul(bytes[i], P32_5)) >>> 0, 11), P32_1) >>> 0;
    i += 1;
  }
  h32 = Math.imul(h32 ^ (h32 >>> 15), P32_2) >>> 0;
  h32 = Math.imul(h32 ^ (h32 >>> 13), P32_3) >>> 0;
  return (h32 ^ (h32 >>> 16)) >>> 0;
}

function round64(acc, input) {
  acc = (acc + ((input * P64_2) & MASK64)) & MASK64;
  acc = rotl64(acc, 31n);
  return (acc * P64_1) & MASK64;
}

function mergeRound64(acc, val) {
  val = round64(0n, val);
  acc = (acc ^ val) & MASK64;
  return (((acc * P64_1) & MASK64) + P64_4) & MASK64;
}

function xxh64Bytes(bytes, seed = 0n) {
  const len = bytes.length;
  const s = BigInt(seed) & MASK64;
  let h64,
    i = 0;
  if (len >= 32) {
    let v1 = (s + P64_1 + P64_2) & MASK64;
    let v2 = (s + P64_2) & MASK64;
    let v3 = s;
    let v4 = (s - P64_1) & MASK64;
    const limit = len - 32;
    while (i <= limit) {
      v1 = round64(v1, readU64(bytes, i));
      i += 8;
      v2 = round64(v2, readU64(bytes, i));
      i += 8;
      v3 = round64(v3, readU64(bytes, i));
      i += 8;
      v4 = round64(v4, readU64(bytes, i));
      i += 8;
    }
    h64 = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    h64 = mergeRound64(h64, v1);
    h64 = mergeRound64(h64, v2);
    h64 = mergeRound64(h64, v3);
    h64 = mergeRound64(h64, v4);
  } else {
    h64 = (s + P64_5) & MASK64;
  }
  h64 = (h64 + BigInt(len)) & MASK64;
  while (i + 8 <= len) {
    const k1 = round64(0n, readU64(bytes, i));
    h64 = (rotl64(h64 ^ k1, 27n) * P64_1 + P64_4) & MASK64;
    i += 8;
  }
  while (i + 4 <= len) {
    h64 = (rotl64(h64 ^ ((BigInt(readU32(bytes, i)) * P64_1) & MASK64), 23n) * P64_2 + P64_3) & MASK64;
    i += 4;
  }
  while (i < len) {
    h64 = (rotl64(h64 ^ ((BigInt(bytes[i]) * P64_5) & MASK64), 11n) * P64_1) & MASK64;
    i += 1;
  }
  h64 = ((h64 ^ (h64 >> 33n)) * P64_2) & MASK64;
  h64 = ((h64 ^ (h64 >> 29n)) * P64_3) & MASK64;
  return (h64 ^ (h64 >> 32n)) & MASK64;
}

function createJitlessXxhashWebAssembly() {
  return {
    async instantiate() {
      let buffer = new ArrayBuffer(65536);
      const mem = {
        get buffer() {
          return buffer;
        },
        grow(pages) {
          const prev = buffer.byteLength / 65536;
          const next = new ArrayBuffer(buffer.byteLength + Math.max(0, pages | 0) * 65536);
          new Uint8Array(next).set(new Uint8Array(buffer));
          buffer = next;
          return prev;
        },
      };
      const streams32 = new Map();
      const streams64 = new Map();
      let nextSlot = 1;
      const readSlot = (ptr) => new DataView(buffer).getUint32(ptr, true);
      const writeSlot = (ptr, id) => new DataView(buffer).setUint32(ptr, id, true);
      // 与 wasm ABI 一致：i32 带符号，i64 返回带符号的 BigInt。
      const asInt64 = (value) => BigInt.asIntN(64, value);
      return {
        instance: {
          exports: {
            mem,
            xxh32(ptr, len, seed) {
              return xxh32Bytes(new Uint8Array(buffer, ptr, len), seed >>> 0) | 0;
            },
            xxh64(ptr, len, seed) {
              return asInt64(xxh64Bytes(new Uint8Array(buffer, ptr, len), seed));
            },
            init32(ptr, seed) {
              const id = nextSlot++;
              streams32.set(id, { seed: seed >>> 0, chunks: [] });
              writeSlot(ptr, id);
            },
            update32(statePtr, dataPtr, len) {
              const entry = streams32.get(readSlot(statePtr));
              if (entry) entry.chunks.push(new Uint8Array(buffer, dataPtr, len).slice());
            },
            digest32(statePtr) {
              const id = readSlot(statePtr);
              const entry = streams32.get(id);
              if (!entry) return 0;
              return xxh32Bytes(Buffer.concat(entry.chunks), entry.seed) | 0;
            },
            init64(ptr, seed) {
              const id = nextSlot++;
              streams64.set(id, { seed: BigInt(seed) & MASK64, chunks: [] });
              writeSlot(ptr, id);
            },
            update64(statePtr, dataPtr, len) {
              const entry = streams64.get(readSlot(statePtr));
              if (entry) entry.chunks.push(new Uint8Array(buffer, dataPtr, len).slice());
            },
            digest64(statePtr) {
              const id = readSlot(statePtr);
              const entry = streams64.get(id);
              if (!entry) return 0n;
              return asInt64(xxh64Bytes(Buffer.concat(entry.chunks), entry.seed));
            },
          },
        },
      };
    },
  };
}

export { xxh32Bytes, xxh64Bytes, createJitlessXxhashWebAssembly };
