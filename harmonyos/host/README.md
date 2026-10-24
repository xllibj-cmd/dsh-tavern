# DSH HarmonyOS Host

独立鸿蒙**验证包**，包名 `io.github.flizzywine.dshtavern.host`。在进程内嵌入 OHOS Node 24.2.0，以 DSH `0.1.5-rc.2` 的公开 app-boot API 启动 Web 宿主，ArkWeb 连接回环服务。本工程还不是完整 DSH Tavern 手机发行版。

## 启动链路

ArkTS 解包启动脚本 → native startNode（每进程一次）→ jitless 网络自检 → 校验锁定版本 → 初始化 profile → 加载真实插件 → 校验客户端模块图/资源 → token 换 cookie → WebSocket `$events` ready 与只读 `session/list` RPC → ArkWeb。

- 运行参数：`--jitless --expose-internals`。后者由用户明确批准，**仅用于独立验证包**，使 Cordis 使用锁定 Node 的 JS 内部 loader；没有修改鸿蒙系统权限或沙箱。正式发行前须重新审查此依赖。
- 手机模块解析：Node 24 scoped resolve hook，仅对私有 profile 范围内缺失的 bare package 从锁定安装锚点解析，保留 canonical URL。不复制 node_modules，不伪造链接。桌面测试可选择原有上游 module fallback。
- 用户数据固定放在 `files/dsh-home-harmony-v2`。旧 `dsh-home` 和试验 `dsh-home-harmony-v1` 原样保留，不自动搬迁或删除。
- HAP rawfile 内置确定性 USTAR/Gzip 运行时载荷与清单；首次启动由 Node 解包到独立版本目录，业务就绪后才提交选择文件。旧 `dsh-runtime`、`dsh-runtime-perf-*`、`dsh-tavern-runtime-v12/v13/v14` 保留，可随时回退。

## 兼容与限制

- `node-runtime/jitless`：封印 http/https 的惰性 undici 入口，提供流式 fetch；来源与许可见该目录 `NOTICE.md`。OHOS/V8 的 lazy data property 连描述符读取/直接重定义都会加载 undici，因此全局类须先删除再定义。
- 回归覆盖 GET/POST/SSE/Abort/FormData、压缩解码、背压、跨源凭据剥离；不代表所有 Fetch 标准语义已覆盖。
- shell/PTY、外部打开、桌面目录选择器和相关权限 UI 禁用；脚本/模板独立进程隔离尚未完成。sharp 为 header-only shim，flock 为单进程替身，附件与会话写入须独立验收。
- ArkWeb 只允许本机 HTTP/WS authority；复制状态会脱敏 token。有限连接诊断写入当前运行目录的 `ui.log`。
- 当前日常使用闭环 v15：升级首启 51.668s，5次冷启动 15.463–17.958s；系统选择器、横竖屏/中文键盘、真实模型流式与强停恢复验收见 `VERIFICATION-DAILY.md`。

## 本机验证

```sh
node --test tests/harmonyos-jitless-compat.test.mjs tests/harmonyos-host.test.mjs tests/harmonyos-host-runtime-stage.test.mjs
DSH_HOST_RUNTIME="$PWD/output/harmonyos-toolchain/dsh-runtime-device" \
  node --jitless --expose-internals \
  harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs --self
node harmonyos/host/tools/build.mjs
```

真机实证和剩余门槛见 `VERIFICATION.md`、`VERIFICATION-OFFLINE.md`、`VERIFICATION-BASIC.md`、`VERIFICATION-RELIABILITY.md` 与 `VERIFICATION-DAILY.md`。不填写模型密钥，不以宿主页面就绪推断酒馆业务或锁屏生成已可用。
