import { createHash, randomUUID } from 'node:crypto'
import { assertExactMobileCardDocument, readBoundedMobileZip } from './mobile-game-save.js'
import { writeZipEntries } from './zip-entries.js'
import { openingSetupOptions, readMobileOpeningSetup } from './mobile-opening-setup.js'
import { createMobileCapabilities } from './mobile-capabilities.js'

export const MOBILE_CARD_ARCHIVE_LIMIT = 128 * 1024
export const MOBILE_CARD_ARCHIVE_FILENAME = 'dsh-tavern-card.dshcard'
const expandedLimit = 1024 * 1024
const MOBILE_CARD_ARCHIVE_BASE64_LIMIT = Math.ceil(MOBILE_CARD_ARCHIVE_LIMIT / 3) * 4
const entries = new Set(['dsh.json', 'card.json'])
const capabilities = createMobileCapabilities('harmonyos-basic')
const decoder = new TextDecoder('utf-8', { fatal:true })

const deny = reason => { throw Object.assign(new Error('MOBILE_RESOURCE_CARD_ARCHIVE：' + reason), {code:'MOBILE_RESOURCE_CARD_ARCHIVE'}) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasOnly = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key))
function document(bytes) {
  if (!bytes) deny('归档缺少清单或人物卡')
  try {
    const text = decoder.decode(bytes)
    return { text, json:JSON.parse(text) }
  } catch { deny('归档中的 JSON 无效') }
}

export function readMobileCardArchive({ name, archiveB64 } = {}) {
  if (typeof name !== 'string' || name.length > 100 || !/^[^<>:"/\\|?*\u0000-\u001f]+\.dshcard$/i.test(name) ||
      name.startsWith('.') || name.includes('..') || Buffer.byteLength(name.normalize('NFC')) > 240 || !name.slice(0,-8).trim()) deny('文件名不受支持')
  if (typeof archiveB64 !== 'string' || !archiveB64.length || archiveB64.length > MOBILE_CARD_ARCHIVE_BASE64_LIMIT ||
      archiveB64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(archiveB64)) deny('归档超过 128 KiB 或无效')
  const bytes = Buffer.from(archiveB64,'base64')
  if (bytes.length > MOBILE_CARD_ARCHIVE_LIMIT || bytes.toString('base64') !== archiveB64) deny('归档超过 128 KiB 或无效')
  let files
  try { files = readBoundedMobileZip(bytes, {compressedLimit:MOBILE_CARD_ARCHIVE_LIMIT, expandedLimit,
    entryLimit:2, entryNames:entries, exactLayout:true}) }
  catch { deny('仅支持未加密、只含 dsh.json 和 card.json 的归档') }
  const {json:manifest} = document(files.get('dsh.json'))
  if (!hasOnly(manifest,['format','formatVersion','card','requires','plugins','packs']) ||
      manifest.format !== 'dshcard' || manifest.formatVersion !== 1) deny('仅支持 DSH 人物卡格式 v1')
  if (['plugins','packs'].some(key => Object.hasOwn(manifest,key) &&
      (!Array.isArray(manifest[key]) || manifest[key].length !== 0)) ||
      (Object.hasOwn(manifest,'requires') && (!object(manifest.requires) || Object.keys(manifest.requires).length > 0)))
    deny('带插件、素材包或运行时依赖的归档不支持')
  if (Object.hasOwn(manifest,'card') && (!hasOnly(manifest.card,['title','version','author']) ||
      Object.values(manifest.card).some(value => typeof value !== 'string' || value.length > 120))) deny('人物卡清单元数据无效')
  const {text,json:card} = document(files.get('card.json'))
  if (!object(card) || card.spec !== 'chara_card_v3' || card.spec_version !== '3.0' || !object(card.data) ||
      typeof card.data.name !== 'string' || !card.data.name.trim() || card.data.name.length > 120) deny('只接受有效的 CCv3 人物卡')
  try { assertExactMobileCardDocument(card, capabilities) } catch { deny('人物卡含未支持的字段、素材或动态内容') }
  const filename = name.replace(/\.dshcard$/i,'.json').normalize('NFC')
  return {
    digest:createHash('sha256').update(filename).update('\0').update(bytes).digest('hex'),
    name:card.data.name, hasWorldBook:Boolean(card.data.character_book ?? card.character_book),
    hasOpening:Boolean(card.data.extensions?.dsh_tavern?.openingSetup),
    version:manifest.card?.version || '', payload:{ kind:'text', name:filename, text }
  }
}

// The exporter uses the same closed contract as the importer, not the desktop
// CHARX export (which can traverse asset packs and include executable metadata).
export function buildMobileCardArchive(document) {
  const manifest = JSON.stringify({format:'dshcard',formatVersion:1})
  const text = JSON.stringify(document)
  if (typeof text !== 'string' || Buffer.byteLength(text) + Buffer.byteLength(manifest) > expandedLimit)
    deny('人物卡展开内容超过 1 MiB')
  const bytes = writeZipEntries([{path:'dsh.json',content:manifest},{path:'card.json',content:text}])
  if (bytes.length > MOBILE_CARD_ARCHIVE_LIMIT) deny('归档超过 128 KiB')
  readMobileCardArchive({name:MOBILE_CARD_ARCHIVE_FILENAME,archiveB64:bytes.toString('base64')})
  const setup = readMobileOpeningSetup(document)
  if (setup?.spec.fields.some(field => openingSetupOptions(field).some(option => option.scriptStart?.chunk)))
    deny('开局选项依赖外部剧本，静态卡包不包含该绑定')
  return {filename:MOBILE_CARD_ARCHIVE_FILENAME,bytes}
}

// Keep the selected card in a small, expiring in-process preview cache. Only
// the ticket/digest enters request journals (including terminal receipts).
export function createMobileCardArchivePreviews({ now = Date.now } = {}) {
  const cache = new Map()
  const purge = time => {
    for (const [ticket, row] of cache) if (row.expiresAt <= time) cache.delete(ticket)
  }
  return Object.freeze({
    create(input, version) {
      const {payload, version:cardVersion, ...details} = readMobileCardArchive(input)
      const time = now()
      purge(time)
      while (cache.size >= 8) cache.delete(cache.keys().next().value)
      const ticket = randomUUID()
      cache.set(ticket,{payload,name:details.name,digest:details.digest,version,expiresAt:time+5*60*1000})
      return {...details,cardVersion,version,ticket}
    },
    resolve({ticket,digest}, version) {
      purge(now())
      const row = cache.get(ticket)
      if (!row || row.digest !== digest || row.version !== version)
        throw Object.assign(new Error('归档预览已变化或过期，请重新预览'), {code:'MOBILE_RESOURCE_STALE'})
      return {name:row.name,payload:{...row.payload}}
    }
  })
}
