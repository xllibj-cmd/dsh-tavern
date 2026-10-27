# Findings

- 手机 `harmonyos-basic` RPC allowlist 目前只开放 `getUserPreferenceProfile`，Guide 与偏好写入 RPC 均被拒绝。
- Guide 领域和库已存在；Guide 通过 `context-planner` 进入候选与正文上下文。
- 长期偏好已有多方案、草案/确认和本局快照领域逻辑；原版 AI 建立入口依赖卡片工作台工具，手机未开放。
- 候选生成复用 timeline participant / persistent background Session；连续刷新可能把上一批候选保留在共享上下文。
- 候选要求面板只在内存 ready panel 存在时出现，重启后不可达。
- 手机统计样式来自 `dsh-web-mobile` stats-line 补丁；当前 12px、12px 组距、28px 单行横滑。
- v25 备份已保留展示标记和轮次引用，但未收集 Guide 与偏好快照。

## 集成复审补充（2026-10-27）

- `crypto.randomUUID` 仅安全上下文可用；手机页面若以非安全 http 提供，所有依赖它的持久写身份会整体失败。客户端所有请求身份生成必须走带回退的 `tavernRequestId`。
- 手机挂起恢复原按 kind 比较，同类型不同参数会返回上一次结果；现按"意图"（kind+scope+payload，忽略 profilesVersion/libraryVersion/target.version 等随写入推进的字段）比较，不同意图显式提示核对后重试。
- 手机默认偏好 select 的 label 与控件是兄弟节点，屏幕阅读器/自动化都无法关联；改为包裹式 label 后浏览器 getByLabel 可用。
- Guide 访谈（purpose=guide）服务端已支持但手机无入口；现在 Guide 库手机页提供同协议受限访谈，草案 {name,guides} 经用户确认后保存为新方案，不自动加载到本局。
- 本局偏好引用的档案被全局删除时，手机本局 select 显示"当前长期偏好（库中已不可用）"占位，与桌面行为一致，不再静默显示为空。
- `tests/fixtures/mobile-layout-browser.mjs` 依赖 `@deepseek-ai/dsh-client-ui-dockkit`；当前仓库与锁定运行时 node_modules 均无此包（node_modules 事故后未恢复），该浏览器布局用例记录为环境受阻，统计布局由 `tests/harmonyos-mobile-stats.test.mjs` 的构建+浏览器布局用例覆盖。
