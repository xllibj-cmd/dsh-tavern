# HarmonyOS Native Probe Implementation Plan

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 为用户的 HarmonyOS 7 手机准备独立原生运行时验证包和当前 Mac 开发工具链。

**Architecture:** 独立 HAP 通过 C++ 桥嵌入 OHOS Node；ArkWeb 只连接回环服务。探针分层记录错误，不能用桩冒充 Node 已运行。

**Tech Stack:** DevEco Studio / HarmonyOS SDK、ArkTS、C++20、OHOS libnode、Node 原生测试。

## Task 1：工具链安装

1. 核实 ARM64 Mac、磁盘、已有工具；从华为官方页面取得最新可用工具。
2. 下载并校验归档，安装 DevEco Studio；不安装模拟器。
3. 读取官方 SDK/模板生成真实工程；验证 hdc、ohpm、hvigor、native 编译器。
4. 登录/签名仅由用户本人授权，记录未完成项，不伪造签名。

## Task 2：Node 探针与回环服务（可并行）

**Files:** `harmonyos/probe/entry/src/main/resources/rawfile/node-runtime/probe-server.cjs`、`tests/harmonyos-probe-server.test.mjs`。

1. 先写测试：实际子进程运行探针，验证指定私有测试根中的写读、线程 Worker、127.0.0.1 随机端口 HTTP 与 WebSocket、自检报告、受控停止。
2. `node --test tests/harmonyos-probe-server.test.mjs` 应因文件尚不存在失败。
3. 仅用 Node 内建模块实现。测试成功不能表述为 OHOS 已通过。
4. 同一命令变绿；只运行相关测试。

## Task 3：HAP、native 桥和 Node 运行时

**Files:** `harmonyos/probe/`，不触碰 Tavern 生产逻辑。

1. 由实际安装工具的 API/模板建立最小 Stage 工程，UI 展示探针逐阶段状态。
2. 对 native pthread/文件探针先加本机 C++ 测试；报告实际错误码。
3. 使用来源可追溯的 OHOS libnode 与匹配头文件；如果预编译库来源或 ABI 不可验证则明确阻塞，不以 macOS Node 替换。
4. C++ 嵌入层隔离鸿蒙/Node 的 NAPI 头，初始化单次，收口 Node 退出，按实际沙箱条件选择受支持选项。
5. hdc 查询连接设备；无设备不执行安装，不把空列表当通过。
6. 编译 unsigned HAP；签名及真机运行须待用户授权和手机连接。

## Task 4：复核和交付

1. 规格复核与代码质量复核，修复重要问题。
2. 运行新增 Node/C++ 测试与实际 hvigor 构建，核验产物和源码状态。
3. README 说明准确命令、SDK/Node 来源、数据边界、已通过/未通过各项，不承诺真机结果。
4. 按功能提交，不推送、不混入之前的研究笔记；汇报工具安装路径和下一项需要用户处理的动作。
