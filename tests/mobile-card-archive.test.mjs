import test from 'node:test'
import assert from 'node:assert/strict'
import { writeZipEntries } from '../tavern-plugin/lib/domain/zip-entries.js'
import { readMobileCardArchive } from '../tavern-plugin/lib/domain/mobile-card-archive.js'

const manifest = {format:'dshcard',formatVersion:1,card:{version:'1.2',title:'Archive'},plugins:[],packs:[]}
const card = {spec:'chara_card_v3',spec_version:'3.0',data:{name:'守灯人',first_mes:'你好。',extensions:{},
 character_book:{entries:[{id:0,keys:['灯'],content:'灯火彻夜不灭。',enabled:true}]}}}
const zip = ({dsh=manifest,value=card,extra=[]}={}) => Buffer.from(writeZipEntries([
 {path:'dsh.json',content:JSON.stringify(dsh)}, {path:'card.json',content:JSON.stringify(value)},...extra
])).toString('base64')

test('手机静态 dshcard 保留 CCv3 原文和内嵌静态世界书',()=>{
 const result=readMobileCardArchive({name:'夜巡.dshcard',archiveB64:zip()})
 assert.equal(result.name,'守灯人')
 assert.equal(result.payload.name,'夜巡.json')
 assert.equal(result.hasWorldBook,true)
 assert.deepEqual(JSON.parse(result.payload.text),card)
 assert.match(result.digest,/^[a-f0-9]{64}$/)
})

test('手机静态归档拒绝插件、素材包、额外成员、接口依赖和活动卡内容',()=>{
 for (const archiveB64 of [
  zip({dsh:{...manifest,plugins:[{name:'example'}]}}),
  zip({dsh:{...manifest,packs:[{id:'other'}]}}),
  zip({dsh:{...manifest,requires:{tavernApi:2}}}),
  zip({extra:[{path:'assets/item.bin',content:'extra'}]}),
  zip({dsh:{...manifest,formatVersion:0}}),
  zip({value:{...card,data:{...card.data,extensions:{TavernHelper_scripts:[{content:'dynamic'}]}}}}),
  zip({value:{...card,data:{...card.data,assets:[{type:'icon',uri:'https://example.invalid/x.png'}]}}}),
  'invalid',
 ]){
  assert.throws(()=>readMobileCardArchive({name:'rejected.dshcard',archiveB64}),/MOBILE_RESOURCE_CARD_ARCHIVE/)
 }
})

test('卡包预览票据绑定内容和库版本，过期后不再可提交',async()=>{
 const {createMobileCardArchivePreviews}=await import('../tavern-plugin/lib/domain/mobile-card-archive.js')
 let time=0
 const previews=createMobileCardArchivePreviews({now:()=>time})
 const preview=previews.create({name:'A.dshcard',archiveB64:zip()},7)
 assert.equal(previews.resolve(preview,7).name,'守灯人')
 assert.throws(()=>previews.resolve(preview,8),{code:'MOBILE_RESOURCE_STALE'})
 assert.throws(()=>previews.resolve({...preview,digest:'0'.repeat(64)},7),{code:'MOBILE_RESOURCE_STALE'})
 time=5*60*1000
 assert.throws(()=>previews.resolve(preview,7),{code:'MOBILE_RESOURCE_STALE'})
})

test('卡包在有限成员和展开字节校验处拒绝压缩超限、损坏和加密标记',()=>{
 const tooLarge=zip({value:{...card,data:{...card.data,description:'甲'.repeat(370000)}}})
 const payload=Buffer.from(zip(),'base64')
 const central=payload.readUInt32LE(payload.length-22+16)
 const encrypted=Buffer.from(payload)
 encrypted.writeUInt16LE(encrypted.readUInt16LE(6)|1,6)
 encrypted.writeUInt16LE(encrypted.readUInt16LE(central+8)|1,central+8)
 const badCrc=Buffer.from(payload)
 badCrc.writeUInt32LE(0,14)
 badCrc.writeUInt32LE(0,central+16)
 for(const archiveB64 of [tooLarge,encrypted.toString('base64'),badCrc.toString('base64'),payload.subarray(0,-4).toString('base64')])
  assert.throws(()=>readMobileCardArchive({name:'bad.dshcard',archiveB64}),{code:'MOBILE_RESOURCE_CARD_ARCHIVE'})
})

test('静态卡包可携带声明式 v2 开局但不接受模板或执行扩展',()=>{
 const raw=structuredClone(card)
 raw.data.extensions.dsh_tavern={openingSetup:{version:2,fields:[
  {key:'route',type:'choice',label:'路线',options:['河岸','城门']}
 ],message:'走向{route.label}。'}}
 const result=readMobileCardArchive({name:'setup.dshcard',archiveB64:zip({value:raw})})
 assert.equal(result.hasOpening,true)
 assert.deepEqual(JSON.parse(result.payload.text),raw)
 raw.data.extensions.dsh_tavern.openingSetup.message='<% active %>'
 assert.throws(()=>readMobileCardArchive({name:'setup.dshcard',archiveB64:zip({value:raw})}),{code:'MOBILE_RESOURCE_CARD_ARCHIVE'})
})

test('静态导出生成可重新导入的 v1 卡包，保留内嵌书和开局，不携带其他成员',async()=>{
 const {buildMobileCardArchive}=await import('../tavern-plugin/lib/domain/mobile-card-archive.js')
 const raw=structuredClone(card)
 raw.data.extensions.dsh_tavern={openingSetup:{version:2,fields:[{key:'route',type:'text',label:'路线'}],message:'{route}'}}
 const output=buildMobileCardArchive(raw)
 assert.equal(output.filename,'dsh-tavern-card.dshcard')
 const restored=readMobileCardArchive({ name:output.filename, archiveB64:output.bytes.toString('base64') })
 assert.deepEqual(JSON.parse(restored.payload.text),raw)
 assert.equal(restored.hasWorldBook,true)
 assert.equal(restored.hasOpening,true)
 raw.data.extensions.scripts=[{name:'blocked'}]
 assert.throws(()=>buildMobileCardArchive(raw),{code:'MOBILE_RESOURCE_CARD_ARCHIVE'})
})

test('静态导出不会产出缺失剧本绑定的开局选项',async()=>{
 const {buildMobileCardArchive}=await import('../tavern-plugin/lib/domain/mobile-card-archive.js')
 const raw=structuredClone(card)
 raw.data.extensions.dsh_tavern={openingSetup:{version:2,fields:[{key:'route',type:'choice',label:'路线',options:[
  {label:'自由',scriptStart:{mode:'story'}},{label:'跳转',scriptStart:{chunk:1}}
 ]}],message:'出发。'}}
 assert.throws(()=>buildMobileCardArchive(raw),/开局选项依赖外部剧本/)
 raw.data.extensions.dsh_tavern.openingSetup.fields[0].options.pop()
 assert.ok(buildMobileCardArchive(raw).bytes.length>0)
})
