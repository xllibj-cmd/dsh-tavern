# 鸿蒙手机原生迁移：本地宿主边界核查

日期：2026-10-21。范围：仅本地静态核查，不联网、不安装依赖、不构建、不运行应用或测试；唯一写入为本文，不提交。

## 结论

**具备分层移植的架构基础，但没有证据证明当前 DSH Tavern 可以直接在鸿蒙手机原生运行。** 前端及部分业务规则可作为复用候选；完整手机端需要可用的 Node 宿主，或重做宿主适配层。不是将现有安装脚本改个平台名称、套一个 WebView 就能完成。

本地 HEAD 为 `1d9a5a83813b67f694c38056f79396b4a6921ade`，提交时间为 2026-10-17 19:44:31 +0000；包版本为 2.7.0（`/Users/xlibj/Documents/DSH Tavern/package.json:1-3`）。**本地 checkout 可能旧于线上**；本地 `origin/main` 也只是已有跟踪快照，本次未 fetch，不能据此判断线上最新版。

## 已证实的边界

| 层次 | 本地证据（绝对路径与行号） | 迁移判断 |
| --- | --- | --- |
| Node 宿主 | `/Users/xlibj/Documents/DSH Tavern/package.json:12-19,91-93`：启动、测试入口依赖 Node，声明 Node >=22.19.0。`/Users/xlibj/Documents/DSH Tavern/bin/cli-runtime.mjs:12-21,36-59`：通过当前 Node 执行 DSH CLI、npm 安装私有依赖并创建命令入口。 | 这不是纯浏览器应用；现有 CLI 安装机制不能等同手机原生宿主。 |
| 平台标记 | `/Users/xlibj/Documents/DSH Tavern/config/dsh-compatibility.json:2-6`：记录适配 DSH、推荐 Desktop 和 DSHA 版本。`/Users/xlibj/Documents/DSH Tavern/bin/service-lifecycle.mjs:46-49,112-113,144-147`：有桌面命令分支和 Android 特判。 | 这些行没有给出鸿蒙手机支持证明；非 win32 分支也不代表任意系统兼容。 |
| Web 前端 | `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/package.json:33-49`：客户端 platform 为 web，并注入 DSH 客户端组件。`/Users/xlibj/Documents/DSH Tavern/tavern-plugin/src/client/main.js:1-13,368-407,810-834`：依赖 window、React、DOM、模块加载器，通过同源 HTTP 或状态流控制通道交互，并要求会话等宿主服务。 | 优先研究保留 Web UI；不是可脱离 DSH 的独立静态网页。需补齐模块加载、会话/工作区、RPC、状态流和资源路径。若改为纯 ArkUI 界面，不能直接复用 React/DOM 组件。 |
| 业务与 DSH 服务 | `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/lib/index.js:1-39,247-274,318-325,4858-4896`：导入多个领域模块，取得 persistence、llm、agents、sessions，注册路由并默认启动服务端卡脚本运行器。 | 卡片、世界书、上下文和状态处理有可抽离候选，但宿主编排并非纯算法；需要保留或重建 DSH 服务契约。只看导入关系，不能保证领域模块全部零修改复用。 |
| 进程与生命周期 | `/Users/xlibj/Documents/DSH Tavern/bin/service-lifecycle.mjs:3-7,173-180,242-257,310-352`：child_process、网络探测、ps/lsof、进程信号、detached 子进程和 PID/日志文件。 | 手机宿主应重新设计启动、停止、前后台切换、任务中断和恢复；不能照搬桌面守护进程。卡脚本执行及隔离也需另行适配。 |
| 存储 | `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/lib/domain/native-conversation-storage.js:1-10,18-27,64-84,481-509,640-667`：Node crypto/path、Buffer、分页/记录存储、版本校验、expectedRevision 提交以及历史保留/压缩。`/Users/xlibj/Documents/DSH Tavern/bin/cli-runtime.mjs:82-114`：迁移配置、凭据、附件等，显式不迁移宿主依赖链接。 | 可保留数据模型和接口语义，但需适配应用沙箱、文件导入导出与凭据存放；必须保留分页、并发版本校验、原子发布及历史保留语义，不能仅换成 localStorage。文件名中的 native 指本项目存储实现，不代表鸿蒙原生支持。 |
| 原生/传递依赖 | `/Users/xlibj/Documents/DSH Tavern/package.json:30-42`、`/Users/xlibj/Documents/DSH Tavern/tavern-plugin/package.json:7-20`：列出 jsdom、DSH、mnemon 等依赖。`/Users/xlibj/Documents/DSH Tavern/bin/runtime-dependencies.mjs:11-21`：依赖检查主要做 require.resolve。 | 包名、可解析性均不能证明目标 ABI 可加载或运行。本次未展开锁文件、node_modules、SQLite/本地扩展或预编译产物；具体原生依赖清单仍待审计，不能声称“全是 JS”或“只重编一个 SQLite 就行”。 |

## 必须分清的两个概念

- **Node-API 不是 Node.js 运行时。** 即使目标 SDK 提供同名原生互操作接口，也不能由此推出具备本项目所需的 Node 模块加载、`node:fs`、`child_process`、网络及线程设施。工程上必须独立验证运行时和依赖，而不是用 Node-API 的存在代替验证。上表中的实际调用就是验收对象；本次没有核查任何鸿蒙 SDK 的具体实现。
- **鸿蒙 PC 支持不等于鸿蒙手机支持。** 配置中的 Desktop 推荐版本也不证明鸿蒙 PC 支持，更不能证明手机支持。PC、手机及 Android 兼容环境需分别核实系统版本、SDK、ABI、权限与应用生命周期。本次没有相应真机或 SDK 证据。

## 卓易通 / Android / proot 线程失败的含义

“Node 线程创建失败”来自用户描述，本次未读取故障日志、复现或定位。若发生在 Node 初始化阶段，它首先阻断现有 Node 宿主路径；改 Tavern 前端通常不会解决这个前置问题。但仅凭描述不能确定是兼容层、资源限制、线程权限、ABI 还是运行时构建问题，也不能推出原生鸿蒙必然可行或必然不可行。proot 路线与原生手机路线的可行性不能互相替代。

## 路线建议与后续门槛（本次不执行）

1. **远程宿主 + 手机 Web 客户端**：复用最多、绕开手机本地 Node 前置故障；仍需处理连接鉴权、资源和状态流。这是远程使用，不是完整本机原生迁移。
2. **原生应用壳 + Web UI + 适配宿主**：优先保留 Web 前端及可抽离规则；宿主实现网络/流式请求、文件与凭据、存储、DSH 会话/Agent 契约和脚本执行。属于实质性移植，功能完整性待逐项证明。
3. **手机内嵌完整 Node**：仅在目标手机证明运行时可启动、线程/网络/文件接口可用、原生依赖可加载及生命周期合规后，才讨论大规模复用现有后端。Node >=22.19.0 是项目声明，不是该方案已可行的证明。

建议首轮验收只覆盖：目标手机宿主启动 → 前端连接 → 一次流式对话 → 存档/重启读取 → 中断与前后台恢复；再扩展卡脚本、插件和历史存档迁移。没有设备、SDK 和依赖实测，暂不给工期或复用百分比。

## 检查清单与未验证项

共读取以下 **10 个仓库文件**的全文或关键片段，未继续展开其导入文件：

1. `/Users/xlibj/Documents/DSH Tavern/AGENTS.md`
2. `/Users/xlibj/Documents/DSH Tavern/package.json`
3. `/Users/xlibj/Documents/DSH Tavern/config/dsh-compatibility.json`
4. `/Users/xlibj/Documents/DSH Tavern/bin/runtime-dependencies.mjs`
5. `/Users/xlibj/Documents/DSH Tavern/bin/cli-runtime.mjs`
6. `/Users/xlibj/Documents/DSH Tavern/bin/service-lifecycle.mjs`
7. `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/package.json`
8. `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/lib/index.js`
9. `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/lib/domain/native-conversation-storage.js`
10. `/Users/xlibj/Documents/DSH Tavern/tavern-plugin/src/client/main.js`

未验证：线上版本、鸿蒙手机 SDK/运行时支持矩阵、实际原生依赖与 ABI、子运行器内部实现、底层分页存储介质、WebView 功能及后台限制。以上结论是本地架构边界判断，不是兼容性测试通过声明。已有未跟踪研究文件保持原样。
