# 验证记录（2026-10-22）

本记录只确认以下已执行项目，不代表完整酒馆移植成功。

## 已通过

- 官方 DevEco Studio 26.0.0.851 ARM64 安装、公证/代码签名验证、首次启动；用户已自行接受 IDE/SDK 协议。
- 官方 hdc 识别已授权手机，实际查询 API26、OpenHarmony 7.0.0.109、aarch64。
- 社区 OHOS libnode 与官方 Node 24.2.0 头文件的固定 SHA256 校验；ELF64 AArch64 检查。
- 官方 SDK 实际执行 CMake/Ninja 原生编译与链接、CompileArkTS、PackageHap；`BUILD SUCCESSFUL`。
- unsigned HAP ZIP 完整性检查；包内实际包含 `libnode.so.137`、`libdsh_probe.so`、JS 探针及 `ets/modules.abc`。
- 最终 native RUNPATH 为 `$ORIGIN`，不包含工作站绝对库路径。
- 用户完成 IDE 开发者登录后，由 IDE 生成本地调试签名；关联本地 `default` 产品后 `SignHap` 成功，产出 `entry-default-signed.hap`，凭据配置不入 Git。
- 官方 hdc 安装返回 `install bundle successfully`，安装独立包、不使用覆盖参数。
- 40 项定向测试通过；覆盖主机 pthread/文件、错误注入清理、嵌入生命周期、真实 loopback HTTP/WebSocket 及 UI/工程契约。未运行 Tavern 全量测试。
- 独立只读质量与规格复核通过；后续签名配置忽略与 RUNPATH 调整有额外回归测试和 SDK 重构建。

当前 unsigned HAP：`entry/build/default/outputs/default/entry-default-unsigned.hap`。
此构建 SHA256：`e70fcb305c43ecffcf777d8c1c7e6de37872dd2658faa0dcc714a2bd3e6236b5`（重新构建归档时间戳等变化时摘要可能改变）。

## 待完成

- 应用装载、native/libuv/Node 初始化、ArkWeb HTTP 与 WS 回包验证。首次 `aa start` 被设备锁屏拒绝（10106102）；等待用户自行解锁，不关闭开发者模式或修改锁屏保护。
- 完整 DSH 功能和存档迁移不在此最小探针范围。

调试签名包只供已授权设备验证，不当作通用发行包；安装成功和主机测试通过均不代表手机沙箱允许运行。Node/V8 致命断言仍可能退出本独立探针应用，故必须保留真实失败记录。
