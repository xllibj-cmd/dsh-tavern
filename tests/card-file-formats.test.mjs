import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { pngCardTextChunk, readCardDocument } from '../tavern-plugin/lib/domain/card-assets.js';
import {
  CARD_FILE_FORMATS,
  cardFileAccept,
  cardFileExtension,
  cardFileFormat,
  describeCardFileFormats,
} from '../tavern-plugin/lib/domain/card-file-formats.js';
import { createMobileCardImport } from '../tavern-plugin/lib/domain/mobile-card-import.js';
import { createUploads } from '../tavern-plugin/lib/domain/uploads.js';
import { writeZipEntries } from '../tavern-plugin/lib/domain/zip-entries.js';
import { createCardHandlers } from '../tavern-plugin/lib/rpc/cards.js';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000049454e44ae426082',
  'hex',
);
const cardPng = () =>
  Buffer.concat([PNG.subarray(0, -12), pngCardTextChunk('chara', '{"name":"阿青"}'), PNG.subarray(-12)]);
const bundle = (entries) => writeZipEntries([{ path: 'card.json', content: '{"name":"阿青"}' }, ...entries]);
const assetPack = () => writeZipEntries([{ path: 'manifest.json', content: '{}' }]);
const suffixes = (accept) => accept.split(',').filter((token) => token.startsWith('.'));
const mimeTypes = (accept) => accept.split(',').filter((token) => !token.startsWith('.'));

test('「导入人物卡」支持的格式是一份固定清单：PNG、JSON、CHARX、DSH 人物卡与卡片 ZIP', () => {
  assert.deepEqual(
    CARD_FILE_FORMATS.map((format) => [format.extension, format.kind]),
    [
      ['.png', 'card'],
      ['.json', 'card'],
      ['.charx', 'archive'],
      ['.dshcard', 'archive'],
      ['.zip', 'card-zip'],
    ],
  );
  assert.equal(cardFileExtension('A.PNG'), '.png');
  assert.equal(cardFileExtension('cards/阿青.dshcard.png'), '.png');
  assert.equal(cardFileExtension('noext'), '');
  assert.equal(cardFileFormat('x.yaml'), null);
  assert.equal(cardFileFormat('x.DshCard')?.kind, 'archive');
});

test('文件选择器的 accept 只列清单里的格式：后缀与系统认识的标准 MIME 成对出现', () => {
  const accept = cardFileAccept();
  assert.deepEqual(
    suffixes(accept),
    CARD_FILE_FORMATS.map((format) => format.extension),
  );
  assert.deepEqual(mimeTypes(accept), ['image/png', 'application/json', 'application/zip']);
  const update = cardFileAccept(['card', 'archive']);
  assert.deepEqual(suffixes(update), ['.png', '.json', '.charx', '.dshcard']);
  assert.equal(mimeTypes(update).includes('application/zip'), false);
  assert.equal(
    describeCardFileFormats(),
    'PNG 图片（.png）、JSON 数据（.json）、CHARX 人物卡（.charx）、DSH 人物卡（.dshcard）、卡片 ZIP（.zip）',
  );
});

test('服务端按同一份清单决定导入路径：清单内的格式各走各的路，清单外的报出这份清单', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-card-formats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = createUploads({ root });
  const calls = [];
  const handlers = createCardHandlers({
    uploads,
    str: (value) => String(value ?? ''),
    discardCardArchivePreview: async () => {},
    pluginApi: { cardImporterFor: async (name) => (/\.vnpack$/i.test(name) ? {} : null) },
    importCard: async (payload) => {
      calls.push(['card', payload.kind, payload.name]);
      return { path: 'cards/' + payload.name };
    },
    importCardArchiveFile: async (_file, name) => {
      calls.push(['archive', name]);
      return { path: 'cards/' + name };
    },
    importPluginCardFile: async (_file, name) => {
      calls.push(['plugin', name]);
      return { path: 'cards/' + name };
    },
    replaceCard: async (target, options) => {
      calls.push(['replace', target, options.file ? 'archive' : options.payload.kind]);
      return { path: target };
    },
  });
  const upload = async (bytes) => (await uploads.receive(Readable.from([bytes]))).id;
  const put = (name, bytes) => upload(bytes).then((uploadId) => handlers.importCardUpload({ uploadId, name }));
  const last = () => calls.at(-1);

  await put('阿青.png', cardPng());
  assert.deepEqual(last(), ['card', 'png', '阿青.png']);
  await put('阿青.json', Buffer.from('{"name":"阿青"}'));
  assert.deepEqual(last(), ['card', 'text', '阿青.json']);
  await put('阿青.charx', bundle([]));
  assert.deepEqual(last(), ['archive', '阿青.charx']);
  await put('阿青.dshcard', Buffer.from('the handler does not read a bundle by this name'));
  assert.deepEqual(last(), ['archive', '阿青.dshcard']);
  // A card ZIP, and a bundle under a name without an extension, count by what the ZIP holds.
  await put('改名.zip', bundle([]));
  assert.deepEqual(last(), ['archive', '改名.charx']);
  await put('renamed', bundle([{ path: 'dsh.json', content: '{"format":"dshcard"}' }]));
  assert.deepEqual(last(), ['archive', 'renamed.dshcard']);
  await put('renamed', cardPng());
  assert.deepEqual(last(), ['card', 'png', 'renamed']);
  // An importer registered by a plugin still decides its own extensions.
  await put('阿青.vnpack', Buffer.from('x'));
  assert.deepEqual(last(), ['plugin', '阿青.vnpack']);

  await assert.rejects(put('素材.zip', assetPack()), (error) => {
    assert.match(error.message, /无法识别的人物卡文件/);
    assert.ok(error.message.includes(describeCardFileFormats()));
    assert.match(error.message, /插件/);
    return true;
  });
  await assert.rejects(put('阿青.yaml', Buffer.from('name: 阿青')), /无法识别的人物卡文件/);
  await assert.rejects(put('pack.json', bundle([])), /这是人物卡包或 ZIP，不是 JSON 数据/);

  // 「更新人物卡」 takes single-file cards and bundles only.
  await handlers.importCardUpload({
    uploadId: await upload(cardPng()),
    name: 'new.png',
    replacePath: 'cards/old.json',
  });
  assert.deepEqual(last(), ['replace', 'cards/old.json', 'png']);
  await assert.rejects(
    upload(assetPack()).then((uploadId) =>
      handlers.importCardUpload({ uploadId, name: '素材.zip', replacePath: 'cards/old.json' }),
    ),
    /更新支持 PNG、JSON、CHARX 和 DSHCARD 人物卡/,
  );
});

test('后缀写成 .json 的人物卡包提示改回后缀，而不是 JSON 解析失败', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-card-document-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'pack.json'), bundle([]));
  await writeFile(join(root, 'ok.json'), '\uFEFF{"name":"阿青"}');
  await assert.rejects(
    readCardDocument(join(root, 'pack.json'), 'pack.json'),
    /请把后缀改回 \.dshcard、\.charx 或 \.zip/,
  );
  assert.deepEqual(await readCardDocument(join(root, 'ok.json'), 'ok.json'), {
    kind: 'text',
    name: 'ok.json',
    text: '{"name":"阿青"}',
  });
  await writeFile(join(root, 'pack.png'), bundle([]));
  await assert.rejects(readCardDocument(join(root, 'pack.png'), 'pack.png'), /这是卡 ZIP，请用「导入卡 ZIP」打开/);
});

test('Android 下载目录的人物卡列表同样取自这份清单', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-card-downloads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['阿青.json', '封面.png', '卡.charx', '卡.dshcard', '素材.zip', '笔记.txt', '设置.yaml'])
    await writeFile(join(dir, name), 'x');
  const imports = createMobileCardImport({
    runtimeHost: 'android',
    roots: [{ id: 'downloads', label: '手机 Download', path: dir }],
  });
  const catalog = await imports.list();
  assert.deepEqual(
    catalog.files.map((file) => cardFileExtension(file.name)).sort(),
    CARD_FILE_FORMATS.map((format) => format.extension).sort(),
  );
});
