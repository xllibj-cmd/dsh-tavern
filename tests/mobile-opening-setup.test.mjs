import test from 'node:test'
import assert from 'node:assert/strict'
import { readMobileOpeningSetup, resolveMobileOpening, applyMobileOpening, applyOpeningVariables, projectReviewedMobileOpeningState } from '../tavern-plugin/lib/domain/mobile-opening-setup.js'
import { createMobileCapabilities } from '../tavern-plugin/lib/domain/mobile-capabilities.js'

const card = { name:'守灯人', first_mes:'灯开了。', extensions:{ dsh_tavern:{ openingSetup:{
  version:2, fields:[
    {key:'alias',type:'name',label:'称呼'},
    {key:'route',type:'choice',label:'路线',variable:'route',options:[
      {value:'water',label:'水路',variables:{route:'water-final'}, worldbook:{'河':false,'河口':true}},
      '陆路']},
    {key:'bell',type:'toggle',label:'摇铃',when:{route:'water'},variable:'bell'}],
  message:'{{user}}沿{route.label}到达。'
} } } }

test('只读状态显示已确认的变量，不显示未写入变量的输入或未核对的运行状态', () => {
  const capabilities = createMobileCapabilities('harmonyos-basic')
  const form = readMobileOpeningSetup(card)
  const review = {version:1,digest:form.digest,userName:'你',values:{alias:'只用作称呼',route:'water',bell:true}}
  const chat = {mode:'story',cardDefinitionSnapshot:card,mobileOpeningReview:review,mvu:{enabled:false},
    variables:{stat_data:{route:'water-final',bell:true}}}
  assert.deepEqual(projectReviewedMobileOpeningState(chat, capabilities),{rows:[
    {path:['route'],value:'"water-final"',truncated:false},{path:['bell'],value:'true',truncated:false},
  ],truncated:false})
  assert.equal(projectReviewedMobileOpeningState({...chat,mobileOpeningReview:undefined}, capabilities),null)
  assert.throws(()=>projectReviewedMobileOpeningState({...chat,mvu:{enabled:true}},capabilities),/静态开局状态/)
  assert.throws(()=>projectReviewedMobileOpeningState({...chat,variables:{stat_data:{...chat.variables.stat_data,other:'不得显示'}}},capabilities),/不匹配/)
  const hidden={...review,values:{...review.values,route:'陆路'}}
  const changed=applyOpeningVariables({},resolveMobileOpening(form,{digest:hidden.digest,values:hidden.values},{userName:'你',charName:card.name}).variables)
  assert.throws(()=>projectReviewedMobileOpeningState({...chat,variables:changed,mobileOpeningReview:hidden},capabilities),/不匹配/)
})

test('开局状态投影限制行数与单值长度，不返回被截掉的字符', () => {
  const template = structuredClone(card)
  template.extensions.dsh_tavern.openingSetup.fields[1].options[0].variables = Object.fromEntries(
    Array.from({length:42},(_,i)=>['tags.tag'+i,i===0?'河'.repeat(500)+'未显示':i]))
  const form = readMobileOpeningSetup(template)
  const values = {alias:'阿禾',route:'water'}
  const resolved = resolveMobileOpening(form,{digest:form.digest,values},{userName:'你',charName:template.name})
  const result = projectReviewedMobileOpeningState({mode:'story',cardDefinitionSnapshot:template,
    mobileOpeningReview:{version:1,digest:form.digest,userName:'你',values},mvu:{enabled:false},
    variables:applyOpeningVariables({},resolved.variables)},createMobileCapabilities('harmonyos-basic'))
  assert.equal(result.rows.length,40)
  assert.equal(result.truncated,true)
  const clipped = result.rows.find(row=>row.path.join('.')==='tags.tag0')
  assert.equal(clipped.truncated,true)
  assert.doesNotMatch(clipped.value,/未显示/)
})

test('v3.4 声明式开局按选项覆盖变量，按最长标题前缀切换本局世界书', () => {
  const source = { entries: { 0:{uid:0,comment:'河上',content:'甲'}, 1:{uid:1,comment:'河口',content:'乙',disable:true} } }
  const form = readMobileOpeningSetup(card)
  const resolved = resolveMobileOpening(form, { digest:form.digest, values:{ alias:'阿禾',route:'water',bell:true } }, { charName:card.name })
  assert.equal(resolved.message,'阿禾沿水路到达。')
  assert.deepEqual(resolved.variables,{route:'water-final',bell:true})
  const state = applyMobileOpening({ variables:{stat_data:{route:['old','说明']}}, worldbookSnapshot:{document:source} }, resolved)
  assert.deepEqual(state.variables.stat_data,{route:['water-final','说明'],bell:true})
  assert.equal(state.worldbookSnapshot.document.entries[0].disable,true)
  assert.equal(state.worldbookSnapshot.document.entries[1].disable,false)
  assert.equal(source.entries[0].disable,undefined)
  const other = resolveMobileOpening(form, {digest:form.digest,values:{route:'陆路',bell:true}})
  assert.equal(Object.hasOwn(other.variables,'bell'),false)
  assert.throws(() => resolveMobileOpening(form, {digest:'a'.repeat(64),values:{}}), /变化/)
})

test('准入仅开放声明式字段；拒绝作者 HTML、越界点路径及原型字段', () => {
  const mobile = createMobileCapabilities('harmonyos-basic')
  mobile.assertContent(card)
  for (const modify of [
    spec => { spec.template = '<form></form>' },
    spec => { spec.fields[1].variable = '__proto__.danger' },
    spec => { spec.fields[1].variables = { route: JSON.parse('{"constructor":{"prototype":{}}}') } },
    spec => { spec.fields[1].options[0].scriptStart = {chunk:0} }
  ]) {
    const next = structuredClone(card)
    modify(next.extensions.dsh_tavern.openingSetup)
    assert.throws(() => mobile.assertContent(next), {code:'TAVERN_MOBILE_CAPABILITY_DENIED'})
  }
  assert.equal(Object.hasOwn(Object.prototype,'danger'),false)
})

test('opening rejects flat paths whose materialized state exceeds the portable depth', () => {
  const candidate = structuredClone(card)
  candidate.extensions.dsh_tavern.openingSetup.fields[0].variable = Array(26).fill('a').join('.')
  const form = readMobileOpeningSetup(candidate)
  assert.throws(() => resolveMobileOpening(form,{digest:form.digest,values:{alias:'阿禾'}}),/字段结构过大/)
})
