# 安装升级可靠性：本轮验收（2026-10-24）

## 结论与范围

**本阶段验收完成。** 事务/完整性故障测试、同机隔离断网验收、正常库业务恢复、后台返回及包含全量校验的连续五次冷启动均通过。用户最终确认：“原卡、世界书、历史均正常”。不把历史成绩计入本轮，不宣称新机或新的真实模型生成已验证。

基线 `codex/harmonyos-native-probe @ 003281f2`；最终运行代码 `78d44859757e275a6ca8e79c2785bd18c3c86f1c`。后续文档/证据提交不改变该HAP。没有新增玩法、网页安装RPC、任意路径/命令执行接口或动态插件入口。

## 最终交付与环境

- 签名HAP：仓库 `output/harmonyos-toolchain/reliability-v14/dsh-tavern-reliability-78d44859-signed.hap`，188391173 bytes，附 `.sha256`。
- SHA-256：`0ec0923f2e8f144ce784e178d0331c0cd1e4fe46f7a04c8474faab89cec5c1ba`。
- SDK `verify-app`、native codesign及digest均通过；同机覆盖安装成功，同包名 `io.github.flizzywine.dshtavern.host`。debug证书公开指纹 `15ff5a2ba19e4b6747ce08ab3f8ddf9c2c4d367bf7d269ce4ec060c1ab74f003`。未读取私钥、密码或模型密钥。
- Mac arm64/macOS27.0.1，开发机Node26.5.1；DevEco SDK/JBR构建成功。SDK异常声明警告保留，不作为运行失败或成功证据。
- 同一手机，系统本轮查询 `OpenHarmony-7.0.0.111`，可用258G。USB连接，用户操作关闭Wi-Fi和移动数据；最终五次浏览器指标均 `browserOnline:false`。不是新手机验证。
- 运行时 `dsh-tavern-runtime-v14-e5c6b326`；归档哈希 `e5c6b326aedfc7a8d9e50031a976297b05fb4bcaefa1a5d3769fe907446c0dff`，58402274 bytes；31230文件/260444199展开字节。树哈希 `f86379a1633d1a4e938d433b147af7b47d50bc15cbbf3bfbd0b960d016fff0d9`；清单记录源码、依赖锁和 `harmony-basic-v1`。
- 最终HAP全部13个bootstrap文件与源码逐字节/哈希一致，无空文件、额外项、链接或重复项；仅一个libnode.so.137。构建现在自动执行此门禁。

## 本机定向测试

最终代码官方runner：**114 pass / 0 fail / 0 skip，13个相关文件，128469ms**。不跑全仓库测试。范围：安装、事务、完整性、归档、载荷、审查回归、原生UI、宿主/认证回执、冷启动采集器、HAP产物、阻塞监督及真实业务升级回退。

- 真实子进程SIGKILL覆盖准备/解包/发布/试启动；确认落盘与选择镜像之间的中断用checkpoint注入；重复确认、暂停失败候选、显式重试均覆盖。
- 缺文件、等长篡改、额外文件、坏清单、链接/FIFO、越界路径、重复条目、结束块截断、展开上限、空间不足/写入ENOSPC均覆盖；空间故障为注入，未写满真实手机磁盘。旧版本与home标记保留。
- 错误bootId、未认证、陈旧/不完整业务回执不晋升。确认先持久化，再对外就绪。
- 实际macOS app-boot/Tavern/Chrome/native Session＋合成模型，五阶段分别启动独立进程：基线10243ms、升级9622ms、未确认候选退出、回退5565ms、再次冷启动4292ms。基线真实生成合成回复且世界书进入输入；升级/回退后恢复同卡/book/session/chatId。没有每阶段重新生成。
- 此业务升级用同tar不同gzip哈希构造版本身份，证明事务和保存兼容，不证明代码差异升级；worker未启用jitless，不替代手机证据。

复验可按本轮13个文件运行（参见tests/harmonyos-*.test.mjs中对应范围），业务用例需显式设置 `HARMONY_RELIABILITY_GAMEPLAY=1`、`HARMONY_TEST_RUNTIME=/private/tmp/dsh-harmony-runtime-v14` 和 `DSH_BOOT_MODULE=/private/tmp/dsh-harmony-runtime-v14/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`，不把默认skip计为通过。

## 同机隔离与故障验收

所有故障仅在debug固定 `reliability-verification-v1`，独立运行时/缓存/状态/home；正常库无故障注入。下表首装与事务故障使用5d4274b1构建，事务引擎与最终版相同；最终版额外验证原生阻塞监督和正常五次启动。没有宣称全部故障均在同一个最终HAP重跑。

| 实际操作 | 结果 |
| --- | --- |
| 断网隔离首装 | 52.185s，认证/页面/真实Connection/业务回执通过且持久confirmed |
| 解包时强停 | 在extracting阶段1.192s观察并强停；当前成功版本未改 |
| 下次冷启动恢复 | 50.963s，重新安装并确认，旧目录及数据标记保留 |
| 候选booting未就绪强停 | 35.730s时强停；下次18.267s回退，CANDIDATE_INTERRUPTED，失败hash暂停 |
| 再次正常冷启动 | 18.176s，无自动重试，attempts不变 |
| 原生按钮显式重试 | 50.334s，新repair目录确认；一次性意图消费 |
| 原生按钮回退 | 24.584s，选经过校验的上一成功版本，无热切换 |
| 最终HAP候选JS真实阻塞 | verification-blocking-js阶段无限循环；ArkUI监督180004ms写STARTUP_TIMEOUT并停止Node，界面撤销就绪 |
| 超时后下次冷启动 | 25.021s，回退旧成功版本，保留超时错误与数据标记 |

180004ms是失败期限触发的4ms调度延迟，不是≤180s成功启动成绩。Node线程停止后应用进程仍在，没有同进程Node重初始化；嵌入式Node和Worker均不构成进程隔离。

## 正常库回归与最终五次冷启动

同签名覆盖安装；首次正常升级68.479s≤180s（5d构建）。旧v13及全部旧home/运行时目录保留。最终78d构建五次独立冷启动：

| 次数 | 从启动至持久业务就绪 | 其中全量校验 |
| --- | ---: | ---: |
| 1 | 31.340s | 16.906s |
| 2 | 17.451s | 3.798s |
| 3 | 17.726s | 3.780s |
| 4 | 18.582s | 4.072s |
| 5 | 17.566s | 3.865s |

五次均≤60s，唯一coldStartId/bootId、旧PID停止与新PID存活、自动Connection和业务回执匹配；每次代码全树校验计入成绩，不扫描home。当前v14、上一成功v13。

后台返回：PID、bootId及host目录不变，frontendReady保持true。自动主页面检查未立即看到测试卡标题/开场文本，保留原始false观察，不当作数据丢失或擅改为true；随后用户手动打开“鸿蒙测试 · 城门旅人”并确认原卡、静态世界书、历史正常。未打开凭据设置、未代发模型请求；本轮新的真实模型生成不在已验证范围。

## 早期失败与已知未通过项

1. 系统锁屏错误10106102发生于宿主启动前，不计首启成功；用户解锁后继续。
2. 真机递归mkdir对已有目录抛13900015，修复已有根/缓存目录处理并补严格模拟回归。
3. 首个增量5d HAP的jitless/index.js为0字节，验签不能发现此类合法打包错误。保留原缓存、全新构建并增加13文件产物门禁；原fde HAP该文件非空，不混淆两个问题。
4. 初版故障驱动shell JSON引号及移动应用文件被拒，为测试驱动失败；保留失败记录后改用真实原生按钮与新意图UUID读回。SDK不支持的对象展开已用显式字段替代。
5. 原P2开发树基线10394ms就绪，本轮被新增校验拒绝 `.bin/anthropic-ai-sdk` 链接；不是已证明的历史性能问题。干净v14 web profile通过，未放宽30秒门槛。
6. **既有重型物化仍未通过**：相同源与相同脚本、独立新输出、相同120000ms期限，基线120008ms/候选120003ms均ETIMEDOUT。根因未全部定位；不跳过、不扩大超时、不宣称全仓库测试通过。本轮用固定哈希已有归档物化到全新/tmp树，不覆盖旧目录；不把此未通过项隐藏成历史已解决。

## 证据与操作

主索引：`../../docs/verification/harmonyos-reliability-device-2026-10-24.json`；同目录保存cold-starts、faults、watchdog、normal-return、upgrade、offline-first-start、artifact、local、gameplay脱敏记录及初版驱动失败记录。只保存安全摘要，不提交认证URL、原始手机日志、私钥或签名配置。

兼容与修复操作见 `INSTALLATION-OPERATIONS.md`。schema2事务是唯一依据，选择文件仅镜像；不要按旧P2手工改镜像来回退。历史v13首启28.131s和旧冷启动保留为历史，不替代本轮。

保留数据、不卸载、不清数据、不读取密钥；按功能本地提交，**不推送**。
