# 接续入口

产品源码：`0361dad9`；当前分支`codex/harmonyos-native-probe`。先读本目录ACCEPTANCE.md、PROGRESS.md和OPERATOR-GUIDE.md，不依靠历史消息宣称真机通过。

## 已就绪

当前已同机覆盖安装v37；不是仍停留v36。固定隔离首启和两个删除分支通过，剩余验收尚待。

- HAP绝对路径：`/Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v37/dsh-tavern-0361dad9-v37-signed.hap`
- SHA-256：`f46a079d9f8840d6cdf7432b9e55a524d64a5bdd370813995a21a56d6ed94669`
- 运行时：`dsh-tavern-runtime-v37-a4e4ef75`
- 公共证书链哈希：`3a2ce5ecda42075b6caa19d52341c72e3b76ec3972752b7ade6fec97eb92b4b8`，与v35/v36一致。
- 本机211项相关测试已通过；源码和构建证据见同目录ARTIFACT.json以及仓库脱敏汇总。

## 待用户动作

1. 手机HDC已在线，但自动锁屏。已请用户再次解锁、保持亮屏，不能关闭开发者模式或绕过锁屏。
2. 用户已批准并完成只清理`mobile-resource-d5b8ead9-d56a-41f1-a159-a9fe39f5e10a`这一条未知隔离标记；其他键不变。不要再次清理任何存储。

## 接续验证

- 先在`reliability-v1`隔离库启动，固定origin9231。本轮第3/第4张合成卡已通过UI删除；第3张的开场历史保留，第4张记录已同删。剩余第1/第2张待管理/批删；正常库origin9230不要自动删除或编辑。
- 私有测试脚本`/private/tmp/v36-device-*.mjs`与fixture可能随临时目录清理消失；先核对文件、设备和当前页面，不盲目重放整段动作。旧UI删除脚本已失败，必须先观察卡、对话、请求状态再决定下一步。
- 完成最终包真实UI的分组/收藏/移动/改名/单删/批删及保留/同删历史，查询恢复/强停复测，记录明确分项证据。模型不需要调用。
- 回正常库，仅做保留性检查；重新测升级≤180秒和五次含全量校验冷启动各≤60秒。用户确认旧卡、世界书、历史、草稿、分组、全屏、旋转、键盘、诊断返回后再更新结果。
- 任何必验项缺失均不标完成。仅本地分功能提交，不推送；不读取模型密钥/私钥，不动未知的额外载荷归档。

## 本机测试锚点

旧v30临时SDK已被跨日清理，不复用其路径。当前测试可用仓库`node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`，须先复核版本0.1.5-rc.2。使用DevEco Node24及项目定向测试包装器，独立合成库，避免默认已安装DSH0.2版本混入。Chrome相关结果依赖本机已安装Chrome；不用全量测试掩盖或跳过失败。

最新脚本与证据：`/private/tmp/v37-device-ui-management.mjs`已预备，但第一次运行在CDP连接列表阶段超时，步骤为空、无写操作；解锁后先检查实际UI，再运行。`/private/tmp/v37-device-ui-delete.mjs`已成功，不再重放；对应daily-v37/isolated-ui-delete.json。批准标记清理脚本也已成功，不再运行。
