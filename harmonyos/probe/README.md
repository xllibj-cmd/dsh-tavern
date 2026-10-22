# DSH HarmonyOS 原生运行时探针

这是独立的 **实验性 HAP**，不是完整 DSH Tavern 的鸿蒙移植版。包名 `io.github.flizzywine.dshtavern.nativeprobe`，不覆盖 Android/卓易通应用，也不读取其存档。仅申请网络权限，服务只监听 `127.0.0.1`，不使用 proot/Ubuntu。

## 验证顺序

1. C++：真实 pthread 创建/加入、独立私有目录临时文件写读，显示实际错误码。
2. C++ 嵌入真实 OHOS libnode：libuv 线程及事件循环预检、Node/V8 初始化、JS Worker 与文件写读。
3. Node：真实 loopback HTTP 与 RFC6455 WebSocket echo。
4. ArkWeb：加载本机服务，页面收到匹配的 WebSocket 回包后才算浏览器链路通过。

**线程预检不保证 Node 后续线程一定成功；Node/V8 致命断言仍可能退出整个独立探针应用。** stderr 写入私有 `native.log`，捕获日志不等于隔离崩溃。Node 每个应用进程只允许尝试初始化一次；重试需退出并重新启动应用。

## 工具与固定资产

- 工程由官方 DevEco CLI 的 API26 Stage 模板生成，SDK `26.0.0`、arm64-v8a。已连接手机实际报告 API26、OpenHarmony 7.0.0.109、aarch64；不是根据系统名称猜测 API。
- 本机官方 DevEco Studio 26.0.0.851（ARM64）安装位置：`/Users/xlibj/Applications/HarmonyOS/DevEco-Studio.app`。SDK 位于其 `Contents/sdk`。未下载模拟器。
- Node 24.2.0 OHOS 二进制取自 [Vitreus-harmony v1.0.0](https://github.com/Linnnkkk/Vitreus-harmony/releases/tag/v1.0.0)，**社区构建，并非 Node 官方 OHOS 发行版**。匹配头文件取自 [Node 官方 24.2.0](https://nodejs.org/dist/v24.2.0/)。来源和 SHA256 固定在本工程 `runtime.lock.json`；二进制不提交 Git。
- 通过哈希和 ELF 架构检查只证明资产一致性，不证明全部补丁、ABI 或手机沙箱兼容性。运行时关闭 io_uring，V8 使用 `--jitless`。

## 构建

将锁定的 `libnode.so.137` 和 `node-v24.2.0-headers.tar.gz` 放到工作区 `output/harmonyos-toolchain/runtime/`，或设置 `DSH_PROBE_RUNTIME_DIR` 指定资产目录。缺少资产、摘要或架构不符会直接失败，禁止用空库/桩替代。

从仓库根目录运行：

```sh
node harmonyos/probe/tools/build.mjs
```

其它安装位置可设置 `DEVECO_STUDIO_HOME`，值为官方 `.app` 的完整路径。脚本只对构建子进程移除代理环境变量，不改全局配置。成功产物在 `entry/build/default/outputs/default/`。默认无签名配置；构建成功不代表签名或安装成功。

在 DevEco Studio 中打开本工程，使用本人账号和已授权真机配置调试签名，再安装该独立包；不要将证书、私钥、签名 profile 或账号令牌加入 Git。`build-profile.json5` 可能由 IDE 写入签名密码，已整份忽略；构建脚本仅在它不存在时从无凭据的 `build-profile.template.json5` 创建，不覆盖已有签名配置。IDE 不接受原仓库路径中的空格时，可打开指向该工程的无空格符号链接（本机为 `/private/tmp/dsh-harmonyos-probe`），无需复制源码。

## 针对性测试

在仓库根目录运行，需允许本机 loopback 监听及 Apple clang++：

```sh
node --test tests/harmonyos-native-probe.test.mjs tests/harmonyos-probe-server.test.mjs tests/harmonyos-probe-ui.test.mjs tests/harmonyos-probe-project.test.mjs
```

这些是主机 C++/Node 测试、协议测试和静态契约检查；**不代替 ArkTS 编译、HAP 链接、ArkWeb 或鸿蒙真机测试**。不运行 Tavern 全量测试。

## 数据与排障

应用每次在自己的 filesDir 创建 `probe-时间戳` 目录，显示阶段、错误、私有路径及可复制日志。只创建探针数据，不安装酒馆、模型或插件。关闭/卸载独立探针不会修改已有 Android 酒馆；卸载会删除本探针的私有日志，排错前请先保存。

失败时保存 native、Node 和 ArkWeb 三组结果；若崩溃则通过官方 hdc 的应用沙箱调试能力读取 `native.log` 或系统崩溃日志，不因界面显示“已启动”就判整个链路通过。完整 DSH 的原生模块、插件、文件选择与旧存档迁移均不在本原型验收范围。
