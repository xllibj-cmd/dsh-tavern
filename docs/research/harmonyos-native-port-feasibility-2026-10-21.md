# DSH Tavern 鸿蒙手机原生移植可行性

日期：2026-10-21。范围为文档与源码研究；未构建鸿蒙包，未做鸿蒙真机测试。

## 判断

存在值得验证的原生实现路径，但不是将 Android APK 改后缀、重打包或照搬 Ubuntu rootfs。建议先验证鸿蒙应用内嵌 Node 的核心功能原型，再决定完整迁移范围。

## 外部一手证据

1. Node.js 的 OpenHarmony 构建支持 PR #58350 已合并，说明存在原生编译基础；这不等于商业鸿蒙手机应用沙箱内的全部能力已经通过验收。[Node 官方 PR](https://github.com/nodejs/node/pull/58350)
2. Vitreus-harmony 公开了 ArkTS/ArkWeb + C++ + OHOS libnode 的本地模式，README 列出 JIT、io_uring、Inspector 和宿主退出处理等适配点。[项目说明](https://github.com/Linnnkkk/Vitreus-harmony#本地模式技术路线)
3. 其 node_embed.cpp 有 Node 初始化防重入和宿主环境配置；CMake 将鸿蒙 NAPI 与 Node 头分开编译，并将 arm64 的 libnode 作为导入共享库链接。x86_64 模拟器分支使用桩，不可作为真机 Node 已通过的证据。[嵌入实现](https://github.com/Linnnkkk/Vitreus-harmony/blob/main/entry/src/main/cpp/node_embed.cpp)、[构建配置](https://github.com/Linnnkkk/Vitreus-harmony/blob/main/entry/src/main/cpp/CMakeLists.txt)
4. 上述是其他应用的实现与作者测试声明，不能据此宣称 DSH Tavern、DSH 的原生依赖或用户这台手机已兼容。

## 拟议架构与验证门槛

鸿蒙 HAP（ArkTS/ArkWeb）→ C++ 桥 → OHOS Node/libnode → 适配后的 DSH + Tavern。绕开 Android/卓易通/proot 路径，但仍遵循鸿蒙应用沙箱约束。

- 门槛一：目标手机上验证 Node 的内部线程、文件读写、本地 HTTP/WebSocket、HTTPS 与应用生命周期；先做真实最小包，不以网页显示成功代替运行时成功。
- 门槛二：逐项审计 DSH 的平台判断、原生模块、存储、进程调用与插件加载；Node-API 是互操作接口，不是完整 Node.js 运行时。
- 门槛三：Tavern 配置模型、导入人物卡、实际生成、存档写入与重启恢复。外部 shell/终端与安装更新流程另行适配，未支持的功能应明确标记。
- 门槛四：使用开发者自己的签名，通过 DevEco Studio/hdc 安装真机，检查冷启动、流式响应、后台行为、内存与耗电。

## 当前证据边界

用户 Android 包在卓易通中出现过 proroot 执行错误、proot 的目录操作 ENOSYS；用户确认开启禁用 proot seccomp 后，当前截图变为 Node uv_thread_create 断言失败。只能确认该条 Android 兼容路线尚未跑通，不能推断鸿蒙原生线程能力必然失败，也不能据此承诺原生移植必然成功。

本地 checkout 的 DSH 适配基线旧于当前线上版本，实际实施应先选定匹配的 DSH/Tavern/Node/HarmonyOS SDK 组合。手机实际 HarmonyOS 版本仍需用户提供，诊断中的 Android 版本是兼容环境呈现值。
