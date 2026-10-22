# DSH HarmonyOS P1 Gate Probe

独立高风险验证包，包名 io.github.flizzywine.dshtavern.gateprobe。它不读取酒馆数据、不填写模型密钥，也不加载 DSH/Tavern 业务代码。

## 验证项

1. HTTPS/DNS/TLS 与流式取消：Node 24.2.0 在 jitless 模式下用 node:https 读取官方 Node 头文件归档，收到 1 MiB 后销毁响应，记录分块、首包时间和摘要前缀。该 OHOS libnode 的 V8 在完整 JIT 模式下因 TLS errno 自检断言崩溃，且 jitless 模式移除 WebAssembly，因此 undici/fetch 不可用，远程 HTTP 必须走经典 https 栈。
2. 原生子进程与 inherited FD：ArkTS 调用 native 桥，使用 HarmonyOS NativeChildProcess 启动 libdsh_gate_child.so，通过按名传递的 socketpair 完成 4 字节长度帧同步握手。
3. 后台任务资格：以 UIAbility 身份检查并短暂申请 DATA_TRANSFER 连续任务，5 秒后停止；仅报告资格、注册数和实际错误码，不伪造长期后台结论。

## 构建

在仓库根目录运行：node harmonyos/gateprobe/tools/build.mjs

沿用与 harmonyos/probe 相同的锁定 OHOS Node 资产、官方 DevEco SDK 和本机签名配置策略。成功只表示 HAP 编译，不代表高风险项通过。

## 边界

- Node/V8 仍在主进程执行；本探针的子进程仅验证 native child/FD，不加载 Node。Node 必须以 --jitless 启动：完整 JIT 模式在该 libnode/设备组合上于 V8 初始化阶段崩溃（Check failed: 12 == (*__errno_location())）。
- 目标商用手机（HarmonyOS 7.0.0.109 SP10，API 26）上 OH_Ability_IsNativeChildProcessSupported() 返回 false，NativeChildProcess 对本三方应用被系统策略禁用（Start 返回 16010004 NCP_ERR_MULTI_PROCESS_DISABLED）。这是设备策略级硬阻塞，本地 SDK 无对应可声明权限。
- DATA_TRANSFER 的系统约束包含进度通知和低速取消；本探针只做资格与短时申请，通过不代表 20 分钟锁屏生成已通过。
- 真实后台生成必须另用可控模型流或等价网络流验证，未完成前不宣称完整迁移可用。
