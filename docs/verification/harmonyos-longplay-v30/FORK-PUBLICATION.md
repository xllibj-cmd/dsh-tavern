# v30 独立真实分支发布适配器

2026-10-31。本说明仅覆盖本模块及本机临时存储验证，不代表设备/发布验收。

## 文件与范围

- `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/lib/domain/mobile-conversation-fork-publication.js`
- `/Users/xlibj/Documents/DSH Tavern/tests/mobile-conversation-fork-publication.test.mjs`
- 本说明。未编辑 index.js、client.js、既有 fork 模块或主代理的 RPC 测试；主代理并行修改属于其他工作。

## 精确接口

```js
createMobileForkPublication({
  store: { read(requestId), write(requestId, companionRecord) },
  paths: targets => ({ nativeDirectory, nativeFile }),
  persistence: { create(header, { inheritedEventCount }), open(id, 'read') },
  cwd,
  readChat,                       // (chatId) => 完整持久 Chat / nullish
  readChatOwner = readChat,       // (chatId) => 四字段切片 / nullish
  writeChat,                      // (chat, metadata) => durable；返回值不参与证明
  readLinks,                      // () => { [sessionId]: chatId }
  readIndex,                      // () => { chats: [...] }
  updateLinks,                    // (同步 updater) => durable，必须透传错误
  syncIndex,                      // (chat) => durable，仅更新 index，必须透传错误
  isActive = () => false,         // (sessionId) => boolean，可异步
}) => Object.freeze({
  publish,                       // async (record, detachedBundle) => undefined
  isPublished,                   // async (record) => exact boolean
  hasReservation,                // async (record) => exact boolean
})
```

record 是既有 fork-transaction 记录，仅接收 publishing/completed；request、三个固定 fork UUID、nonce、暂存 proof 均严格绑定，伴随记录不改变事务 schema。

**store 必须是独立的发布伴随 journal**，不可复用只接受事务 schema 的 createMobileForkStore.write。以 requestId 为键，read 保留损坏/IO 错误，write 须原子且 fsync；模块不会替宿主实现此 durable store。伴随格式为 `dsh.mobile-fork-publication` v1，包含目录/marker/lock/file 的 dev/ino、Native 完整证明、初始 Chat/Native 摘要、sealed 标志。所有地址只由可信 paths(targets) 提供，不使用回执中的路径。

paths 应调用 SDK `persistence.locate({id:targets.sessionId,cwd}).path` 取得 nativeFile，再取 dirname。地址须绝对、规范化，父链及目录不得有符号链接：macOS 的 /var、/tmp 别名应在宿主适配器处规范化，例如测试用 `/private/tmp`。不能在本模块静默跟随未知链接。

readChatOwner 接受 `{id,sessionId,cardPath,mobileForkOwner}`；可额外带 timeline，但廉价证明不依赖它。完整 readChat 校验还包含固定 timeline.branchId。宿主可传 `chatPersistence.readSlice(id,[],['id','sessionId','cardPath','mobileForkOwner']).chat`。writeChat 使用 metadata `{source:'mobile-fork.publish',touchUpdatedAt:false}`，允许持久层附加 `_storageRevision`/`updatedAt`，不接受 pending 正文变化。必须 raw write，不能接会失败删除 Chat 的 registry.publish；syncIndex 可接 registry.sync(chat)，link 则由 profileData.updateJson 单独更新。

## 顺序与恢复

1. 验证事务记录、暂存 bundle 字节数/SHA-256 和 Chat/Native/branch/parent/cwd/end-seed 边界。既有外来 Chat、Native 目录、link、别名、冲突/重复 index 均拒绝。
2. 保存意图；exclusive mkdir Native 目录，写 nonce owner 标记并 fsync，预创建 SDK 的稳定 session.lock，保存目录及两文件的 dev/ino 回执。只允许 marker、session.lock、SDK locate 的唯一 Native 文件。
3. 仅用 `create → append(bundle.events) → flush → close` 写 SDK Native；无 Agent、SessionStore.fork、announce、模型、任务恢复。完整 SDK read 校验头、继承计数及所有事件。另核对物理 JSONL 每行和结尾，防 SDK 容忍 torn tail 被误认为完整；zstd 逐个完整帧解码，不能只解第一帧。
4. raw 写带 `mobileForkOwner:{requestId,nonce}` 的 Chat，旧卡/书引用保持 snapshot 原样，不复制/删除源资源。Native 完整后，最后 updateLinks，再 syncIndex，失败不删除 Chat。
5. isPublished 在首次成功返回 true **之前**保存 sealed 完整证明。恢复可能直接凭该结果令事务 completed，不一定再调用 publish，所以不能只在 publish 尾部封存。
6. completed + sealed 使用持久完整证明、真实 Native 文件/目录所有权、完整 Chat 身份和真实 link/index，不再要求原始正文/日志哈希永远不变。publishing 仍须全量原生完整性及初始快照摘要相符，不能仅看登记存在即完成。

幂等恢复：完整 Native 在 nonce-owned、inode 相符的目录内，经真实 SDK 完整核验可复用；如果原始文件回执尚未落盘，但完整快照已落盘，也可经全部快照核验补回执。部分 Native **仅有确切文件 inode 回执时**可 recheck 后 exact unlink，并由同一个 detached bundle 重建，不重新源 fork。丢失目录回执、无回执部分文件、未知文件/目录替换、链接/硬链、活跃 Native、registry 冲突均保留报错。没有 rm -r、通配删除或资源清理。

## 廉价可见性与可变 Native

hasReservation 无副作用，核对伴随身份、目录 nonce/dev/ino、marker/lock/file 身份、非空 Native 和 Chat owner/cardPath 切片；不读取完整 Chat、SDK 历史、index 或 link。完整记录正常调用成本与历史轮数无关。缺失/所有权不符返回 false；输入非法或真实存储 IO 故障仍可抛错，绝不以 undefined/对象冒充 boolean。

锁定 SDK `0.1.5-rc.2` 的普通生成使用 appendLines（open a/writeFile/sync），手动压缩实现追加 compaction/start、summary、surface replacement、end 等事件，不是原生日志 atomic rewrite。新增真实 zstd 测试执行生成与压缩形状事件的 SDK Session/持久化追加，确认两阶段 Native dev/ino 不变、SDK 能重新完整读出、completed reservation/isPublished 仍 true。这不是手机手动压缩 RPC/真实模型的端到端验收。未来若引入合法换 inode 的重写路径，必须另加可信迁移/所有权交接契约；当前模块不会把未知新 inode 静默认作自己的文件。

## 验证

测试从 `/private/tmp/dsh-v30-transaction-runtime-path` 指定的锁定 runtime 加载 Context、Session、Jsonl，版本均为 0.1.5-rc.2。全部 Native 和源卡/书标记均写入本测试独占临时目录，源 Native 原字节和卡/书/user/source 标记保持不变；JSON 文件形式的 Chat、links、index、伴随 journal 支持重新创建服务读取。

新增模块测试 **21/21**，覆盖：真实 none/zstd SDK；固定身份/摘要；完整未回执复用、部分有回执修复、部分未回执拒绝；create/append/flush/close/Chat/link/index 的14个前后断点、5次伴随写的10个前后断点；并发/重复；外来对象/别名/重复 index；目录/marker/lock/Native 替换、额外文件及软硬链接；活跃目标；300轮后廉价 owner slice；实际事务 store + detached SDK + publisher 索引失败后恢复 completed；直接 isPublished 恢复必须封存证明。

红灯记录位于 `/private/tmp/dsh-v30-publication-{red,growth-red,recovery-red,native-proof-red,slice-red,boundaries-red,seal-red}.log`。修正包括：持久层 revision stamp 不属于快照正文、无 bundle 的最终 Native 证明仍需初始 logical hash、可见性使用 owner slice、完成后空 Native 拒绝、直接 isPublished 恢复须封存。zstd 多帧验证初次失败后修复；源测试用例显式空 seed 自动加 end-seed 导致 fixture 失败，改用 undefined seed，不改业务边界。

最终组合命令（只跑相关文件）：

```sh
R=$(cat /private/tmp/dsh-v30-transaction-runtime-path)
DSH_BOOT_MODULE="$R/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js" \
node '/Users/xlibj/Documents/DSH Tavern/bin/test-tavern.mjs' \
 '/Users/xlibj/Documents/DSH Tavern/tests/mobile-conversation-fork-publication.test.mjs' \
 '/Users/xlibj/Documents/DSH Tavern/tests/mobile-conversation-fork-transaction.test.mjs' \
 '/Users/xlibj/Documents/DSH Tavern/tests/mobile-conversation-fork-preparation.test.mjs' \
 '/Users/xlibj/Documents/DSH Tavern/tests/mobile-fork-boundary.test.mjs' \
 '/Users/xlibj/Documents/DSH Tavern/tests/mobile-fork-rpc.test.mjs'
```

最终五文件组合 **51/51 通过、0失败、0跳过**（含新增模块21条及只读运行的真实 HTTP/Jsonl 接线用例）；源/测试语法检查通过。日志 `/private/tmp/dsh-v30-publication-final.log`。主代理 RPC 文件仅只读运行；成绩依运行当时工作区版本，不代表主代理后续并行编辑也已验证。

## 明确保留边界

- 单发布器/profile；宿主负责全部源写入准入及未完成目标的 admission/visibility，isActive 须覆盖实际所有 Native 写者。不是跨进程/恶意文件替换的无条件原子协议。
- 回调 IO 拒绝模拟持久边界，不是所有 OS 指令点 SIGKILL/断电/磁盘满矩阵；未回执部分保持人工检查状态。
- 模块自身未实现 RPC、设备、HAP、CDN 或发布流程，生产 RPC/visibility 由主代理接线；未以历史设备数据代替本轮验收。
- 未读取密钥、提交、推送、访问设备或处理未知归档。无全量测试。
