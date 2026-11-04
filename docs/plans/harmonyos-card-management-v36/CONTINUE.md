# 接续入口

产品源码：`0361dad9`；当前分支`codex/harmonyos-native-probe`。先读本目录ACCEPTANCE.md、PROGRESS.md和OPERATOR-GUIDE.md，不依靠历史消息宣称真机通过。

## 已就绪

最终待验候选为v37，不是已安装的中间包v36。

- HAP绝对路径：`/Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v37/dsh-tavern-0361dad9-v37-signed.hap`
- SHA-256：`f46a079d9f8840d6cdf7432b9e55a524d64a5bdd370813995a21a56d6ed94669`
- 运行时：`dsh-tavern-runtime-v37-a4e4ef75`
- 公共证书链哈希：`3a2ce5ecda42075b6caa19d52341c72e3b76ec3972752b7ade6fec97eb92b4b8`，与v35/v36一致。
- 本机211项相关测试已通过；源码和构建证据见同目录ARTIFACT.json以及仓库脱敏汇总。

## 待用户动作

1. 手机已离线；需要同一手机USB连接、调试许可、解锁亮屏。重新核验设备，覆盖安装v37；不卸载或清数据。
2. 本轮v36仅隔离库创建的未知outbox标记，已请求只清理该条，尚未批准。身份`mobile-resource-d5b8ead9-d56a-41f1-a159-a9fe39f5e10a`；只处理这个身份，不清其他记录/应用数据。没有批准时保留，不通过换origin、清全库或重发规避。

## 接续验证

- 先在`reliability-v1`隔离库启动，固定origin9231。此前四张本轮合成卡和两局仅开场会话仍在；正常库origin9230不要自动删除或编辑。
- 私有测试脚本`/private/tmp/v36-device-*.mjs`与fixture可能随临时目录清理消失；先核对文件、设备和当前页面，不盲目重放整段动作。旧UI删除脚本已失败，必须先观察卡、对话、请求状态再决定下一步。
- 完成最终包真实UI的分组/收藏/移动/改名/单删/批删及保留/同删历史，查询恢复/强停复测，记录明确分项证据。模型不需要调用。
- 回正常库，仅做保留性检查；重新测升级≤180秒和五次含全量校验冷启动各≤60秒。用户确认旧卡、世界书、历史、草稿、分组、全屏、旋转、键盘、诊断返回后再更新结果。
- 任何必验项缺失均不标完成。仅本地分功能提交，不推送；不读取模型密钥/私钥，不动未知的额外载荷归档。

## 本机测试锚点

旧v30临时SDK已被跨日清理，不复用其路径。当前测试可用仓库`node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`，须先复核版本0.1.5-rc.2。使用DevEco Node24及项目定向测试包装器，独立合成库，避免默认已安装DSH0.2版本混入。Chrome相关结果依赖本机已安装Chrome；不用全量测试掩盖或跳过失败。
