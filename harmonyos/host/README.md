# DSH HarmonyOS Host (v3.6)

独立鸿蒙**验证包**，包名 `io.github.flizzywine.dshtavern.host`，支持 `phone`、`tablet` 与 `2in1`（鸿蒙 PC）。在进程内嵌入 OHOS Node 24.2.0，以 DSH `0.2.2-rc.5` 的公开 app-boot API 启动完整 DSH Tavern v3.6 Web 宿主，ArkWeb 连接回环服务。

## 设备形态与能力分流

- **手机 / 平板（`phone` / `tablet`）**：`harmonyos-phone` 模式，接入 v3.6 `isMobileRuntime` 移动端内存/堆/并发预算与省电画质建议；沉浸式全屏 + 安全区避让 + 自动横竖屏；切后台且 Node 运行中按需申请 `DATA_TRANSFER` 后台长时任务，回前台/销毁立即释放；系统选择器支持 `.json`/`.png`/`.charx`/`.dshcard`/`.epub`/`.dshsave`/音视频/字体与多选导入。
- **鸿蒙 PC（`2in1`）**：`harmonyos-desktop` 完整桌面模式，保留系统标题栏自由窗口（最小尺寸 420×560 vp）、主题容器色同步与存档保存中关闭保护（`windowWillClose`）；开放完整 v3.6 桌面能力（侧边导演、舞台与 Live2D/配音、BM25 混合世界书、SQLite 单文件存档 Format 3、剧情罗盘、命运之骰、玩家人设、英文界面与卡片工作台）。
- 服务端 EJS 提示词模板通过 `worker_threads` 同步历史通道（含环境变量隔离）在进程内执行，无需 `child_process.fork()`；首次启动自动同步内置酒馆插件（含命运之骰、叙事阻尼器、剧情罗盘、侧边导演、场景生图等）至 `files/dsh-home-harmony-v3/profile-data/tavern/data/plugins`（可通过 `DSH_HARMONY_BUNDLED_PLUGINS=off` 或逗号分隔包名按需控制）。

## 启动链路

ArkTS 解包启动脚本 → native startNode（每进程一次）→ jitless 网络自检 → 校验锁定版本 → 初始化 profile → 加载真实插件 → 校验客户端模块图/资源 → token 换 cookie → WebSocket `$events` ready 与只读 `session/list` RPC → ArkWeb。

- 运行参数：`--jitless --expose-internals`。后者由用户明确批准，**仅用于独立验证包**，使 Cordis 使用锁定 Node 的 JS 内部 loader；没有修改鸿蒙系统权限或沙箱。正式发行前须重新审查此依赖。
- 手机模块解析：Node 24 scoped resolve hook，仅对私有 profile 范围内缺失的 bare package 从锁定安装锚点解析，保留 canonical URL。不复制 node_modules，不伪造链接。桌面测试可选择原有上游 module fallback。
- 用户数据固定放在 `files/dsh-home-harmony-v2`。旧 `dsh-home` 和试验 `dsh-home-harmony-v1` 原样保留，不自动搬迁或删除。
- HAP rawfile 内置确定性 USTAR/Gzip 运行时载荷与清单；首次启动由 Node 解包到独立版本目录，业务就绪后才提交选择文件。旧 `dsh-runtime`、`dsh-runtime-perf-*`、`dsh-tavern-runtime-v12/v13/v14` 保留，可随时回退。

## 兼容与限制

- `node-runtime/jitless`：封印 http/https 的惰性 undici 入口，提供流式 fetch；来源与许可见该目录 `NOTICE.md`。OHOS/V8 的 lazy data property 连描述符读取/直接重定义都会加载 undici，因此全局类须先删除再定义。
- 回归覆盖 GET/POST/SSE/Abort/FormData、压缩解码、背压、跨源凭据剥离；不代表所有 Fetch 标准语义已覆盖。
- shell/PTY、外部打开、桌面目录选择器和相关权限 UI 禁用；手机端维持 `harmonyos-basic` 静态安全策略，PC（2in1）开放完整桌面能力并以 `worker_threads` 替代 `child_process.fork()` 执行提示词模板。sharp 为 header-only shim，flock 为单进程替身，附件与会话写入须独立验收。
- ArkWeb 只允许本机 HTTP/WS authority 并关闭误缩放（`zoomAccess(false)`）；复制状态会脱敏 token。有限连接诊断写入当前运行目录的 `ui.log`；回环端口冲突会返回结构化错误码 `WEB_ORIGIN_PORT_<port>_IN_USE`。
- 工具链 `tools/build.mjs` 支持通过 `DEVECO_STUDIO_HOME` / `HMOS_CLT_HOME` 在 macOS / Linux / OHOS / Windows 定位构建工具，`tools/verify-host-artifact.mjs` 为纯 Node 实现（无需 Python 3）。
- 当前日常使用闭环 v15：升级首启 51.668s，5次冷启动 15.463–17.958s；系统选择器、横竖屏/中文键盘、真实模型流式与强停恢复验收见 `VERIFICATION-DAILY.md`。

## 本机验证

```sh
node --test tests/harmonyos-jitless-compat.test.mjs tests/harmonyos-host.test.mjs tests/harmonyos-phone-pc-adaptation.test.mjs tests/harmonyos-host-artifact.test.mjs
DSH_HOST_RUNTIME="$PWD/output/harmonyos-toolchain/dsh-runtime-device" \
  node --jitless --expose-internals \
  harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs --self
node harmonyos/host/tools/build.mjs
```

真机实证和剩余门槛见 `VERIFICATION.md`、`VERIFICATION-OFFLINE.md`、`VERIFICATION-BASIC.md`、`VERIFICATION-RELIABILITY.md` 与 `VERIFICATION-DAILY.md`。不填写模型密钥，不以宿主页面就绪推断酒馆业务或锁屏生成已可用。
