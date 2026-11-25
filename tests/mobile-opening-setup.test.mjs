import test from 'node:test'
import assert from 'node:assert/strict'
import { readMobileOpeningSetup, resolveMobileOpening, applyMobileOpening } from '../tavern-plugin/lib/domain/mobile-opening-setup.js'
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
