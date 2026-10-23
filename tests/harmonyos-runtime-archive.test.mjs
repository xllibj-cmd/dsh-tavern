import { realpathSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
const require=createRequire(import.meta.url);
const {extractRuntimeArchive}=require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
function header(name,size,type='0') {
 const b=Buffer.alloc(512),nul=String.fromCharCode(0);
 b.write(name);b.write('0000644'+nul,100);b.write('0000000'+nul,108);b.write('0000000'+nul,116);
 b.write(size.toString(8).padStart(11,'0')+nul,124);b.write('00000000000'+nul,136);
 b.fill(32,148,156);b.write(type,156);b.write('ustar'+nul,257);b.write('00',263);
 const sum=b.reduce((a,v)=>a+v,0);b.write(sum.toString(8).padStart(6,'0')+nul+' ',148);return b;
}
async function run(t,blocks,expected={files:1,bytes:1,treeSha256:'0'.repeat(64)}) {
 const root=realpathSync(await mkdtemp(path.join(tmpdir(), 'harmony-tar-')));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'out'));await writeFile(path.join(root,'x.gz'),gzipSync(Buffer.concat(blocks)));
 return {root,promise:extractRuntimeArchive(path.join(root,'x.gz'),path.join(root,'out'),expected)};
}
test('tar rejects a single zero end block even when inventory is valid',async t=>{
 const f=await run(t,[header('a',1),Buffer.from('x'),Buffer.alloc(511),Buffer.alloc(512)]);
 await assert.rejects(f.promise,/TRUNCATED_TAR_ARCHIVE/);
});
test('tar rejects nonzero bytes following end blocks',async t=>{
 const f=await run(t,[Buffer.alloc(1024),Buffer.from('x')]);
 await assert.rejects(f.promise,/TAR_TRAILING_DATA/);
});
test('tar rejects a declared size beyond manifest bound before writing file content',async t=>{
 const f=await run(t,[header('huge',1000000),Buffer.alloc(1024)]);
 await assert.rejects(f.promise,/RUNTIME_PAYLOAD_LIMIT/);
});
test('tar rejects links and duplicate entries',async t=>{
 for(const blocks of [[header('link',0,'2'),Buffer.alloc(1024)],[header('a',0),header('a',0),Buffer.alloc(1024)]]) {
  const f=await run(t,blocks);await assert.rejects(f.promise,/UNSUPPORTED_TAR_ENTRY|DUPLICATE_TAR_ENTRY/);
 }
});
