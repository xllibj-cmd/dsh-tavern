# 安装升级可靠性：本轮记录（2026-10-24）

## 状态

**实现与本机验证已交付，整阶段未完成。** 本轮 HDC 实查返回 `[Empty]`，没有连接设备，未安装、未操作正常手机库、未进行同机隔离断网或五次冷启动验收。历史 v13 的 28.131 秒首启及五次成绩不计入本轮。

起点：`codex/harmonyos-native-probe @ 003281f2`。运行代码构建版本：`fde562f3f50e666ff12d33ef9504aefb51935368`（其后的测试/文档提交不改变该 HAP）。

## 产物、环境与签名

- Mac arm64，macOS 27.0.1，开发机 Node v26.5.1。DevEco 内置 Node/JBR/SDK 负责构建；手机嵌入式 Node 版本以原生版本入口和真机指标为准，不用开发机 Node 代替。
- 签名 HAP：`entry/build/default/outputs/default/entry-default-signed.hap`，188380579 bytes，SHA-256 `7676c2e95b8081cd0917a0e8172657fcc3b8990eefe0d90fcaef2b78d5262c57`。
- 固定交付副本：仓库 `output/harmonyos-toolchain/reliability-v14/dsh-tavern-reliability-fde562f3-signed.hap`，旁附 `.sha256`；已重新读取核对与构建HAP相同，避免后续构建覆盖。
- SDK `hap-sign-tool verify-app`：签名、原生 codesign 和 SHA-256 digest 验证成功，debug profile。仅提取公开证书链，未读取私钥/密码。
- 开发证书 SHA-256：`15ff5a2ba19e4b6747ce08ab3f8ddf9c2c4d367bf7d269ce4ec060c1ab74f003`。沿用现有构建签名配置；**尚未通过本轮同签名覆盖安装证明与已安装应用兼容**。
- 内置运行时：`dsh-tavern-runtime-v14-e5c6b326`，归档 SHA-256 `e5c6b326aedfc7a8d9e50031a976297b05fb4bcaefa1a5d3769fe907446c0dff`；31230 文件、260444199 展开字节。清单另记录源码提交、两份依赖锁哈希和 `harmony-basic-v1`。
- 已逐字节核对 HAP 中四个运行时 JS 侧文件与源码相同；仅一个 `libnode.so.137`。ArkTS/native 构建与签名成功；SDK 有“API可能抛异常”警告，不代表真机已验证。
- 脱敏机器记录：`../../docs/verification/harmonyos-reliability-local-2026-10-24.json`。不提交签名配置、私钥、profile、原始手机日志或认证 URL。

## 已执行本机测试

| 范围 | 结果与边界 |
| --- | --- |
| 安装/归档/完整性/事务/审查回归/原生 UI 行为 | 58 pass / 0 fail / 0 skip；真实临时文件，UI为ArkTS方法VM边界测试，不是ArkWeb真机 |
| 宿主/认证/回执/冷启动采集器 | 30 pass / 0 fail / 0 skip；真实web宿主和本机回环，采集器命令边界使用替身，不是30次真机启动 |
| 崩溃恢复 | 准备/解包/发布/试启动四边界真实子进程 SIGKILL；确认落盘至选择镜像中断另有checkpoint故障注入；保留旧版本与home标记 |
| 故障 | 缺失、等长篡改、额外文件、坏清单、链接/FIFO、路径越界、截断结束块、重复项、展开上限、空间不足及写入ENOSPC；未写满真实磁盘 |
| 回执 | 错误bootId、未认证、不完整回执与超时标记拒绝确认；真实Connection/业务RPC门禁由宿主测试覆盖 |
| 180秒后重连 | 原始confirmReady方法体在注入时钟下执行，成功首启后的重连不再误触首启期限；不替代真机阻塞监督测试 |

相关命令（在仓库根运行，不跑全量测试）：

```sh
DSH_BOOT_MODULE=/private/tmp/dsh-harmony-runtime-v14/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js \
node bin/test-tavern.mjs tests/harmonyos-runtime-install.test.mjs tests/harmonyos-runtime-integrity.test.mjs \
 tests/harmonyos-runtime-archive.test.mjs tests/harmonyos-runtime-payload.test.mjs \
 tests/harmonyos-runtime-transactions.test.mjs tests/harmonyos-runtime-review.test.mjs tests/harmonyos-runtime-ui.test.mjs
HARMONY_TEST_RUNTIME=/private/tmp/dsh-harmony-runtime-v14 \
DSH_BOOT_MODULE=/private/tmp/dsh-harmony-runtime-v14/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js \
node bin/test-tavern.mjs tests/harmonyos-host.test.mjs tests/harmonyos-host-readiness.test.mjs tests/harmonyos-cold-starts.test.mjs
```

## 真实业务升级/失败回退（本机）

官方runner显式启用真实集成：3 pass / 0 fail / 0 skip；加上前述88项，本轮相关测试共91项通过。

新夹具走实际安装事务，不使用runtimeRoot捷径；五阶段各起独立进程，真实app-boot/Tavern/Chrome/Session，仅模型为合成实现。baseline 9048ms、upgrade 9261ms、fallback 4202ms、再次冷启动4182ms就绪；中间无前端回执的候选保持booting并退出，未晋升，下次回退到v15，失败hash保持暂停，attempts保持3。

baseline创建普通角色卡和常驻静态世界书，真实发送合成请求并检查世界书进入模型输入与回复写入native Session。upgrade及两次回退后冷启动检查原卡/book/session/chatId不变，真实业务就绪回执成功；未在每步重复生成新对话。

证据：`../../docs/verification/harmonyos-reliability-gameplay-2026-10-24.json`。升级候选仅以同tar不同gzip哈希生成版本身份，验证事务与保存兼容，不代表代码差异升级验证。该组worker未启用 `--jitless`（仅 `--expose-internals`）；不覆盖手机、ArkWeb、前后台、原生阻塞监督或完整五次日常冷启动。升级/回退后验证数据读取与就绪，没有再次生成，不能据此宣称后续生成已验收。调试时出现的客户端图/选择器失败已定位为夹具启动参数及UI定位问题，修复后上述整轮通过，未扩大超时；之前失败原记录保留在本机临时目录。

运行完整业务用例时显式启用（不计默认skip为通过）：

```sh
HARMONY_RELIABILITY_GAMEPLAY=1 \
DSH_BOOT_MODULE=/private/tmp/dsh-harmony-runtime-v14/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js \
node bin/test-tavern.mjs tests/harmonyos-reliability-gameplay.test.mjs
```

## 既有超时的同条件对照

- 原P2开发目录：基线完整宿主可在10394ms就绪；本轮因 `.bin/anthropic-ai-sdk` 链接被全量校验拒绝。此处是新增完整性策略与开发夹具的差异，**不是已经证明的历史性能问题**。干净v14依赖树以明确web模式运行相同真实宿主回归通过，未扩大30秒门槛。
- 原重型物化目录：从003281f2导出的物化脚本与当前脚本相同，同源、各自新目标、相同120秒期限；两轮分别120008ms、120003ms，均ETIMEDOUT。该用例仍未通过；不以skip或扩大超时掩盖。本机源有dataless文件，尚未将物化超时的全部根因定位完毕。
- iCloud/dataless曾导致空模块与本地构建缓存读取失败。运行时从固定哈希的旧v12开发归档重新物化到全新 `/private/tmp/dsh-harmony-runtime-v14`，去除操作配置文件后重新计算清单；旧目录未覆盖。`tools/prepare-reliability-runtime.mjs` 记录固定输入与清单来源。构建工具链恢复了与锁哈希匹配的既有libnode副本；未下载或替换签名材料。

## 真机待办（任一缺失不完成）

1. USB重新连接同一手机、解锁，确认包名/系统版本/剩余空间；本轮不宣称新机通过。
2. 同包名同签名覆盖安装，保留正常home与全部旧运行时，不卸载、不清数据。
3. 仅固定debug测试命名空间执行断网首装（由用户切网络）、安装中强停、候选失败回退、显式重试；分别证明≤180秒与阻塞时的原生180秒监督。
4. 正常库验证测试角色卡、静态世界书、会话恢复及后台返回；真实模型请求仅用户主动发送，不读/代填密钥。
5. 正常库连续5次独立进程冷启动，含每次全量校验各≤60秒，且启动ID、业务就绪与存活进程相符。
6. 保存逐项脱敏证据；收尾既有重型物化用例的未通过状态。

没有新增玩法、网页安装RPC、任意路径或命令接口，没有把Worker称为进程隔离。仅本地提交，不推送。
