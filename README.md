# DSH Tavern (HarmonyOS)

## 上游项目

- 上游仓库：[https://github.com/flizzywine/dsh-tavern](https://github.com/flizzywine/dsh-tavern)（基于 **`v3.6`** / DSH `0.2.2-rc.5`，遵循 GNU AGPL v3，详见 `LICENSE`）

## 相对原项目的主要改动

1. **独立鸿蒙原生宿主（`harmonyos/host/`，支持 `phone` / `tablet` / `2in1`）**
   - 进程内通过 NAPI（`libdsh_probe.so`）嵌入 OHOS ARM64 Node 24.2.0 与 DSH `0.2.2-rc.5`，无需卓易通、proot 或外接电脑；零符号链接模块解析与 `fs.link` 原子落盘回退。
   - 内置确定性 USTAR/Gzip 运行时包校验、事务安装与自动回退，首次启动自动同步 8 个内置酒馆插件（侧边导演、剧情罗盘、命运之骰、叙事阻尼器、有声书、冒险勋章、STcontext、剧情配图）；跨平台纯 Node 构建与 HAP 制品/字节码校验工具链（无 Python 3 依赖）。
2. **鸿蒙手机适配（`phone` / `tablet`）**
   - 接入 v3.6 `isMobileRuntime` 移动端内存/堆/并发预算分级，适配沉浸式全屏、安全区避让、横竖屏切换与 `DATA_TRANSFER` 后台长时任务闭环（切后台按需申请、回前台/销毁立即释放）。
   - 优化后台暂停轮询、就绪降频、安全区去重与首启校验开销，并补齐 ArkWeb 防误缩放及端口占用中文诊断提示。
3. **鸿蒙 PC 适配（`2in1`，开放完整桌面能力）**
   - 原生自由窗口（保留系统标题栏、最小尺寸 420×560 vp、主题容器色同步、存档保存期间关闭拦截保护 `windowWillClose`）与多选/多格式文件导入（`.dshcard` / `.charx` / `.epub` / `.zip` / 音视频与字体）。
   - 完整开放 v3.6 桌面能力（侧边导演、舞台/Live2D/配音、BM25 混合世界书、SQLite 单文件存档 Format 3、剧情罗盘、命运之骰、玩家人设、英文界面与卡片工作台）。
4. **OHOS 沙箱与 `--jitless` 运行时适配**
   - 为服务端提示词模板新增 `worker_threads` 通道（含环境变量隔离与同步历史读取通道），替代 OHOS 应用沙箱不可用的 `child_process.fork()`。
   - 在 `--jitless`（无 WebAssembly）环境下对非 PNG 封面提供友好兜底提示，同时区分 `PC; OpenHarmony` 与手机/平板的客户端脚本执行策略。
