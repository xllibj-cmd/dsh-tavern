# v36 人物卡管理与删除：实施状态

基线：v35 / `50547468`。本轮目标为手机人物卡搜索、分组、收藏、批量移动、文件重命名、单卡及串行批量删除。保留桌面 RPC；手机仅使用专用持久事务链路。

## 当前状态（2026-11-04，未验收）

- 已有领域、资源事务和宿主只读/提交/查询接线的分功能提交；UI 仍在工作区完善。
- 本轮继续补充：空分组合法性、原型链请求身份拒绝、无效果证明的查询不得执行副作用、组织状态相似不得猜测成功、同路径重新导入保护。
- 正在补齐：组织原子效果证明、重命名/删除文件事务证明、投影恢复与关联会话所有权检查，以及真实领域接线的浏览器用例。
- 前一轮相关组合测试有两项旧格式 Chat 测试失败，正在同条件基线核验；未按历史故障跳过或扩大超时。
- 尚未构建、安装或验收 v36。v35 历史成绩不作为本轮结果。

## 数据与验收边界

- 不读取模型密钥，不推送，不卸载/清数据，不自动发送模型消息。
- 保留未知未跟踪载荷归档；不把它们当成本轮构建输入。
- 手机破坏性管理验收仅限固定隔离库的合成卡和合成会话；正常库只做保留性回归。
- 尚待：故障边界测试、手机管理/删除、正常库人工确认、新签名包升级 ≤180 秒及五次全量校验冷启动各 ≤60 秒。
- 任一必验项缺失均不标记整阶段完成。

## 构建与安装增量

- 定向自动化：领域/资源持久化62/62，手机UI及适配器37/37，锁定SDK宿主及准入31/31。所有这些均是本机证据。
- 双轴审查修复：无证明查询、planned请求终态、完整历史集合容量提示、原生删除队列必须晚于Chat删除提交。重复摘要实现为非阻塞维护观察，不凭此扩展重构。
- 源码 `10fc966c50b232a075f6abfbf6a314bcfb78f2c3`，运行时 `dsh-tavern-runtime-v36-35f4c332`；构建、引导/字节码及精确载荷白名单通过。SDK verify-app通过，公开证书链SHA-256与v35完全一致，不读取私钥。
- HAP `output/harmonyos-toolchain/daily-v36/dsh-tavern-10fc966c-v36-signed.hap`；SHA-256 `0c4ec811d44b87bf50175d3b95a7c77d699cc3ebf13ccb55d83ecd28b528aae8`。
- 用户重连手机后同签名覆盖安装成功，日志 `/private/tmp/v36-cover-install.log`。目前先启动固定隔离库，不把旧版测试或正常库中的任何内容当成本轮删除测试资料。

## v36 真机失败，不作为最终交付验收

固定隔离库首启56.163秒，全量校验4.699秒，v36 confirmed。合成卡的真实RPC分组/收藏/移动/重命名、重复提交查询与通用写接口拒绝通过。用真实手机UI搜索并创建两局仅含开场的合成游玩记录，没有发模型消息。

真实UI删除在“保留游玩记录”确认后返回 `MOBILE_RESOURCE_BUSY`，卡与记录仍在。发现全局准入发生在请求日志之前，与界面轮询竞争时，留下服务端未知的本地待确认身份。停止重发，保存失败证据，修复日志与准入顺序；v36仅中间包，不把这次失败写成删除通过。另补开局选择器保留失败卡行的投影修复2/2通过。下一修复候选递增为v37，所有最终启动成绩需重测。

## 2026-11-05 修复候选与交付边界

- 产品源码 `0361dad9ff12d849248f30d64f0faebf2eafe6c7`；修复轮询竞争之前先持久化身份，writer等待现有reader且阻止新reader抢占；查询与恢复仍仅依据持久证明。
- 严格图恢复：手机prepared意图无物理证明只释放自己的槽位，不发起改名/删除；已提交的物理journal先恢复证明，再从证明路径补投影。路径重用、新局及原生前台准入必须先完成旧图投影，避免重绑替换卡的新Chat。旧桌面无身份恢复保持原行为。
- 删除目标版本绑定用户已确认的预览，仅以本批成功回执推进下一卡版本；未重新获取较新版本绕过确认。开局选择器和库页都显示待确认/失败保留行。
- 最终本机相关测试：领域/文件73、手机UI40、宿主及关联备份/分支98，合计211/211，零跳过。旧41c08e4e路径复用基线用例明确失败，修复后通过。
- 修复候选v37构建、引导/字节码、精确载荷白名单、SDK独立验签通过。运行时`dsh-tavern-runtime-v37-a4e4ef75`，公开证书链与v35/v36相同。
- HAP `output/harmonyos-toolchain/daily-v37/dsh-tavern-0361dad9-v37-signed.hap`；SHA-256 `f46a079d9f8840d6cdf7432b9e55a524d64a5bdd370813995a21a56d6ed94669`。同目录ARTIFACT.json/SHA256SUMS记录精确来源，不包含签名材料。
- 跨日重查手机离线，v37尚未安装。已请求连接；隔离标记清理等待明确批准。最终包同机删除/故障、正常库人工回归及新五次冷启全部未完成，阶段不标完成，不采用v36中间包首启成绩替代。

## v37同机安装、批准标记清理与删除分支（2026-11-05）

- 用户明确批准仅清理本轮产生的未知隔离标记，并确认重连。重新实测同一设备在线、HAP完整SHA-256一致后，v37同签名覆盖安装成功。
- 固定隔离库v37首启55.956秒（55955.731917ms），verifyMs4555，当前`dsh-tavern-runtime-v37-a4e4ef75` confirmed。不是正常库成绩，更不是五次冷启成绩。
- 原请求身份、类型、目标合成卡路径均逐项匹配，服务端查询仍未知，卡仍在；仅移除获准的一个localStorage键。同步比较其他键集合不变。不清应用数据、不移除服务端执行身份、不动其他请求。
- 真实手机UI对原第3、第4张合成卡的双层确认通过：第3张删卡保留唯一开场历史；第4张连同已确认的唯一开场历史删除。原v36失败保留作失败证据，v37新增分项结果，不覆盖历史失败。
- 打开隔离卡库准备验证剩余两张合成卡的管理时，CDP列表端点超时；该脚本步骤为空，未执行写操作。诊断确认HDC在线、进程仍在，但系统aa start返回10106102锁屏错误。没有关闭开发者模式或绕过锁屏，已请用户再次解锁。
- 当前仍待：其余管理/批删、同机故障与重启恢复、正常库人工回归、正常升级与五次含全量校验冷启。应用仍停留固定隔离库，阶段未完成。

## 解锁后隔离闭环、正常升级与一次冷启失败（2026-11-05）

- 用户再次解锁后，先核对当前实际页面；剩余两张本轮合成卡通过真实UI：搜索、收藏、分组创建/分配、文件改名保留组织信息、分组改名/删除、两卡批移、两卡批删。其他隔离卡的路径/内容摘要/组织信息前后相同。
- 新建一张唯一响应丢失合成卡，CDP仅拦截其`submitMobileResourceEdit`已提交成功的响应并主动丢弃。保留原身份与选中行；再次点击原项只观察到2次查询、0次新提交，同一回执完成。测试脚本第一次点击发生在按钮重绘前，未找到按钮（无第二次写操作）；保留该脚本失败，观察实际页面后等待稳定按钮再完成原身份查询，不重跑创建/删除。
- 完整强停重开隔离宿主34.680秒、全量校验19.218秒；重启后查询同一回执完成，删卡未重现，保留历史仍1局、同删历史仍0局，原有3局合成历史保留，已确认outbox未重现。没有模型调用。
- 回正常库v37升级至业务就绪52.648秒（52647.504625ms）、verifyMs4154、v37 confirmed、上一成功版本v35保留。未自动写卡/剧情或读取模型密钥。
- 随后的连续五次冷启尝试在第1次超时：60.391秒，没有匹配就绪回执，立即停止，不继续凑样本。失败文件保留为`normal-five-cold-starts-failed-first-attempt.json`，原预算仍60秒。不能把正常升级或隔离成绩替代五次正常冷启。
- 之后HDC逐步丢失；当前新查HDC为空，Mac IOUSB也无华为节点。读取失败指标前路径保护正确拒绝了非路径的离线返回。没有放宽路径保护、没有扩大超时。**尚不能证明这次冷启超时由断连导致，也不能直接归为应用故障或历史问题。**已请求用户重新插拔/换USB口或数据线并解锁；恢复后先读取该coldStartId的原始允许指标，再诊断/复测。
- 仍未完成：本次冷启动失败诊断与连续5次达标、正常库人工保留性确认。阶段保持未完成，之前v32等独立故障矩阵不因本轮替代验收。

## 2026-11-06 重连后核验真实超时

- 已重新核对同一设备在线，只读取得失败coldStartId匹配指标；保存normal-cold-failure-metrics.json。该轮最终86.770秒业务就绪，插件阶段79.469秒、全量校验3.609秒。原60.391秒采样超时是真实门槛失败，不归因于后续USB断连，不撤销失败。
- 插件阶段内具体慢点仍未定位，不能宣称修复；先不改包/源码/手机设置，保持60秒门槛复测，逐轮保存bootId、冷启身份、阶段耗时和全量校验。最终五次及正常库人工确认尚待。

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
