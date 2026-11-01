import test from'node:test';import assert from'node:assert/strict';import vm from'node:vm';import{readFile}from'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifyHostArtifact } from '../harmonyos/host/tools/verify-host-artifact.mjs';
test('模块资源只忽略带编号的保留归档，不打开移动删除，不读项目签名配置',async()=>{
 const raw=await readFile(new URL('../harmonyos/host/entry/hvigorfile.ts',import.meta.url),'utf8');let hook,result;const profile={buildOption:{resOptions:{ignoreResourcePattern:['existing']}}};const context={getBuildProfileOpt:()=>profile,setBuildProfileOpt:v=>result=v};const code=raw.replace(/^import .*;$/gm,'').replace('export default','globalThis.config =');const sandbox={hapTasks:{},OhosPluginId:{OHOS_HAP_PLUGIN:'hap'},hvigor:{nodesEvaluated:fn=>hook=fn}};vm.runInNewContext(code,sandbox);sandbox.config.plugins[0].apply({getContext:id=>{assert.equal(id,'hap');return context}});hook();const patterns=result.buildOption.resOptions.ignoreResourcePattern;assert.equal(patterns.length,2);assert.equal(patterns[0],'existing');assert.equal(patterns[1],'**/runtime-payload *.tar.gz');assert.ok(!patterns.includes('**/runtime-payload.tar.gz'));assert.ok(!patterns.includes('**/runtime-payload.json'));assert.doesNotMatch(raw,/readFile|renameSync|unlinkSync|getProjectContext/)
})

test('载荷白名单绑定完整路径，拒绝额外归档及同名嵌套文件', async t => {
 const dir = await mkdtemp(path.join(tmpdir(), 'v33-payload-names-'));
 t.after(() => rm(dir, { recursive: true, force: true }));
 for (const name of ['runtime-payload 2.tar.gz', 'nested/runtime-payload.tar.gz', 'nested/runtime-payload.json']) {
  const hap = path.join(dir, 'names-only.hap');
  execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('resources/rawfile/runtime-payload/'+sys.argv[2],b'')", hap, name]);
  await assert.rejects(verifyHostArtifact(hap), { code: 'HOST_ARTIFACT_UNDECLARED_PAYLOAD' });
 }
});
