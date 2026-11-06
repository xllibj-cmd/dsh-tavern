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

# 接续入口

产品源码：`0361dad9`；当前分支`codex/harmonyos-native-probe`。先读本目录ACCEPTANCE.md、PROGRESS.md和OPERATOR-GUIDE.md，不依靠历史消息宣称真机通过。

## 已就绪

当前已同机覆盖安装v37；不是仍停留v36。固定隔离管理/删除/响应丢失/强停恢复通过，正常升级通过；五次冷启第1次超时，诊断与正常库人工确认尚待。

- HAP绝对路径：`/Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v37/dsh-tavern-0361dad9-v37-signed.hap`
- SHA-256：`f46a079d9f8840d6cdf7432b9e55a524d64a5bdd370813995a21a56d6ed94669`
- 运行时：`dsh-tavern-runtime-v37-a4e4ef75`
- 公共证书链哈希：`3a2ce5ecda42075b6caa19d52341c72e3b76ec3972752b7ade6fec97eb92b4b8`，与v35/v36一致。
- 本机211项相关测试已通过；源码和构建证据见同目录ARTIFACT.json以及仓库脱敏汇总。

## 待用户动作

1. 最新HDC为空、Mac USB无华为节点。已请求用户重新插拔/换USB口或线、允许调试并解锁。先核对同一设备在线，不重复安装或清数据。
2. 获准的旧未知隔离标记已移除；响应丢失新测试身份已由应用正常查询确认。不要再清理任何存储。

## 接续验证

- 当前最后启动的是正常库（origin9230），不是隔离库。正常库只做保留性回归，不自动发送消息或删卡。
- 本轮隔离管理/删除/丢响应/重启回执均已通过，测试卡已删除；第3卡的1局历史按约保留，原有3局合成历史保留。**不要重放任何隔离创建、管理或删除脚本。**
- 重连后先运行`/private/tmp/v37-read-failed-boot.mjs`读取匹配失败身份的允许指标。它先验证同一设备，再核对具体目录/身份，不修改数据。临时脚本若已清理，按下述身份和固定host目录规则重建只读采集，不直接跳过诊断。
- 查明第一次正常冷启未取得就绪回执的原因，保持60秒门槛；需要基线对照时维持同条件且不擅自回退正常库。保留所有失败记录，重新完成连续5次，再请用户核对旧卡/世界书/历史/草稿/原分组和全屏/旋转/键盘/诊断返回。
- 任一必验项缺失不标完成；旧v32故障矩阵独立保留。仅本地提交，不推送、不读密钥、不动未知载荷归档。

## 本机测试锚点

旧v30临时SDK已被跨日清理，不复用其路径。当前测试可用仓库`node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`，须先复核版本0.1.5-rc.2。使用DevEco Node24及项目定向测试包装器，独立合成库，避免默认已安装DSH0.2版本混入。Chrome相关结果依赖本机已安装Chrome；不用全量测试掩盖或跳过失败。

隔离证据见交付目录`isolated-ui-management.json`、`isolated-ui-delete.json`、`isolated-response-loss.json`、`isolated-post-restart-query.json`，均已通过。批准标记清理也已完成。对应旧操作脚本不可重放。

## 最新进度覆盖前述待测列表

- **不要再重放隔离管理/删除/故障脚本**：均已通过，原合成卡已删除；保留历史验证完毕。
- 当前位于正常库，v37升级52.648秒已过。第一次5冷尝试只有1个失败样本（60.391秒），保存在daily-v37/normal-five-cold-starts-failed-first-attempt.json，不能覆盖。
- 最新失败coldStartId：`ae47f9c4-ef9b-4365-9f8f-2419dacaf7b0`；当时指标目录曾列为`data/storage/el2/base/haps/entry/files/host-1793835309125`。重连后先只读该目录的boot-metrics.json并核对coldStartId，必要时枚举最近允许的host目录，不假定最新目录就是失败轮。离线错误文本绝不当路径拼入命令。
- 需要区分：全量校验耗时、Node/Connection/前端业务回执、锁屏、USB采样中断。不能将后续USB消失直接解释为先前超时原因；不提高60秒门槛或跳过。
- 已准备正常库脚本`/private/tmp/dsh-v37-normal-five.mjs`，遇一轮失败立即停止；先诊断、保留旧样本，再决定全新5次。正常升级无需无故重跑；不发模型请求。
- 所有启动与恢复门槛通过后，再请用户核对旧卡、世界书、历史、草稿、原分组、全屏/旋转/键盘/诊断返回，随后更新完成状态。没有该人工确认不标完成。
