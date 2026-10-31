import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
test('ArkWeb验收调试仅在DEBUG且固定隔离命名空间，正常库始终关闭',async()=>{
 const source=await readFile('harmonyos/host/entry/src/main/ets/entryability/EntryAbility.ets','utf8')
 assert.match(source,/const verification = BuildProfile\.DEBUG &&[\s\S]*?=== 'reliability-v1'/)
 assert.match(source,/setWebDebuggingAccess\(verification\)/)
 assert.doesNotMatch(source,/setWebDebuggingAccess\(true\)/)
})
