# v37 card-management stage completed - 2026-11-06

User confirmed preservation of old cards, worldbooks, history, draft and existing
groups, plus fullscreen, rotation, keyboard and diagnostics return.
All mandatory checks for this card-management stage are now recorded as passed:
211 related local tests, same-device isolated management/deletion/recovery,
normal upgrade 52.648s, and five consecutive full-integrity cold starts
34.617 / 27.712 / 27.516 / 28.664 / 27.882s.
Product source: 0361dad9ff12d849248f30d64f0faebf2eafe6c7; installed signed v37.

The original 86.770s late-ready failure remains retained. Its plugin-stage
root cause remains unproven; completion does not claim that intermittent
slowdown was fixed. No old failure evidence is removed or reclassified.
Old independent v32 fault-matrix work remains incomplete and outside this closure.
No push, data clearing, uninstall, secrets access or automatic model calls.
App remains in normal library. Do not replay destructive isolated test scripts.
The records below are historical; this completion entry supersedes pending states.

---

## Latest verified state - 2026-11-06 (supersedes historical pending items below)

Same installed v37 / product source 0361dad9. Normal upgrade: 52.648s.
Five consecutive normal cold starts: 34.617 / 27.712 / 27.516 / 28.664 / 27.882s.
Each passed fresh process and matched bootId/coldStartId checks, v37 confirmed,
and full code verification (17456 / 12075 / 11550 / 12223 / 13430ms).
Evidence: daily-v37/normal-five-cold-starts-attempt-2-passed.json.

The first failed attempt is retained. Matching persisted metrics show actual
business readiness at 86.770s, with plugins stage 79.469s and verification 3.609s.
It is a real over-budget start, not dismissed as a later USB disconnection.
The internal plugin-stage root cause remains unproven; the unchanged-code
repeat did not reproduce it. No performance fix is claimed.

Only final normal-library HUMAN preservation confirmation is pending (asked).
App remains in normal library; do not repeat destructive isolated test scripts.
Keep stageComplete=false until user confirms old cards, worldbooks, history,
draft, groups, fullscreen, rotation, keyboard and diagnostics return.
No push, uninstall, data clearing, keys or automatic model calls.
Old independent v32 failure matrix remains incomplete, not superseded here.

---

# 人物卡管理迁移验收（原计划 v36，修复候选 v37）

当前：**未完成。v36中间包已安装且发现真实界面问题；v37已构建验签并同机覆盖安装，验收进行中。**
基线v35 / `50547468`；更新日期2026-11-05。

| 项目 | 当前证据与状态 |
| --- | --- |
| 领域、持久请求、真实文件/组织状态与资源图回归 | 本机73/73、零跳过；`/private/tmp/v37-domain-final.log` |
| 浏览器手机流程、响应丢失、批量部分失败、预览CAS、失败行保留 | 本机40/40、零跳过；`/private/tmp/v37-ui-final.log`。其中浏览器使用真实领域/资源日志的内存适配器，另含纯呈现调用点回归；不等同磁盘或手机测试 |
| 锁定SDK宿主、准入、关联备份和分支回归 | DSH0.1.5-rc.2、Node24，本机98/98、零跳过；`/private/tmp/v37-host-final-related.log` |
| 删卡后/删记录后中断、原子回执、陈旧目标、原型身份、同路径重建保护 | 已有上述本机测试；不是手机强停测试 |
| prepared图意图无物理证明时不执行；已提交物理journal恢复后仅补投影 | 本机通过；保留桌面旧恢复语义 |
| 路径复用前完成旧图投影，防止重绑替换卡的新会话 | 旧`41c08e4e`最小宿主基线明确失败（Missing expected rejection），修复后上述98项通过；`/private/tmp/v37-guard-baseline-red.log` |
| v37构建、独立验签、精确载荷和字节码 | 已通过；产品源码`0361dad9`，公开证书链与v35/v36相同 |
| v36同机隔离RPC管理 | 分组/收藏/移动/文件改名、幂等与查询、通用写RPC拒绝已过；仅中间包历史 |
| v36真实界面搜索与两局仅开场合成会话 | 已通过，无模型调用；不代表删除分支通过 |
| v36真实UI删除 | 失败：MOBILE_RESOURCE_BUSY先于请求日志，引出未知本地身份；卡与记录未删。已修复本机回归，但v37手机复测待进行 |
| v37同机固定隔离库完整管理/单删/批删、保留/同删历史 | 真实UI搜索/收藏/分组增改删/文件重命名/批移/批删及两种历史策略均通过，其他隔离卡摘要未变 |
| v37同机中断与响应丢失查询恢复 | 已提交响应真实丢失，原身份/选中行保留，重试0新提交/2查询；强停重开后同一回执与历史策略恢复通过 |
| 正常库旧卡/世界书/历史/草稿/既有分组保留性 | 待最终包安装后用户人工确认 |
| v37升级业务就绪≤180秒，五次全量校验冷启动各≤60秒 | 正常升级52.648秒通过；五次尝试第1次60.391秒未取得就绪，未通过。原样本保留，诊断待USB恢复，不扩大预算 |

本机合计211项相关测试通过，不跑全量测试，不扩大超时或跳过掩盖失败。完整脱敏摘要见 `../../verification/harmonyos-card-management-v36-2026-11-05.json`。

## 失败与环境记录

- 初期未分组误拒绝、查询猜测成功、同路径新卡保护、planned状态卡住、预览容量及删除队列顺序均有失败/审查证据，修复后回归通过。
- 两个旧格式Chat夹具在同条件基线复现后，仅修正宿主初始化后写入旧格式而未显式迁移的夹具；不改变产品迁移策略。
- v36真机删除失败保留在交付目录 `daily-v36/isolated-ui-delete-failure.json`。一次手机测试脚本语法错误发生在任何手机操作之前；不计产品失败或通过。
- 跨日后旧`/private/tmp/dsh-v30-transaction-runtime-w0tpu5u4`依赖被清理。复跑先失败于缺模块；改用仓库现存0.1.5 SDK锚点，补齐同锁定运行时的两个纯JS缺依赖，再跑出最终98/98。没有改锁文件或联网升级SDK。
- 一次本地Git提交自动审批超时，检查无提交后获准重试成功；没有删除索引锁或推送。
- 用户已批准只清理指定隔离标记；核对未知请求、卡存在及原身份后，仅该键被移除，其他键集合不变。

## 设备

此前断连历史：用户曾确认重连并覆盖安装v36，之后跨日查询HDC为`[Empty]`，当时v37尚未安装；该历史已由下方最新设备增量更新。没有卸载、清应用数据、读取密钥或自动发送真实模型消息；正常库未被本轮自动化修改。

### 最新设备增量
用户确认连接后，重新核验同一设备并覆盖安装v37成功。隔离首启55.956秒、全量校验4.555秒、v37 confirmed；两种真实UI删除历史策略均通过。之后系统自动锁屏，HDC在线而aa start返回10106102；CDP超时发生在其余管理脚本任何写步骤之前，未当作产品失败。已请用户解锁，未修改开发者模式。正常库和最终五次冷启动仍未验收。

### 最新阻断（不撤销失败）
隔离管理、故障查询和重启闭环已通过，正常升级也通过。连续五次正常冷启的第1次超时后停止；随后新查HDC为空、Mac无华为USB节点，尚未取得该轮匹配指标，不能将超时直接归因断连。恢复USB后先按`ae47f9c4-ef9b-4365-9f8f-2419dacaf7b0`核对旧指标，再诊断并从头复测5次。正常库人工确认尚未进行，阶段未完成。
