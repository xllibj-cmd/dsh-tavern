# DSH Tavern (HarmonyOS)

## 上游项目

- 上游仓库：[https://github.com/flizzywine/dsh-tavern](https://github.com/flizzywine/dsh-tavern)（基于 `2.7.0`，遵循 GNU AGPL v3，详见 `LICENSE`）

## 相对原项目的主要改动

1. **独立鸿蒙原生宿主（`harmonyos/host/`）**
   - 进程内通过 NAPI（`libdsh_probe.so`）嵌入 OHOS ARM64 Node 24.2.0 与 DSH `0.1.5-rc.2`，ArkWeb 经本机回环地址连接，无需卓易通、proot 或外接电脑。
   - 内置确定性 USTAR/Gzip 运行时包校验、事务安装与失败自动回退，以及纯 Node 跨平台构建与 HAP 制品/字节码校验工具链（无 Python 3 依赖）。
2. **鸿蒙手机适配（`phone` / `tablet`，`harmonyos-basic` 模式）**
   - 适配沉浸式全屏、横竖屏切换、系统安全区与中文软键盘收起，提供系统文件选择器（`.json`/`.png`/静态 `.dshcard`）、静态存档备份导出、历史阅读与回复分支创建。
   - 补全 `DATA_TRANSFER` 后台长时任务闭环（切后台按需申请、回前台/销毁立即释放），并优化后台暂停轮询、就绪降频、安全区去重与首启校验开销。
3. **鸿蒙 PC 适配（`2in1`，开放完整桌面能力）**
   - 支持原生自由窗口（保留系统标题栏、最小尺寸 420×560 vp、主题容器色同步、存档导出中关闭拦截保护）与 `.charx`/多选文件导入。
   - 解耦鸿蒙宿主与手机受限档位：在 `2in1` 上开放完整桌面能力（卡片工作台、MVU、酒馆助手脚本、完整聊天历史与桌面分叉），并修复 PC 实体键盘发消息保焦与滚动条拖拽体验。
   - 为服务端提示词模板新增 `worker_threads` 通道（含环境变量隔离与同步历史读取通道），替代 OHOS 应用沙箱不支持的 `child_process.fork()`。
