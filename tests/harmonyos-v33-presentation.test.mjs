import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import vm from 'node:vm'
const index=readFileSync('harmonyos/host/entry/src/main/ets/pages/Index.ets','utf8')
function interceptor(){
 const method=index.slice(index.indexOf('  private interceptHostNavigation('),index.indexOf('  private async saveGameBackup('))
 const js=stripTypeScriptTypes('class Fixture {\n'+method+'\n}')
 const Fixture=vm.runInNewContext(js+';Fixture');const f=new Fixture();f.entryOrigin='http://127.0.0.1:19231';f.hidden=0;f.exports=[];f.hideAcceptedKeyboard=()=>f.hidden++;f.saveSystemPrompts=t=>f.exports.push(t);f.append=()=>{};return f
}
test('only exact same-origin keyboard path hides keyboard; export accepts only UUID fixed route',()=>{
 const f=interceptor(),origin=f.entryOrigin,ticket='12345678-1234-4234-8234-123456789abc'
 assert.equal(f.interceptHostNavigation(origin+'/__harmony_host__/keyboard-hide'),true);assert.equal(f.hidden,1)
 for(const url of [origin+'/__harmony_host__/keyboard-hide?x=1',origin+'/__harmony_host__/keyboard-hide#x','http://evil/__harmony_host__/keyboard-hide',origin+'/__harmony_host__/keyboard-hide/'])f.interceptHostNavigation(url)
 assert.equal(f.hidden,1)
 assert.equal(f.interceptHostNavigation(origin+'/__harmony_host__/system-prompts-save/'+ticket),true)
 assert.deepEqual([...f.exports],[ticket])
 for(const value of [ticket+'?x=1',ticket+'/x','../secret','bad'])f.interceptHostNavigation(origin+'/__harmony_host__/system-prompts-save/'+value)
 assert.equal(f.exports.length,1)
})

test('embedded frames cannot invoke native keyboard or save UI',()=>{
 const f=interceptor(),origin=f.entryOrigin
 f.interceptHostNavigation(origin+'/__harmony_host__/keyboard-hide',false)
 f.interceptHostNavigation(origin+'/__harmony_host__/system-prompts-save/12345678-1234-4234-8234-123456789abc',false)
 assert.equal(f.hidden,0);assert.equal(f.exports.length,0)
})
test('fixed presentation script publishes numeric safe insets without image access or caller script',()=>{
 const method=index.slice(index.indexOf('  private publishSafeInsets('),index.indexOf('  private hideAcceptedKeyboard('))
 const js=stripTypeScriptTypes('class Fixture {\n'+method+'\n}')
 const Fixture=vm.runInNewContext(js+';Fixture');const f=new Fixture();f.themeActive=true;f.entryOrigin='http://127.0.0.1:19231';f.entryUrl='present'
 f.safeTop=28;f.safeBottom=18;f.safeLeft=NaN;f.safeRight=-1
 let script='';f.controller={runJavaScript:async value=>{script=value}};f.publishSafeInsets()
 const values={},attrs={};vm.runInNewContext(script,{document:{documentElement:{style:{setProperty:(key,value)=>values[key]=value},setAttribute:(key,value)=>attrs[key]=value}}})
 assert.deepEqual(values,{'--dsh-host-safe-top':'28px','--dsh-host-safe-bottom':'18px','--dsh-host-safe-left':'0px','--dsh-host-safe-right':'0px','--dsh-host-gesture-bottom':'18px'})
 assert.equal(attrs['data-dsh-host-edge-to-edge'],'true');assert.doesNotMatch(script,/fetch|XMLHttpRequest|file:\/\//)
 f.themeActive=false;script='';f.publishSafeInsets();assert.equal(script,'')
})

test('full-window native root has no pure-color inset padding, diagnostics retain it, bars are transparent',()=>{
 const root=index.slice(index.lastIndexOf("    }.width('100%').height('100%')"))
 assert.doesNotMatch(root,/\.padding/)
 assert.match(index,/statusBarColor: '#00000000', navigationBarColor: '#00000000'/)
 assert.match(index,/height\('100%'\).width\('100%'\).padding\(\{ top: this.safeTop/)
 const ability=readFileSync('harmonyos/host/entry/src/main/ets/entryability/EntryAbility.ets','utf8')
 assert.match(ability,/statusBarColor: '#00000000', navigationBarColor: '#00000000'/)
})
