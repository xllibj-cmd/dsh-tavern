# Findings

## 2026-10-23

- 当前运行时树约 335MB、31,231 个文件，压缩归档约 60MB；必须用受限 USTAR 解析器而非 shell/tar。
- `resourceManager.getRawFileContent()` 可读取 rawfile，但需要先把归档落到应用私有目录，再由 Node 启动脚本解包。
- `startNode(root, script)` 每进程只能初始化一次；安装失败后不能在同一进程伪造重启，只能记录状态并在下次冷启动回退或等待显式重试。
- 现有 `dsh-host-selection.json` 只允许 `dsh-runtime`、`dsh-runtime-perf-vN`、`dsh-tavern-runtime-device/vN`，需要扩展为带哈希后缀的独立版本目录。
- 业务就绪回执已存在，且要求页面挂载、真实 Connection generation 与 Tavern 业务 RPC 成功，可作为候选提交门槛。
