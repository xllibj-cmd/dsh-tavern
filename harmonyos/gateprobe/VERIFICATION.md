# P1 Gate 真机验证结果（2026-10-22）

设备：HarmonyOS 7.0.0.109 SP10（API 26，arm64），序列号 8BBUT26820015535。HAP 为本机调试签名，覆盖安装后由界面按钮真实运行。

## 结果

| 门槛 | 结果 | 证据 |
| --- | --- | --- |
| HTTPS/DNS/TLS 流式与取消 | 通过 | gate-1792672671074/node-status.json：node:https、HTTP 200、1 MiB / 132 chunks、firstChunkMs 1298、elapsedMs 3097、cancelled=true、sha256Prefix 31c396b7a1c12c95904241388e3d553b。该前缀与 Mac 本地对同一官方 tarball 前 1 MiB 计算的 SHA-256 完全一致，证明收到的是真实字节。前一轮 gate-1792672390077 同样通过（131 chunks，firstChunkMs 2277）。 |
| 原生子进程 / inherited FD | 硬阻塞 | API 26 权威查询 OH_Ability_IsNativeChildProcessSupported() 返回 false（stage=supported-check，supported=false）；改用 Start API 时返回 16010004 NCP_ERR_MULTI_PROCESS_DISABLED。两项一致：本三方应用的 NativeChildProcess 被设备系统策略禁用，不是参数或打包问题。 |
| 后台任务资格（DATA_TRANSFER） | 通过 | 界面报告 {"stage":"observe","dataTransferSupported":true,"registeredTaskCount":1,"status":"passed","stopped":true}。WantAgent 必须包含 operationType=START_ABILITY 与 wantAgentFlags，仅 bundleName/abilityName/requestCode 会被 401 拒绝。 |

## Node 运行时边界（本轮新增证据）

- 该 pinned OHOS libnode（Node 24.2.0，libnode.so.137）只能以 --jitless 启动：去掉 --jitless 后在 V8 初始化阶段以 "Check failed: 12 == (*__errno_location())"（TLS errno 自检）崩溃并带崩应用进程（gate-1792672061608/native.log）。
- jitless 模式移除 WebAssembly，Node 内置 undici/fetch 抛 "WebAssembly is not defined"（gate-1792671308187 轮）。结论：远程 HTTP 用 node:https（已验证），任何依赖 fetch/WebAssembly 的依赖需要替代实现或排除。

## 未通过前不得推断

- 不得由 node:https 探针推断任意模型 API 或 fetch/WebAssembly 依赖可用。
- NativeChildProcess 在该设备对三方应用被禁用：凡依赖 fork/NativeChildProcess 的进程隔离（server-script-executor、server-template-runtime、模板历史 fd4 管道）需要重新设计隔离边界，不得用 Worker 冒充进程隔离。
- 不得由 5 秒 DATA_TRANSFER 申请推断锁屏 20 分钟生成可靠；长时后台需另用真实可控流验证。
