import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
const source=readFileSync(new URL('../tavern-plugin/src/client/features/play-controls.js',import.meta.url),'utf8')
const code=source.slice(source.indexOf('        function DialogueReceiptRecovery('),source.indexOf('\t\tfunction register(input)'))
function fixture(){
 const values=[],refs=[],effects=[],calls=[];let cursor=0,refCursor=0,draft='',pending={requestId:'r'},resolveQuery
 const query=new Promise(done=>resolveQuery=done)
 const box={restore:async()=>pending,recover:async()=>{calls.push('query');const result=await query;pending=null;return result},resubmitOriginal:()=>{calls.push('resubmit');return query}}
 const React={useState(initial){const i=cursor++;if(!(i in values))values[i]=initial;return[values[i],value=>{values[i]=value}]},
  useRef(initial){const i=refCursor++;return refs[i]??(refs[i]={current:initial})},useEffect:fn=>effects.push(fn),
  createElement:(type,props,...children)=>({type,props,children:children.flat().filter(Boolean)})}
 const Component=vm.runInNewContext(code+'\nDialogueReceiptRecovery',{React,TAVERN_HARMONY_BASIC:true,phoneOutbox:()=>box,
  useTavernConfirm:()=>async()=>true,rememberDialogueTarget:()=>{},liveTavernView:{invalidate:()=>calls.push('invalidate')},
  String,setInterval:()=>1,clearInterval:()=>{}})
 const props={sessionId:'s',useInput:select=>select({draft}),inputActions:{setDraft:value=>{draft=value;calls.push('draft')}}}
 function render(){cursor=refCursor=0;return Component(props)}
 return{calls,render,get draft(){return draft},setDraft:value=>{draft=value},
  async mount(){render();for(const run of effects.splice(0))run();await new Promise(done=>setImmediate(done));return render()},
  finish:result=>resolveQuery(result)}
}
const button=(tree,label)=>tree.children.find(child=>child.type==='button'&&child.children[0]===label)
test('mount only restores local pending state, then explicit query restores withdrawn input to empty draft without sending',async()=>{
 const f=fixture(),tree=await f.mount();assert.deepEqual(f.calls,[])
 const done=button(tree,'查询原操作').props.onClick()
 f.finish({command:{status:'completed'},operationResult:{clearedInput:'original'},view:{}})
 await done;assert.equal(f.draft,'original');assert.deepEqual(f.calls,['query','invalidate','draft'])
})
test('typing during receipt lookup is never overwritten; recovered input needs explicit replacement',async()=>{
 const f=fixture(),tree=await f.mount()
 const done=button(tree,'查询原操作').props.onClick()
 f.setDraft('new draft');f.render()
 f.finish({command:{status:'completed'},operationResult:{clearedInput:'original'},view:{}})
 await done;assert.equal(f.draft,'new draft')
 const restore=button(f.render(),'恢复撤回的输入（仅草稿）');assert.ok(restore)
 await restore.props.onClick();assert.equal(f.draft,'original')
 assert.ok(!f.calls.includes('resubmit'))
})
