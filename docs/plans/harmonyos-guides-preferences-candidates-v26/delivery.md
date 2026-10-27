# v26 交付与验收记录（进行中）

代码基线：`ba474036`；构建与交付记录提交：`db36151d`。本次已同签名覆盖安装 v26。
本文件区分「本机自动化已验证」「同机隔离已验证」「正常库人工已验证」「尚未验证」，不把本机结果表述为真机结果。

## 已交付功能（本机自动化验证）

### 1. 候选刷新隔离与候选要求
- 手机候选生成改为一次性原生会话；上一批候选不再进入后续模型上下文；桌面持久候选行为不变。
- 权威剧情/配置变化时结果标记过期，不覆盖现有候选、不自动重跑。
- 首次与重新生成统一候选要求表单；停止/失败保留要求草稿；选中候选只填入草稿不发送。
- 证据：`tests/candidate-refresh-native.test.mjs`（19 用例）、`tests/candidate-submit-browser.test.mjs`（4 用例）。

### 2. 手机 Guide 与长期偏好
- 新增 `getMobileGuidance` / `submitMobileGuidance` / `queryMobileGuidance` / `readMobileGuidanceInterview` 手机 RPC 与 `mobile-guidance` 领域服务：本局 Guide 增删载、Guide 库 CRUD、多偏好管理、默认偏好、本局快照启停/显式更新。
- 受限 AI 访谈（偏好与 Guide 两种用途）：每轮至多 3 问，支持跳过/暂停/继续/草案；草案仅经用户显式确认保存；访谈模型无保存类工具。
- 写操作全部走稳定 requestId + 目标版本 + 持久回执；响应丢失按原身份查询；不同意图（含同类型不同内容）显式拦截。
- 客户端修复：非安全上下文请求身份回退（`tavernRequestId`）；意图级挂起恢复比较；本局偏好档案被删时显示占位；草案确认前展示摘要；默认偏好 label 关联。
- 证据：`tests/mobile-guidance.test.mjs`、`tests/mobile-guidance-client.test.mjs`、`tests/mobile-guidance-browser.test.mjs`（13 用例，真实领域服务 + HTTP 边界 + 真实 UI）、`tests/mobile-capabilities-rpc.test.mjs`。

### 3. 单局可恢复备份 v2
- 备份携带 current 与全部 revision 的本局 Guide、偏好启用状态与实际注入文本；排除全局库、访谈原始答卷、请求身份与凭据。
- `mobileProjection` 元数据升 v2；v1 存档仍可读；v25 读到 v2 显式拒绝而非静默丢字段；导入为存档快照，不绑定本地偏好。
- 证据：`tests/mobile-game-save.test.mjs`（含 v1/v2 兼容与 Guide/偏好快照往返）。

### 4. 底部统计可读性
- `dsh-web-mobile` 受管补丁：11px 字符、8px 组距、约 28px 单行高度、横向滚动；正文与输入字号不变。
- 证据：`tests/harmonyos-mobile-stats.test.mjs`（构建断言 + 320/360/393/480 横竖屏、放大字体、长 token 浏览器布局 3/3）。

## 测试与审查记录

- 相关套件历史运行：155 项，153 过 0 失败，2 项浏览器门控跳过。单独补跑统计 3/3；另一项移动布局测试因缺依赖未通过，不计为全绿。日志 `/private/tmp/v26-focused-final2.log`、`/private/tmp/v26-browser-gated-final2.log`。
- 只读集成复审：4 项发现（P2×2、P3×2），全部修复并由新增浏览器测试钉住。
- 环境受阻：`tests/mobile-layout-browser.test.mjs` 需 `@deepseek-ai/dsh-client-ui-dockkit`，当前 node_modules 缺失；未用跳过或放水处理，留待环境恢复后补跑。

## 尚未验证（不得宣称）

- [x] 分功能本地提交已完成；文档与构建序号记录为 `db36151d`。
- [x] v26 构建（运行时序号 26）、签名与校验通过。
  - HAP：`/Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/guidance-v26/dsh-tavern-ba474036-v26-signed.hap`（188,780,978 字节）
  - SHA-256：`7b9784ca2959226b9470b3d51bc67bd6a3546c711068f46708de5a02ec13be44`
  - 源码版本：`ba474036699aecdbb3cbeb32e5f64a129309fd04`（v26 代码提交）
  - 锁定运行时清单的 `tavernLockSha256` 已随 dsh-web-mobile 补丁哈希更新（`c3790b07ddc0e3714adb51aeb6d1bce71021470519d62187aee87c4fdc798764`），锁文件差异仅为该补丁哈希。
- [ ] 同机隔离：断网首装、安装中强停、候选失败回退、备份导入/恢复。
- [ ] 正常库人工回归：旧卡、世界书、历史、草稿、全屏、旋转、键盘、诊断入口。
- [x] 升级业务就绪 61.694 秒；连续 5 次冷启动 22.332 / 21.692 / 20.918 / 22.415 / 22.956 秒，均 ≤60 秒（沿用每次全量校验）。
- [ ] 手机端 Guide/偏好/访谈/候选刷新/统计栏人工确认。

## 本次同机安装

- 签名工具 verify-app 成功；公开证书链 SHA-256 与 v25 完全一致。
- HDC install -r 成功；包名不变，首次安装时间未变，更新时间变化；未卸载、未清数据。
- 升级首次业务就绪：61.694 秒，符合 ≤180 秒。验收脚本的一次运行不满足“五次冷启动”条件，其 NOT PASSED 总结不代表本次升级失败。
- 五次冷启动另行记录，手机功能人工验收仍待确认。

- 五次冷启动验收 PASS：22.332 / 21.692 / 20.918 / 22.415 / 22.956 秒；各次 coldStartId、bootId 和进程重启均独立匹配。
- 脱敏证据：`docs/verification/harmonyos-guidance-v26-device-install.json`。本轮不据此宣称手机功能及整阶段完成。
