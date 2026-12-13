// The file formats 「导入人物卡」 accepts. The web file picker's accept and the server-side import
// check (lib/rpc/cards.js importCardUpload) both read this one list, so they cannot drift apart.
// The HarmonyOS picker (Index.ets chooseImport) cannot import it: tests/harmonyos-v36-adaptation.test.mjs
// keeps its suffix filter equal to the suffixes listed here.
//
// kind is the server's import path:
//   card     a single-file card: readCardDocument (PNG reads the chara / ccv3 tEXt chunk, JSON is parsed).
//   archive  a card bundle, a ZIP container that may be encrypted: importCardArchiveFile.
//   card-zip a card ZIP: the web client hands it to 「导入卡 ZIP」; uploaded directly, it counts as a
//            bundle only when the ZIP holds card.json.
// Importers registered by plugins (pluginApi.cardImporterFor) accept further extensions that are not
// listed here. The order is the order of the formats in messages.

const CARD_FILE_FORMATS = Object.freeze([
  Object.freeze({ extension: '.png', label: 'PNG 图片', kind: 'card', mimes: Object.freeze(['image/png']) }),
  Object.freeze({ extension: '.json', label: 'JSON 数据', kind: 'card', mimes: Object.freeze(['application/json']) }),
  Object.freeze({ extension: '.charx', label: 'CHARX 人物卡', kind: 'archive', mimes: Object.freeze([]) }),
  Object.freeze({ extension: '.dshcard', label: 'DSH 人物卡', kind: 'archive', mimes: Object.freeze([]) }),
  Object.freeze({ extension: '.zip', label: '卡片 ZIP', kind: 'card-zip', mimes: Object.freeze(['application/zip']) }),
])

// The file name's lower-case extension; '' when it has none.
function cardFileExtension(name) {
  const match = /\.[^./\\]+$/.exec(String(name ?? '').trim())
  return match ? match[0].toLowerCase() : ''
}

function cardFileFormat(name) {
  const extension = cardFileExtension(name)
  return extension ? CARD_FILE_FORMATS.find(format => format.extension === extension) ?? null : null
}

// The accept of a file picker: every extension plus the MIME types the system knows.
// .charx and .dshcard have no standard MIME type, so they are listed by extension only.
// Without kinds every format is listed; with kinds only those, e.g. 「更新人物卡」 takes no card ZIP.
function cardFileAccept(kinds) {
  const tokens = []
  for (const format of CARD_FILE_FORMATS) {
    if (kinds && !kinds.includes(format.kind)) continue
    for (const token of [format.extension, ...format.mimes]) if (!tokens.includes(token)) tokens.push(token)
  }
  return tokens.join(',')
}

// The formats as a message lists them: 「PNG 图片（.png）、JSON 数据（.json）、…」.
function describeCardFileFormats() {
  return CARD_FILE_FORMATS.map(format => format.label + '（' + format.extension + '）').join('、')
}

export { CARD_FILE_FORMATS, cardFileExtension, cardFileFormat, cardFileAccept, describeCardFileFormats }