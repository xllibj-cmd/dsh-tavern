# DSH HarmonyOS Host

独立鸿蒙手机宿主工程，包名 `io.github.flizzywine.dshtavern.host`。目标是在应用进程内嵌 OHOS Node 24.2.0（jitless），以 DSH `0.1.5-rc.2` 的公开 app-boot API 启动 Web 宿主，并用 ArkWeb 打开带一次性 token 的本机页面。

## 启动链路

ArkTS 解包 rawfile → native `startNode`（每进程一次）→ 安装兼容层与网络自检 → 校验锁定 DSH 树 → 初始化确定性 profile → 公开 `boot()` 挂载插件 → 用真实 token 换取 cookie 并校验页面 → ArkWeb 加载。

## 兼容层

- `node-runtime/jitless`：处理 jitless 下 node:http/https 的惰性 undici 入口，并提供流式 fetch；来源为 dsh-desktop-ark（MIT，见目录内 NOTICE），本仓库增补压缩解码、背压、跨源凭据剥离与 HTTPS 降级拒绝。
- symlink 与硬链接被系统拒绝时，分别回退为递归复制和排他复制；不改变 HOME，不伪造原生子进程。
- 手机 profile 明确禁用 shell/PTY、外部打开、桌面目录选择器和相关 UI；禁用项在界面与状态中可见，不冒充可用。

## 本机验证

```sh
node --test tests/harmonyos-jitless-compat.test.mjs tests/harmonyos-host.test.mjs
DSH_HOST_RUNTIME="$PWD/output/harmonyos-toolchain/dsh-runtime" \
  node --jitless harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs --self
```

2026-10-22 已通过：普通 Node 与 `node --jitless` 均返回 `BOOT_PASSED`，认证探测成功，ArkTS/native 编译与签名 HAP 构建成功。设备端闭环见 VERIFICATION.md。
