import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMobileSaveTransfers} from '../tavern-plugin/lib/domain/mobile-save-transfers.js'
test('提示词导出只允许固定JSON文件名，不允许任意JSON下载名称',async()=>{const root=await mkdtemp(join(tmpdir(),'prompts-ticket-'));const api=createMobileSaveTransfers({root,authorize:()=>true});try{const ticket=await api.createDownload({bytes:Buffer.from('{}'),filename:'dsh-tavern-system-prompts.json'},{});assert.equal((await api.status(ticket,{})).filename,'dsh-tavern-system-prompts.json');await assert.rejects(api.createDownload({bytes:Buffer.from('{}'),filename:'other.json'},{}))}finally{await api.close();await rm(root,{recursive:true,force:true})}})
