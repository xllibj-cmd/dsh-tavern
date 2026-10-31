import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Real apply + real HTTP RPC. Only host services/dependency resolution are adapted.
// Every child gets a private synthetic DSH_HOME; no installed user profile is read.
async function profile(body, config = { mobileCapabilities: 'harmonyos-basic' }, hostOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tavern-mobile-rpc-'))
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { registerHooks, createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
      import { join } from 'node:path';
      const requireHost = createRequire(process.env.DSH_BOOT_MODULE);
      registerHooks({resolve(specifier, context, next) {
        try { return next(specifier, context); } catch (error) {
          if (!specifier.startsWith('@deepseek-ai/') || !['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error.code)) throw error;
          return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true};
        }
      }});
      console.error('[prompt-rpc] import host');
      const { createPluginHost } = await import('./tests/fixtures/plugin-host.mjs');
      const data = join(process.env.DSH_HOME,'profile-data/tavern/data');
      const payload = (name, raw) => ({kind:'text',name:name+'.json',text:JSON.stringify(raw)});
      console.error('[prompt-rpc] create host');
      const host = await createPluginHost({config:${JSON.stringify(config)},...${JSON.stringify(hostOptions)}});
      console.error('[prompt-rpc] host ready');
      try { ${body} } finally { await host.dispose(); }
    `], { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', timeout: 60000 })
    if(result.error) console.error(result.stdout + result.stderr);
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('phone prompt RPC persists identity and retains desktop write denial',()=>profile(`
 const {view}=await host.rpc('getMobileSystemPrompts',{});assert.equal(view.prompts.length,12);
 const request={requestId:'rpc-prompts-1',expectedVersion:view.version,kind:'save',payload:{name:'story',text:'手机规则'}};
 const saved=await host.rpc('submitMobileSystemPrompts',{request});assert.equal(saved.operation.status,'completed');
 assert.equal((await host.rpc('queryMobileSystemPrompts',{requestId:request.requestId})).operation.status,'completed');
 assert.equal((await host.rpc('submitMobileSystemPrompts',{request})).view.version,saved.view.version);
 const failedRequest={requestId:'rpc-prompts-rejected',expectedVersion:saved.view.version,kind:'save',payload:{name:'story',text:'x'.repeat(100001)}};
 assert.equal((await host.rpc('submitMobileSystemPrompts',{request:failedRequest})).operation.status,'failed');
 assert.equal((await host.rpc('queryMobileSystemPrompts',{requestId:failedRequest.requestId})).operation.status,'failed');
 const exported=await host.rpc('prepareMobileSystemPromptsExport',{});assert.equal(exported.transfer.filename,'dsh-tavern-system-prompts.json');
 await assert.rejects(host.rpc('updateSystemPrompt',{name:'story',text:'blocked'}));
 await assert.rejects(host.rpc('getMobileSystemPrompts',{path:'private'}));
`))
