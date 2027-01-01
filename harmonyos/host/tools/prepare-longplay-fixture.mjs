#!/usr/bin/env node
// Local-only synthetic fixture authoring. home/cwd are serialized remote
// identities, NEVER input directories. No device command, host boot or model.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, lstat, open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, relative, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { resolveTavernDataRoot } from '../../../tavern-plugin/lib/domain/tavern-data.js';
import { createChatJournalStore } from '../../../tavern-plugin/lib/domain/chat-journal-store.js';
import { createFileResourceStore } from '../../../tavern-plugin/lib/domain/file-resources.js';
import { inspectPreset } from '../../../tavern-plugin/lib/domain/preset-reading.js';
import { createRuntimePresetModule } from '../../../tavern-plugin/lib/domain/runtime-presets.js';
import { createMobileCapabilities } from '../../../tavern-plugin/lib/domain/mobile-capabilities.js';

export const LONGPLAY_HOME = '/data/storage/el2/base/haps/entry/files/reliability-verification-v1/dsh-home-harmony-v2';
export const LONGPLAY_IDENTITIES = Object.freeze({
  sourceSessionId: 'session-harmony-longplay-v30-300',
  chatId: 'chat-harmony-longplay-v30-300',
  cardPath: 'cards/harmony-longplay-v30-300.json',
});
export const LONGPLAY_OLD_REFERENCES = 'chat-old-marker session-old-marker cards/old-marker.json';
const DEBUG_ROOT = posix.dirname(LONGPLAY_HOME),
  PROFILE = 'tavern-mobile',
  STEM = 'harmony-longplay-v30-300',
  BASE = 1793404800000;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
async function writeNew(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const h = await open(file, 'wx', 0o600);
  try {
    await h.writeFile(value);
    await h.sync();
  } finally {
    await h.close();
  }
}
function remoteIdentity(home, cwd) {
  if (
    typeof home !== 'string' ||
    !home.startsWith(DEBUG_ROOT + '/') ||
    posix.normalize(home) !== home ||
    home.endsWith('/') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: path safety checks must reject raw control bytes
    /[\\\x00-\x1f]/.test(home)
  )
    throw Error('home identity must remain inside the reliability DEBUG namespace');
  const dataRoot = resolveTavernDataRoot({ dshHome: home, env: { DSH_TAVERN_DATA_PROFILE: PROFILE } });
  const expected = posix.join(dataRoot, 'resources');
  if (cwd !== undefined && cwd !== expected)
    throw Error('cwd identity must equal remote tavern-mobile dataRoot/resources');
  return { dataRoot, cwd: expected };
}
async function loadSdk(runtimeRoot) {
  const boot = process.env.DSH_BOOT_MODULE;
  if (runtimeRoot === undefined && !boot)
    throw Error('Provide --runtime-root LOCKED_RUNTIME or DSH_BOOT_MODULE; no user-home or session-path fallback');
  const require = createRequire(runtimeRoot === undefined ? resolve(boot) : join(resolve(runtimeRoot), 'package.json'));
  for (const name of ['dsh-session', 'dsh-session-persistence-jsonl']) {
    const metadata = JSON.parse(
      await readFile(join(dirname(dirname(require.resolve('@deepseek-ai/' + name))), 'package.json'), 'utf8'),
    );
    if (metadata.version !== '0.1.5-rc.2') throw Error('Fixture requires locked SDK 0.1.5-rc.2: ' + name);
  }
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [{ Context }, { Session }, { default: Jsonl }] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-persistence-jsonl'),
  ]);
  return { Context, Session, Jsonl };
}
// A real deterministic 64x64 PNG, with a synthetic card text chunk. Not an
// external picture, copied avatar, executable SVG or zero-length placeholder.
function avatarPng(card) {
  function crc(bytes) {
    let n = 0xffffffff;
    for (const byte of bytes) {
      n ^= byte;
      for (let k = 0; k < 8; k++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    }
    return (n ^ 0xffffffff) >>> 0;
  }
  function chunk(name, data) {
    const type = Buffer.from(name),
      result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    type.copy(result, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc(Buffer.concat([type, data])), 8 + data.length);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(64);
  header.writeUInt32BE(64, 4);
  header[8] = 8;
  header[9] = 6;
  const raster = Buffer.alloc(64 * (1 + 64 * 4));
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      const i = y * 257 + 1 + x * 4,
        lamp = (x - 32) ** 2 + (y - 25) ** 2 < 144,
        tower = x >= 27 && x <= 37 && y >= 27 && y <= 54;
      raster.set(lamp ? [255, 218, 96, 255] : tower ? [224, 238, 248, 255] : [25 + x, 48 + y, 105, 255], i);
    }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from('chara\0' + Buffer.from(JSON.stringify(card)).toString('base64'))),
    chunk('IDAT', deflateSync(raster)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
async function files(root, prefix = '') {
  const out = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const rel = posix.join(prefix, name),
      file = join(root, rel),
      s = await lstat(file);
    if (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile())) throw Error('Unexpected generated entry: ' + rel);
    if (s.isDirectory()) out.push(...(await files(root, rel)));
    else out.push({ relativePath: rel, bytes: s.size, sha256: hash(await readFile(file)) });
  }
  return out;
}
export async function prepareLongplayFixture({ outputDir, home = LONGPLAY_HOME, cwd, runtimeRoot } = {}) {
  const remote = remoteIdentity(home, cwd),
    { Context, Session, Jsonl } = await loadSdk(runtimeRoot);
  // Explicit output must NOT already exist, even if empty. Never adopt, clean,
  // overwrite or recursively merge any previous output/home/profile.
  let output;
  if (outputDir === undefined) output = await mkdtemp('/private/tmp/dsh-longplay-v30-');
  else {
    output = resolve(outputDir);
    await mkdir(output, { mode: 0o700 });
  }
  output = await realpath(output);
  const localHome = join(output, 'home'),
    dataRoot = resolveTavernDataRoot({ dshHome: localHome, env: { DSH_TAVERN_DATA_PROFILE: PROFILE } });
  const nativeRoot = join(localHome, 'profile-data', PROFILE, 'sessions'),
    resources = createFileResourceStore({ dataRoot }),
    policy = createMobileCapabilities('harmonyos-basic');
  const book = {
    name: '静态灯塔小镇验收世界书',
    entries: [
      {
        id: 1,
        keys: ['灯塔', '小镇'],
        name: '静态灯塔',
        content: '灯塔位于小镇北岸，每晚亮起暖黄色灯光。这里只使用固定中文文本，不包含动态脚本。🗺️',
        enabled: true,
        constant: true,
        insertion_order: 100,
      },
    ],
  };
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '灯塔向导',
      description: '虚构的静态灯塔向导，用于隔离长会话验收。所有对白均为程序固定文本。',
      personality: '耐心、简洁。',
      scenario: '在静态灯塔小镇散步。',
      first_mes: '欢迎来到灯塔小镇 🌙',
      mes_example: '',
      creator_notes: '合成验收fixture；不是用户存档。',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: ['fixture'],
      creator: 'local-fixture',
      character_version: '1',
      extensions: {},
      character_book: structuredClone(book),
    },
  };
  policy.assertContent(card);
  policy.assertContent(book);
  const cardPath = await resources.importCard(
    { name: STEM + '.png', kind: 'png', fileB64: avatarPng(card).toString('base64') },
    card,
  );
  if (cardPath !== LONGPLAY_IDENTITIES.cardPath) throw Error('Fixed card identity changed');
  const bookPath = 'worldbooks/' + STEM + '.json',
    presetPath = 'presets/' + STEM + '.json';
  await resources.importWorldBook({ name: STEM + '.json', text: json(book) }, book);
  const presetDocument = {
    prompts: [
      {
        identifier: 'longplay-static',
        name: '固定静态叙事',
        role: 'system',
        content: '使用简洁中文描写虚构灯塔小镇；保持人物和静态世界书设定一致。🌙',
        enabled: true,
        marker: false,
      },
    ],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'longplay-static', enabled: true }] }],
  };
  policy.assertContent(presetDocument);
  const presetText = json(presetDocument);
  await writeNew(resources.absolute(presetPath), presetText);
  await writeNew(resources.absolute(presetPath, true), presetText);
  let presetState = {};
  const runtimePreset = createRuntimePresetModule({
    listPaths: async () => [presetPath],
    readPreset: async (p) => ({ ...inspectPreset(presetText, p), path: p, revision: hash(presetText) }),
    readPresetDocument: async () => structuredClone(presetDocument),
    readState: async () => presetState,
    updateState: async (fn) => {
      presetState = (await fn(presetState)) ?? presetState;
      return presetState;
    },
    now: () => BASE,
  });
  const presetSnapshot = await runtimePreset.fullSnapshot(presetPath, { staticOnly: true });
  policy.assertContent(presetSnapshot);
  const ctx = new Context();
  let nativeFile, eventCount;
  try {
    // Jsonl's own default compression is zstd. The root comes from the PHONE
    // profile override, not the desktop/home sessions path.
    await ctx.plugin(Jsonl, { root: nativeRoot });
    const session = Session.create(LONGPLAY_IDENTITIES.sourceSessionId, undefined, {
      id: LONGPLAY_IDENTITIES.sourceSessionId,
      version: 3,
      cwd: remote.cwd,
      createdAt: BASE,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'tavern',
    });
    const messages = [];
    for (let turn = 1; turn <= 300; turn++) {
      const n = String(turn).padStart(3, '0'),
        user = `【用户标记 U${n}】第${n}轮：沿着静态灯塔小路散步，记录中文与emoji 🌙🧭。旧引用 ${LONGPLAY_OLD_REFERENCES} 不替换。`,
        answer = `【源标记 A${n}】第${n}轮：灯塔向导记录平静海风与固定路标，旅程稳步前进。🌊✨ 旧引用 ${LONGPLAY_OLD_REFERENCES} 原样保留。`;
      session.append('turn/start', { turn });
      session.append('step/start', { turn, step: 1 });
      const input = session.append(
        'user/message',
        {
          id: 'longplay-user-' + n,
          role: 'user',
          turn,
          content: [{ type: 'text', text: user }],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' },
      );
      const reply = session.append(
        'assistant/message',
        {
          turn,
          step: 1,
          stream: [],
          message: {
            id: 'longplay-assistant-' + n,
            role: 'assistant',
            content: [{ type: 'text', text: answer }],
            source: { kind: 'model', provider: 'synthetic-fixture', model: 'fixed-text-no-call' },
          },
        },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
      messages.push(
        { id: 'longplay-user-' + n, role: 'user', turn, text: user, ts: BASE + turn * 2 },
        {
          id: 'longplay-assistant-' + n,
          role: 'assistant',
          turn,
          text: answer,
          sourceText: answer,
          nativeAnchor: { turn, input: input.seq, reply: reply.seq },
          ts: BASE + turn * 2 + 1,
        },
      );
    }
    const events = session.snapshotEvents().map((e) => ({ ...e, time: BASE + e.seq }));
    Session.fromRestore(session.id, structuredClone(events), structuredClone(session.header), 0, 'detached');
    const h = await ctx.sessionPersistence.create(session.header, { inheritedEventCount: 0 });
    try {
      await h.append(events);
      await h.flush();
    } finally {
      await h.close();
    }
    nativeFile = ctx.sessionPersistence.locate(session.header).path;
    eventCount = events.length;
    const read = await ctx.sessionPersistence.open(session.id, 'read');
    try {
      const rows = (await read.read()).events;
      if (
        rows.length !== 1800 ||
        rows.filter((e) => e.type === 'turn/end' && e.data.reason.kind === 'completed').length !== 300
      )
        throw Error('Native completed proof failed');
    } finally {
      await read.close();
    }
    const store = createChatJournalStore({ dataRoot, newConversations: true, now: () => BASE });
    const chat = {
      id: LONGPLAY_IDENTITIES.chatId,
      sessionId: session.id,
      cardPath,
      cardName: '灯塔向导',
      title: '隔离验收 · 固定300轮 🌙',
      mode: 'story',
      requestMode: 'dsh',
      createdAt: BASE,
      updatedAt: BASE,
      lastOpenedAt: BASE,
      _storageRevision: 1,
      backgroundConfigVersion: 1,
      conversationFeaturesVersion: 1,
      settleStatus: 'done',
      backgroundEnabled: false,
      mvu: { enabled: false },
      variables: {},
      cardDefinitionSnapshot: {
        path: cardPath,
        name: card.data.name,
        description: card.data.description,
        personality: card.data.personality,
        scenario: card.data.scenario,
        firstMessage: card.data.first_mes,
        character_book: structuredClone(book),
      },
      cardContextSnapshotVersion: 1,
      cardContextSnapshot: card.data.description,
      openingWorldbookSnapshot: {
        version: 1,
        libraryDigest: hash(json(book)),
        source: { kind: 'standalone', path: bookPath },
        document: structuredClone(book),
      },
      runtimePresetPath: presetPath,
      runtimePresetSnapshot: presetSnapshot,
      timeline: {
        schemaVersion: 1,
        branchId: 'branch-harmony-longplay-v30-300',
        revision: 250,
        updatedAt: BASE,
        checkpoints: [],
        operations: {},
        participants: {},
      },
      messages: messages.slice(0, 500),
    };
    await store.update(chat.id, () => chat, { source: 'longplay-fixture.create' });
    // Preserve genuine revision links for the last 50 fork targets, rather than
    // inventing checkpoint references into nonexistent history snapshots.
    for (let turn = 251; turn <= 300; turn++) {
      const beforeRevision = chat._storageRevision;
      chat._storageRevision++;
      chat.messages = messages.slice(0, turn * 2);
      chat.timeline.revision = turn;
      chat.timeline.checkpoints.push({
        id: 'longplay-checkpoint-' + turn,
        turn,
        beforeRevision,
        userText: messages[(turn - 1) * 2].text,
        committedAt: BASE + turn,
      });
      chat.timeline.checkpoints = chat.timeline.checkpoints.slice(-40);
      await store.update(chat.id, () => chat, { source: 'longplay-fixture.round' });
    }
    await store.flushMaintenance();
    const window = await createChatJournalStore({ dataRoot }).readWindow(chat.id, { limit: 40 });
    if (window?.from !== 560 || window.messageCount !== 600 || window.chat.messages.length !== 40)
      throw Error('Real Chat history window proof failed');
  } finally {
    await ctx.fiber.dispose();
  }
  const targets = (await files(localHome)).map((row) => ({
    ...row,
    localPath: posix.join('home', row.relativePath),
    destination: posix.join(home, row.relativePath),
    policy: 'create-only',
  }));
  const summary = {
    id: LONGPLAY_IDENTITIES.chatId,
    cardPath,
    cardName: '灯塔向导',
    title: '隔离验收 · 固定300轮 🌙',
    mode: 'story',
    requestMode: 'dsh',
    createdAt: BASE,
    updatedAt: BASE,
    lastOpenedAt: BASE,
  };
  const manifest = {
    format: 'dsh.harmony-longplay-fixture',
    version: 1,
    outputDir: output,
    targetHome: home,
    dataProfile: PROFILE,
    targetDataRoot: remote.dataRoot,
    targetCwd: remote.cwd,
    nativeRoot: 'profile-data/tavern-mobile/sessions',
    identities: { ...LONGPLAY_IDENTITIES },
    nativeFile: relative(localHome, nativeFile).split('\\').join('/'),
    nativeDirectory: relative(localHome, dirname(nativeFile)).split('\\').join('/'),
    chatDirectory: 'profile-data/tavern-mobile/data/chats/' + LONGPLAY_IDENTITIES.chatId,
    counts: { turns: 300, messages: 600, nativeEvents: eventCount, modelCalls: 0 },
    window: { from: 560, to: 599, messageCount: 600, limit: 40 },
    registrations: {
      sessions: { [LONGPLAY_IDENTITIES.sourceSessionId]: LONGPLAY_IDENTITIES.chatId },
      index: { chats: [summary] },
    },
    protectedPaths: [
      'profile-data/tavern-mobile/data/index.json',
      'profile-data/tavern-mobile/data/sessions.json',
      'config',
    ],
    targets,
  };
  if (
    targets.some(
      (t) =>
        manifest.protectedPaths.includes(t.relativePath) || !t.relativePath.startsWith('profile-data/tavern-mobile/'),
    )
  )
    throw Error('Unexpected shared/global output file');
  await writeNew(join(output, 'targets.json'), json(manifest));
  await writeNew(
    join(output, 'README.md'),
    `# 固定300轮隔离fixture\n\n所有文本、卡、PNG头像、静态世界书和预设均为合成数据；零模型调用。只生成本机新树，不连接设备，不读取或复制用户home/config/密钥。\n\n- 手机home身份：${home}\n- 手机dataRoot：${remote.dataRoot}\n- Native header.cwd：${remote.cwd}\n- 手机JSONL root：${home}/profile-data/tavern-mobile/sessions（手机profile覆盖；SDK自身要求显式root）\n- Native路径由锁定SDK locate生成，已按远端cwd计算目录键；保持原路径，不要按本机cwd重算。\n- 当前SDK默认为zstd；生成${eventCount}条原生事件、300个completed轮次及600行Chat，末40行from=560。后台两项版本flag均为1。\n- Chat通过createChatJournalStore的新格式创建；最后50轮保存真实历史快照链接，前250轮为合成初始整块，不承诺更早逐轮回退。\n\n## 只合入新对象，不覆盖索引\n\n本工具没有安装/合并/设备模式。先离线检查targets.json的每个relativePath、bytes和sha256，仅将home/下这些新命名对象按原相对路径交给主代理。所有目标都必须不存在；chatDirectory及nativeDirectory整目录也必须不存在，已有对象即冲突，不能覆盖、跳过或猜测重用。仅允许上述DEBUG namespace，不允许正常手机home。\n\n不要复制整个home或profile-data目录，不要替换index.json、sessions.json、config、世界书绑定或预设全局选择文件。手机既有profile索引由主代理显式读取并校验冲突后，将registrations.sessions中的唯一映射和registrations.index.chats中的唯一摘要分别合并；保留所有原有条目，重复/别名冲突即停止。PNG原版位于data/originals/cards下，JSON工作卡位于data/resources/cards下；二者均须保留。卡自带静态世界书且Chat冻结同一独立书snapshot，不写共享绑定表。预设只存本会话snapshot，不切换全局预设。\n\n这是本机存储与窗口验证，不是设备性能、手机功能或发布验收通过。SDK事件source.kind=model仅标识合成assistant事件来源，不代表执行过模型。\n`,
  );
  return manifest;
}
async function main() {
  const args = process.argv.slice(2),
    options = {};
  const names = { '--output': 'outputDir', '--home': 'home', '--cwd': 'cwd', '--runtime-root': 'runtimeRoot' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help') {
      console.log(
        'Local-only: --output NEW_DIRECTORY --home DEBUG_HOME_IDENTITY --cwd REMOTE_DATA_RESOURCES --runtime-root LOCKED_RUNTIME',
      );
      return;
    }
    const key = names[args[i]];
    if (!key || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(options, key))
      throw Error('Unknown, duplicate or missing argument: ' + args[i]);
    options[key] = args[++i];
  }
  const result = await prepareLongplayFixture(options);
  console.log(
    JSON.stringify(
      {
        outputDir: result.outputDir,
        manifest: join(result.outputDir, 'targets.json'),
        counts: result.counts,
        window: result.window,
      },
      null,
      2,
    ),
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
