# Progress

## 2026-10-27

- 用户批准执行 v26 计划。
- 已分派 Maxwell（候选）、Copernicus（Guide/偏好/备份）、Linnaeus（统计 UI）并行实施；主线程负责集成、审查、提交与构建。
- 相关基线75项中71过、4失败；4项均为本机 Playwright Chromium 可执行缺失，不是业务回归。保留 /private/tmp/v26-baseline.log，后续用系统 Chrome 显式路径复跑。

## 2026-10-27（收尾）

- 集成阶段：新增 `tests/mobile-guidance-browser.test.mjs`（13 用例），直接渲染手机长期偏好页与 Guide 库页，底层接真实 `mobile-guidance` 领域服务的内存实例，走 HTTP 边界与 `{ok:true,...}` 封包；覆盖新建/直接编辑/默认选择/本局快照/显式更新、访谈问答草案确认、响应丢失按原身份查询恢复、跨类型拦截、同类型不同内容拦截。
- 该浏览器测试暴露并修复两个真实缺陷：
  1. 手机写请求身份使用 `crypto.randomUUID`，非安全上下文（http 页面）下不存在，会导致所有 Guide/偏好写操作直接失败；已改为带回退的 `tavernRequestId`。
  2. 挂起恢复按 kind 比较，同类型不同内容（如不同名称的新建）会冒用上一次结果；已重构为统一计划 + 意图比较（忽略随写入推进的版本字段），不同意图显式报“已查询上次操作”。
- 只读复审（Pasteur）结论 4 项：P2×2、P3×2，全部处置：同类型意图比较（上）；Guide 访谈 UI 入口（Guide 库手机页新增受限 AI 访谈，确认后存为新方案）；本局偏好引用已删档案时显示“库中已不可用”占位；草案确认前展示 summary。
- 手机默认偏好 select 的 label 未关联控件（可及性缺陷），已改为包裹式关联。
- 收尾回归：相关 155 项 153 过 0 失败（2 项浏览器门控），门控补跑统计 3/3（320/360/393/480 横竖屏、放大字体、长 token）；`mobile-layout-browser` 因当前环境缺少 `@deepseek-ai/dsh-client-ui-dockkit`（node_modules 事故后未恢复）无法加载，记录为环境受阻，不用扩大超时或跳过掩盖。
- 日志：/private/tmp/v26-focused-final2.log、/private/tmp/v26-browser-gated-final2.log、/private/tmp/v26-guidance-browser-final.log。
- 尚未完成：分功能本地提交、v26 构建、真机安装与验收（升级≤180秒、5 次冷启动≤60秒、正常库人工回归）。

## 2026-10-27 同机覆盖安装

- 用户明确允许提交和安装；本地文档/构建清单提交 db36151d。
- v26 verify-app 成功，公开证书链与 v25 相同；同签名覆盖安装成功，首次安装时间不变。
- 升级就绪 61.694 秒；五次冷启动 22.332 / 21.692 / 20.918 / 22.415 / 22.956 秒，PASS。
- HAP 已保存在 output/harmonyos-toolchain/guidance-v26/；手机功能人工确认与既有断网隔离/选择器门槛仍待完成。
