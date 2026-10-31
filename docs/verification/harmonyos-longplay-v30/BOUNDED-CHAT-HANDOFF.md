# v30 普通聊天窗口与显式迁移：独立子任务交接

日期：2026-10-31。本文件只描述本机独立 SDK/组件验证，不是整阶段、真机性能或冷启动验收。

## 修改范围

- `tavern-plugin/lib/domain/mobile-chat-window.js`：末40个原始 SDK nodeKey；导航仅保留窗口内已加载锚点，原对象、turn、seq、操作目标不重编号。
- `tavern-plugin/lib/domain/mobile-chat-window-client.js`：锁定现有 SDK ChatView 的源码变换，在 ChatNodeList 挂载前裁剪，而不是全量 mount 后隐藏正文；手机禁用“加载更早”和窗口外导航。源码漂移报错、重复变换幂等。桌面不启用；手机元数据尚未到达时也先限制窗口，避免全量首帧，已知卡片工作台不启用。
- 同 domain 的 `installMobileChatWindowClientModules(registry)`：仅内存替换 SDK 客户端 registry 的 bundle，重算 revision/清单/不可变URL；订阅 graph/HMR 后重新变换；返回卸载函数，不改 SDK 文件。依赖锁定 SDK 的 registry 内部字段，升级须重跑相关测试。
- `tavern-plugin/lib/domain/mobile-chat-opening-window.js`：`createMobileChatOpeningWindow({links,persistence})` 返回只读 reader；先查 native 版本，再固定读取末40条存储消息，忽略 historyFrom，校验 ownership 与读取期间版本。旧格式抛 `MOBILE_HISTORY_MIGRATION_REQUIRED`，不回退全量、不迁移。SDK 节点与存储消息（含 helper）不是同一计数，不承诺显示20个完整剧情轮。
- `tavern-plugin/src/client/runtime/host-artifacts.js`：手机窗口启用状态与订阅桥；只影响 presentation，不改 Session。
- `tavern-plugin/src/client/main.js` / `features/assistant-renderer.js`：手机滚动不再扩窗或安装历史自动扩窗 observer；没有投影的较早轮提示转历史阅读，不无限显示“读取中”。
- `features/storage-migration.js`：提取原存档状态组件供状态栏与阅读面板复用；只查询/轮询状态，显式确认后调用已有 migrateStorage；说明耗时、旧文件与历史版本保留、新进度只写新格式。取消、切换会话、卸载时迟到确认不迁移；失败重试重新确认。
- `features/mobile-history.js`：明确窗口说明，旧格式错误内提供上述迁移入口，迁移后用户显式刷新阅读。
- `features/play-controls.js`：共享迁移组件与历史面板接入；另按主代理契约接入 MobileFork。
- `main.js` 已 include 主代理维护的 `features/mobile-fork.js`，`play-controls.js` RPC适配 `createMobileForkComponent(React,(method,args)=>rpc(method,args,args.sessionId))`；Harmony-only 与历史阅读并列 render，传 sessionId，不传 onCreated。未编辑该组件。
- `tavern-plugin/lib/client.js` 仅运行原 `bin/build-tavern-client.mjs` 生成；未直接编辑。未改构建脚本。

## 主代理必须接线（index.js 专属，子任务未编辑）

1. 引入 `installMobileChatWindowClientModules`，只在 mobileBasic 下通过已有生命周期安装：

   ```js
   ctx.inject(['clientModules'], child => child.effect(() =>
     installMobileChatWindowClientModules(child.get('clientModules'))))
   ```

   必须在客户端 boot 清单交付之前启用。该适配更新 registry 快照及revision，不是把源码偷偷换在旧缓存URL之后。没有此宿主接线，源码桥与单条消息 renderer 本身不能消除 SDK 的全量组件挂载。

2. 用 `createMobileChatOpeningWindow({links:readSessionMap,persistence:chatPersistence})` 创建 reader。在手机 `readOpeningWindow` / `presentStory` 选择它并交给现有 `projectOpeningWindow`，保留 `from + index` 绝对 helper message_id 与原 turn。不要拿 partial Chat 作为写入基线。
3. 手机 getSession 请求强制走 bounded opening response，不接受 fullView/historyFrom 扩展；旧格式错误不得吞掉后返回全量 session view。也须检查 reader 之前的 getSession/reconcile/移动准入守卫，不能在这里先调用 chatForSession 全量读取，随后才进入 bounded reader。
4. `getStorageMigration` 的移动准入需走头部/元数据，避免现有通用 `assertMobileChat(await chatForSession(...))` 在查询迁移状态时先全量读旧档。迁移的全量转换只允许在用户确认后启动的 migrateStorage 内发生；仍由原服务负责锁、空闲检查、原子切换、保留旧文件。
5. 在实际宿主集成后补完整 HTTP/UI 路径验证；独立 SDK registry/DOM fixture 结果不能当已接线或真机性能通过。

无需新增 RPC。旧 RPC 为 getStorageMigration / migrateStorage；历史分页 RPC 保持不变。

## 测试与边界

独立 SDK root 只由 `/private/tmp/dsh-v30-transaction-runtime-path` 读取；所有 native 存档夹具均新建于临时目录，不读取用户库/密钥，不操作设备。

相关集合：

```sh
PLAYWRIGHT_CHROMIUM_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
DSH_BOOT_MODULE="$(cat /private/tmp/dsh-v30-transaction-runtime-path)/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js" \
node bin/test-tavern.mjs \
 tests/mobile-chat-opening-window.test.mjs tests/mobile-chat-window.test.mjs \
 tests/mobile-chat-window-browser.test.mjs tests/mobile-storage-migration-browser.test.mjs \
 tests/mobile-history-reader.test.mjs tests/mobile-history-storage.test.mjs \
 tests/mobile-history-browser.test.mjs tests/conversation-migration-job.test.mjs \
 tests/tavern-client-build.test.mjs
node bin/build-tavern-client.mjs --check
```

执行结果：上述相关集合 **25/25 通过，0 skipped**；生成脚本 build 与 --check 均通过。测试集合墙钟约5.1秒不是300轮热打开性能数据。

覆盖：300轮原生存档末40条、短局、旧格式预检拒绝、绝对轮次/身份、真实SDK选择前缀与节点列表的390px DOM、追加/回退固定40节点、桌面不启用、registry不可变URL/卸载、迁移取消/失败/再确认/迟到确认、历史分页/搜索/记位/纯文本与完整生成脚本解析。

不包含：已接线完整手机宿主 E2E、300轮5次热打开≤5秒、任何真机/签名/HAP/冷启动/升级/模型请求验收；不勾选 v30 整阶段门槛。未提交、推送、修改分支 domain/图标/构建脚本、读取未知归档。

主接线更新：9f0ddb0c已安装上述SDK内存适配器和服务端固定尾窗口，普通读避开全文guard；600消息全局操作计数、继承只读按钮及精确metadata字段经HTTP回归修复。上文“主代理必须接线”是子任务交接时状态，不代表当前仍未接入。详情见RUNTIME-INTEGRATION.md；设备性能仍待验。
