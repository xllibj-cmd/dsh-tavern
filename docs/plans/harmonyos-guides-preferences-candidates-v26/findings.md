# Findings

- 手机 `harmonyos-basic` RPC allowlist 目前只开放 `getUserPreferenceProfile`，Guide 与偏好写入 RPC 均被拒绝。
- Guide 领域和库已存在；Guide 通过 `context-planner` 进入候选与正文上下文。
- 长期偏好已有多方案、草案/确认和本局快照领域逻辑；原版 AI 建立入口依赖卡片工作台工具，手机未开放。
- 候选生成复用 timeline participant / persistent background Session；连续刷新可能把上一批候选保留在共享上下文。
- 候选要求面板只在内存 ready panel 存在时出现，重启后不可达。
- 手机统计样式来自 `dsh-web-mobile` stats-line 补丁；当前 12px、12px 组距、28px 单行横滑。
- v25 备份已保留展示标记和轮次引用，但未收集 Guide 与偏好快照。
