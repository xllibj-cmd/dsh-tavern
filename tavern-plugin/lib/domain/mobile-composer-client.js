import { createHash } from 'node:crypto'

export function createMobileComposerBridge(env = globalThis) {
 let active='',generation=0,serial=0
 const emit=(type,detail)=>env.dispatchEvent(new env.CustomEvent(type,{detail}))
 return {
  activate(id){if(active!==id){active=id;generation++}return()=>{if(active===id){active='';generation++}}},
  begin(sessionId,text,hasAttachments=false){
   const token=++serial,epoch=generation,input=env.document?.querySelector('[data-composer-card] :is(textarea,[contenteditable="true"])')
   const originFocus=env.document?.activeElement,composer=input?.closest?.('[data-composer-card]')
   let requestId='',accepted=false,observed=false,done=false
   const usable=Boolean(sessionId&&(String(text).trim()||hasAttachments)&&active===sessionId)
   if(usable)emit('dsh-tavern-composer-begin',{sessionId,token})
   function finish(){
    if(done||!usable||!requestId||!accepted||!observed)return
    done=true
    emit('dsh-tavern-composer-accepted',{sessionId,requestId,token})
    if(active!==sessionId||generation!==epoch)return
    // Never blur a replacement composer or a newly typed draft.
    const current=env.document?.querySelector('[data-composer-card] :is(textarea,[contenteditable="true"])')
    const value=current?.value??current?.innerText??current?.textContent??''
    const focused=env.document?.activeElement
    const ownsFocus=focused===input||(focused===originFocus&&originFocus?.matches?.('button')&&composer?.contains(originFocus))
    const rootEl=env.document?.documentElement
    const desktopKeyboard=rootEl?.getAttribute?.('data-dsh-host-device')==='2in1'||(rootEl?.getAttribute?.('data-dsh-host-keyboard')==='hidden'&&env.matchMedia?.('(pointer: fine)')?.matches===true)
    if(!desktopKeyboard&&current===input&&ownsFocus&&input?.isConnected&&(value===''||value===text)){
     try { input.blur(); env.location.assign('/__harmony_host__/keyboard-hide') } catch { /* Presentation never changes admission outcome. */ }
    }
   }
   return{bind(id){requestId=id;finish()},accept(){accepted=true;finish()},observed(result){observed=result?.reason==='observed';finish()}}
  }
 }
}
export function patchMobileComposerClient(source){
 const marker='/* dsh-tavern/mobile-composer-v2 */'
 if(source.includes(marker))return source
 if(source.includes('/* dsh-tavern/mobile-composer-v1 */'))throw Error('MOBILE_COMPOSER_HOST_DRIFT')
 const once=(a,b)=>{if(source.split(a).length!==2)throw Error('MOBILE_COMPOSER_HOST_DRIFT');source=source.replace(a,b)}
 // Programmatic candidate writes must not ask Lexical to focus/select the DOM.
 // Keep its internal caret and history merge; a real tap still places the caret.
 once('setDraft: (text) => {\n\t\t\t\t\tthis.setDraft(text);','setDraft: (text, options) => {\n\t\t\t\t\tthis.setDraft(text, options);')
 once('setDraft(text) {','setDraft(text, options) {')
 const draftStart=source.indexOf('setDraft(text, options) {'),draftEnd=source.indexOf('\n\t\t\t/** Append ordered',draftStart)
 if(draftStart<0||draftEnd<0)throw Error('MOBILE_COMPOSER_HOST_DRIFT')
 const draft=source.slice(draftStart,draftEnd),tag='tag: xo'
 if(draft.split(tag).length!==2)throw Error('MOBILE_COMPOSER_HOST_DRIFT')
 once(draft,draft.replace(tag,'tag: options?.focus === false ? [xo, "skip-dom-selection", "skip-selection-focus", "skip-scroll-into-view"] : xo'))
 // Do not reopen the phone IME on mount/session switch/admission unlock either.
 once('editor.getRootElement()?.focus({ preventScroll: true });\n\t\t\t\teditor.focus(() => {\n\t\t\t\t\trevealSelection();\n\t\t\t\t});','// Phone composer focus is owned by explicit user interaction.')
 once('async sendSession(session, text, attachmentIds, mode, signal) {',`${marker}\n\t\t\tasync sendSession(session, text, attachmentIds, mode, signal) {`)
 once('const inputHub = new InputHub(ctx, t);',`ctx.effect(() => {
                const syncPhoneComposer = () => globalThis.__DSH_TAVERN_COMPOSER__.activate(sessions.list.getSnapshot().current || '');
                syncPhoneComposer();
                return sessions.list.subscribe(syncPhoneComposer);
            }, 'harmony: active composer');
            const inputHub = new InputHub(ctx, t);`)
 once('const submission = session.beginSubmission({',`const phoneBridge = globalThis.__DSH_TAVERN_COMPOSER__ || (globalThis.__DSH_TAVERN_COMPOSER__ = (${createMobileComposerBridge.toString()})(globalThis));\n                const phoneSubmission = phoneBridge.begin(session.sessionId, text, attachments.length > 0);\n                const submission = session.beginSubmission({`)
 once('finishRetirement?.(settlement);','finishRetirement?.(settlement);\n                        phoneSubmission.observed(settlement);')
 once('let content;\n\t\t\t\ttry {','phoneSubmission.bind(submission.requestId);\n                let content;\n\t\t\t\ttry {')
 once('if (!(await session.prompt(content, mode, signal, submission.requestId)).ok) return { kind: "error" };','if (!(await session.prompt(content, mode, signal, submission.requestId)).ok) return { kind: "error" };\n                phoneSubmission.accept();')
 return `globalThis.__DSH_TAVERN_COMPOSER__ = globalThis.__DSH_TAVERN_COMPOSER__ || (${createMobileComposerBridge.toString()})(globalThis);\n`+source
}
export function installMobileComposerClientModules(registry){
 const id='@deepseek-ai/dsh-client-ui-conversation',owned=new Map()
 const publish=()=>{registry.composed=registry.compose();registry.notifyGraphChanged()}
 function patch(){const record=registry.table.get(id);if(!record)return;const before=record.bundle;if(!Buffer.isBuffer(before))throw Error('MOBILE_COMPOSER_REGISTRY_DRIFT');const next=patchMobileComposerClient(before.toString('utf8'));if(next===before.toString('utf8'))return;const bundle=Buffer.from(next),entry=record.entry,sourceMap=record.sourceMap;record.bundle=bundle;record.entry={...entry,rev:createHash('sha256').update(bundle).digest('hex').slice(0,12)};delete record.sourceMap;owned.set(record,{before,entry,sourceMap,bundle});publish()}
 patch();const stop=registry.onGraphChanged(patch)
 return()=>{stop();let changed=false;for(const[record,value]of owned)if(registry.table.get(id)===record&&record.bundle===value.bundle){record.bundle=value.before;record.entry=value.entry;if(value.sourceMap===undefined)delete record.sourceMap;else record.sourceMap=value.sourceMap;changed=true}if(changed)publish()}
}
