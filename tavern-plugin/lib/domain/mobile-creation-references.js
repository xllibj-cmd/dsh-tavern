import { createHash, randomUUID } from 'node:crypto'
import { createMobileCapabilities } from './mobile-capabilities.js'
import { inspectWorldBookDocument } from './worldbook-resource.js'

const capabilities = createMobileCapabilities('harmonyos-basic')
const kinds = new Map([['card','cards'],['worldbook','worldbooks']])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const fail = (code, message) => { throw Object.assign(new Error(message), {code:'MOBILE_CREATION_REFERENCE_'+code}) }
export function isMobileCreationReferencePath(kind, path) {
  const directory = kinds.get(kind)
  return Boolean(directory && typeof path === 'string' && path.length <= 300 && path === path.normalize('NFC') &&
    path.startsWith(directory + '/') && /^[^/\\:\x00-\x1f\x7f]+\.json$/i.test(path.slice(directory.length+1)) &&
    !path.slice(directory.length+1).startsWith('.'))
}
function references(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) fail('INVALID','请选择 1 至 3 份静态参考资料')
  const result = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'kind,path' || !isMobileCreationReferencePath(item.kind,item.path))
      fail('INVALID','只接受库内人物卡或独立世界书引用')
    result.push({kind:item.kind,path:item.path})
  }
  if (new Set(result.map(item=>item.path)).size !== result.length) fail('INVALID','参考资料不能重复')
  return result
}
const string = value => typeof value === 'string' ? value.trim() : ''
function excerpt(reference, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('UNAVAILABLE','所选参考资料已不可用')
  capabilities.assertContent(raw)
  let label, text
  if (reference.kind === 'card') {
    const data = raw.data || raw
    label = string(data.name)
    text = [['角色名','name'],['描述','description'],['性格','personality'],['情境','scenario'],['开场','first_mes']]
      .flatMap(([name,key])=>string(data[key]) ? [name+'：'+string(data[key])] : []).join('\n')
  } else {
    const book = inspectWorldBookDocument(raw,{filename:reference.path.split('/').pop()})
    label = book.displayName
    text = book.entries.filter(entry=>entry.enabled && typeof entry.rawEntry.content === 'string' && entry.content.trim())
      .map(entry=>'【'+entry.title+'】\n'+entry.content.trim()).join('\n\n')
  }
  if (!text) fail('UNAVAILABLE','所选参考资料没有可发送的静态内容')
  return {...reference,label:(label || reference.path.split('/').pop()).slice(0,120).toWellFormed(),
    text:text.slice(0,3000).toWellFormed(),truncated:text.length>3000}
}
const digest = items => createHash('sha256').update(JSON.stringify(items)).digest('hex')

export function createMobileCreationReferences({ read, now = Date.now }) {
  const tickets = new Map()
  const purge = time => {
    for (const [id,row] of tickets) if (row.expiresAt <= time) tickets.delete(id)
  }
  async function collect(refs) {
    const items = []
    for (const ref of refs) items.push(excerpt(ref,await read(ref)))
    return items
  }
  return Object.freeze({
    async preview(input) {
      const refs = references(input), items = await collect(refs)
      const time = now()
      purge(time)
      while (tickets.size>=32) tickets.delete(tickets.keys().next().value)
      const ticket = randomUUID()
      tickets.set(ticket,{refs,digest:digest(items),expiresAt:time+5*60*1000})
      return {ticket,items}
    },
    async take(ticket) {
      purge(now())
      const row = typeof ticket === 'string' && uuid.test(ticket) && tickets.get(ticket)
      if (!row) fail('STALE','参考资料预览已过期或已使用，请重新核对')
      tickets.delete(ticket)
      const items = await collect(row.refs)
      if (digest(items)!==row.digest) fail('STALE','参考资料摘录已变化，请重新核对')
      return items
    }
  })
}
