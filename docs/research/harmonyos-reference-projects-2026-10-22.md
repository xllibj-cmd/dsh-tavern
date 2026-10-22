# 两个鸿蒙 DSH 项目的借鉴评估

核查日期：2026-10-22。方法：克隆两个公开仓库并静态阅读源码和真机记录；未执行其安装、构建、自检脚本，未安装到手机。本轮不修改现有 host 代码。

## 固定快照与结论

| 项目 | 本次快照 | 对本项目的价值 |
| --- | --- | --- |
| [fellow99/dsh-desktop-ark](https://github.com/fellow99/dsh-desktop-ark) | `116132e0d224e8ebac2d008b8b2866ceaeec9950` | 首选技术参考：进程内 Node 24.2.0 + ArkWeb + jitless 网络兼容 + 宿主桥，贴近当前手机原型 |
| [QinpanWan/dsh-harmonyos-pc](https://github.com/QinpanWan/dsh-harmonyos-pc) | `30a65704555471d37bf526ce66fd1b79761e4773` | 重点参考插件排除、运行时补丁、文件系统兼容；不能把 PC 的完整工作区/命令能力直接算到手机 |

**建议按模块借鉴，不整仓替换，不因此升级 Tavern 锁定的 DSH 版本。** 我们当前锁定 DSH `0.1.5-rc.2`；第一个仓库声明使用 `0.2.1-rc.2`，第二个存在多代兼容分支，任何插件行 ID、导出和源码补丁均需按锁定版本核对。

## 一、dsh-desktop-ark：最优先可参考的内容

### 1. jitless 网络层：直接对应当前阻塞

- [payload/jitless/index.js:54–131](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/index.js#L54-L131)：仅在 WebAssembly 缺失时安装，先处理 `node:http/https` 的惰性 getter，再安装 fetch；结构化上报 installed/kept/failed，重复安装幂等。
- [payload/jitless/http-lazy-undici.js:111–167](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/http-lazy-undici.js#L111-L167)：在任何调用方读取前处理惰性导出；`globalAgent` 保持真实 Agent，`maxHeaderSize` 保持数值，避免粗暴替换破坏 HTTPS。
- [payload/jitless/fetch-shim.js:980–1049](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/fetch-shim.js#L980-L1049)：对已有 Headers/Request/Response/FormData/Blob/File 用 `Object.hasOwn` 检查而不读取；保留原生类，避免 NextResponse 继承最小 Response 替身导致认证路由 500。作者记录仍可能出现内建 undici 的 rejection，并未声称完全消除。
- [payload/jitless/fetch-shim.js:612–949](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/fetch-shim.js#L612-L949)：http/https 实现、标准 ReadableStream、signal 取消、响应关闭处理、重定向及表单能力，比我们当前整体缓存到 end 的临时实现更接近聊天流式需求。
- [payload/jitless/selftest.mjs:3–82](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/selftest.mjs#L3-L82)：普通 Node 与 jitless 两臂测试，以及 GET/POST/SSE/Abort/FormData、幂等和原生行为保留的测试结构值得采用；本轮只读，未重跑。

**对当前诊断的修正：** 上一轮手机完整栈（`host-1792678054080/native.log`）指向我们 `installFetchShim` 内的 `Object.defineProperty`（boot-server.cjs:180）触发内建 undici；此前归因于 `dsh-http-proxy` 或其他 realm 的结论没有足够证据。外部 `undici` 裸模块重定向也不等于拦截 Node 内部 `requireBuiltin`。下一轮应先最小复现“安装兼容层”这一动作，再加载 DSH，移除 WebAssembly 假对象和全局类强制替换等临时试验。

**不能原封照搬的点：** 其 fetch 实现明确不做响应背压；跨源重定向分支继承请求头，接入模型密钥前应补 Authorization/Cookie 跨源剥离测试；还需测压缩响应、超时、慢 SSE、重定向方法与请求体语义。不要把“有函数/能启动”当作 Fetch API 完整兼容。见 [fetch-shim.js:705–734](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/fetch-shim.js#L705-L734) 与 [781–834](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/jitless/fetch-shim.js#L781-L834)。

### 2. 宿主启动与 ArkWeb：比直接读日志拼 URL 更稳

- [payload/host.js:109–190](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/host.js#L109-L190)：自定义 ohos profile、程序化 runProfile、随机回环端口，通过 `ctx.connection.authenticatedUrl(origin)` 得到带认证 token 的 URL；不只探测一个任意 HTTP 响应就宣布启动成功。
- [entry/src/main/ets/app/DshRuntime.ets:52–59、153–190](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/entry/src/main/ets/app/DshRuntime.ets#L52-L190)：进程运行与业务 ready 分开；校验公告 freshness/schema/token，再探活并交给 WebView。可解决当前“node-status 已写出但 UI 仍未运行”的诊断链问题。
- [entry/src/main/ets/pages/Index.ets:81–131](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/entry/src/main/ets/pages/Index.ets#L81-L131)：同步渲染、关闭自动填充规避其测试设备的输入黑屏；主文档与子资源错误分离。这是应做手机回归的候选，不是对所有手机必须生效的定律。

### 3. 载荷、插件和原生能力替代

- [scripts/package-payload.mjs](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/scripts/package-payload.mjs) + [payload/bootstrap.js:163–200](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/bootstrap.js#L163-L200)：构建期物化普通文件、归档校验、首次解包及 SHA marker 复用。可替换我们当前开发期 hdc 推送 2.5 万文件的流程。其解包器一次 gunzip 到内存，手机大载荷应改流式或限制解压总量。
- [packages/bundle-ohos/cordis.patch.yml](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/packages/bundle-ohos/cordis.patch.yml)：平台差异放单独 bundle，通过禁用/替换上游插件行完成适配。比删除整个 node_modules 后寄希望于“暂时没加载”更可维护。
- [payload/shims/require-builtin.js:3–64](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/shims/require-builtin.js#L3-L64)：提供 `node-addon-require-builtin` 的白名单内部模块替身，依赖 `--expose-internals`。仅在锁定 DSH 版本实际需要时采用。
- [payload/shims/fs-symlink.js](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/shims/fs-symlink.js)：链接拒绝时复制，运行树本来就预物化。可借鉴，但实现应围栏到我们自有载荷目录，避免全进程无边界改 fs。
- [payload/shims/fs-link.js:3–55](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/payload/shims/fs-link.js#L3-L55)：其硬链接回退直接 rename，改变“保留源文件”和“目标存在不覆盖”语义；仅靠单进程假设不足以证明所有调用安全。酒馆应按会话发布与附件导入的不同调用点分别适配。
- [entry/src/main/ets/host/HostCapabilities.ets:154–224](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/entry/src/main/ets/host/HostCapabilities.ets#L154-L224)：ImageKit 真正执行图片解码、缩放与编码，配合 sharp 兼容表层。这条路线比在手机移植 libvips 更值得优先验证。该包 README 仍写桥是占位，但当前代码已实现；这里以代码为准，色彩、EXIF、通道数及内存上限仍需回归。

### 4. 它没有解决我们的两项硬要求

- [真机记录:5–7](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/docs/010-%E7%9C%9F%E6%9C%BA%E8%B0%83%E8%AF%95%E8%AE%B0%E5%BD%95.md#L5-L7) 明确测试在 MateBook Pro，另一台 phone 因 deviceTypes 不匹配拒装；其 [module.json5:7–10](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/entry/src/main/module.json5#L7-L10) 只有 2in1/tablet，不能直接当手机包。
- [能力清单:57](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/docs/%E9%B8%BF%E8%92%99%E7%8E%AF%E5%A2%83%E8%83%BD%E5%8A%9B%E6%B8%85%E5%8D%95-0.2.1.md#L57) 写明只声明 taskKeeping，未实现 startBackgroundRunning；PC 最小化不等于手机锁屏生成。
- [packages/subprocess-ohos/lib/index.js:31](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/packages/subprocess-ohos/lib/index.js#L31) 使用 node:child_process.spawn，不能证明本手机 NativeChildProcess 可用。其 [sandbox README](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/packages/sandbox-ohos/README.md) 明确只是策略检查、没有内核隔离。均不能替代 Tavern 脚本/模板独立进程边界。
- 构建依赖同级 ohos-node-bridge 与 deepseek-harness；不是只下载本仓库就能一键完整复现。见 [README_zh.md:59–67](https://github.com/fellow99/dsh-desktop-ark/blob/116132e0d224e8ebac2d008b8b2866ceaeec9950/README_zh.md#L59-L67)。

## 二、dsh-harmonyos-pc

### 1. 借鉴“找准调用点的小补丁”，不是执行整套 updater

- [scripts/dsh-update.mjs:155–174](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-update.mjs#L155-L174)：定位会话落盘中的 link 发布点并改 rename；有助于我们提前查出 JSONL 落盘问题，但同样必须补不覆盖已有文件、并发与崩溃恢复测试。
- [scripts/dsh-update.mjs:204–260](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-update.mjs#L204-L260)：附件遇特定链接错误时 copyFile(COPYFILE_EXCL)，对已存在附件做摘要校验；目录同步只对具体错误降级。比无条件吞错更可取，但 copy 并非原子发布，仍需读写并发与大文件取消测试。
- [scripts/dsh-update.mjs:176–199](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-update.mjs#L176-L199)：权限预设由依赖 shell 改为依赖 fs；这是无终端手机端保留文件围栏/权限 UI 的候选，不是获得任意 JS 的 OS 沙箱。
- [harmony.patch.yml](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/harmony.patch.yml) 与 [harmony-headless.patch.yml](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/harmony-headless.patch.yml)：禁用原生子进程、PTY、shell 沙箱等依赖，并注意 UI/host 两面一起调整；应重新核对 Tavern 锁版的插件 ID，而非逐行照抄。

### 2. 原生网络客户端：适合参考断线恢复，不适合改写整套酒馆前端

[client/entry/src/main/ets/service/DshApiClient.ets:1–18、469–512](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/client/entry/src/main/ets/service/DshApiClient.ets#L1-L18) 用 NetworkKit 发 HTTP RPC、WebSocket multiplex 流，登记逻辑流并在断线后重开。可参考“先取快照再接增量”的恢复结构。其注释基线为 DSH 0.1.6+，并采用修改过的本机认证，协议/RPC 名称不能直接与当前 0.1.5-rc.2 对接。我们的首选仍是 ArkWeb 复用 Tavern 前端，不改走原生 UI 重写。

### 3. 与手机内嵌方案不同的部分

- [scripts/dsh-web.sh:85–110](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-web.sh#L85-L110) 以 nohup 在终端/HNP 环境运行 Node；[移植文档:8–13](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/docs/HARMONY-DESKTOP-PORT.md#L8-L13) 亦明确客户端不 spawn Host。它不能直接替代 HAP 内嵌 Node。
- [client/entry/src/main/module.json5:7–10](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/client/entry/src/main/module.json5#L7-L10) 同样只声明 2in1/tablet。未见客户端手机长时后台运行的实现；重连、schedule 和 PC 最小化不是手机后台资格。
- [scripts/dsh-hm-install.mjs:377–415](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-hm-install.mjs#L377-L415) 安装插件仍创建 symlink；不能直接放进当前禁止 symlink 的手机沙箱。应在 Mac 构建期预编译、物化普通文件。

### 4. 明确不直接带入的行为

- [scripts/dsh-update.mjs:138–153](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-update.mjs#L138-L153) 跳过凭据文件权限检查，以及 [441–490](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/dsh-update.mjs#L441-L490) 回环免 token 签发长期 cookie：不采用。手机仍使用私有数据目录/安全存储和已有认证流程，loopback 不等于身份。
- [scripts/compat-loader.mjs:216–236](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/compat-loader.mjs#L216-L236) 的空锁实现与仅回传源码的 TypeScript 转换占位：不能当完整契约。
- [scripts/compat-loader.mjs:52–80](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/scripts/compat-loader.mjs#L52-L80) zstd-codec 回退依赖 WASM；与当前 jitless 手机不匹配。
- [DevEco bridge runner:50–75](https://github.com/QinpanWan/dsh-harmonyos-pc/blob/30a65704555471d37bf526ce66fd1b79761e4773/plugins/%40deepseek-ai/dsh-deveco-bridge/lib/runner.js#L50-L75) 的 execFile、cwd/env/timeout 是 PC 工具执行，不是手机用户脚本隔离后端。

## 建议接入顺序

1. 先为当前 Node 24.2.0 手机运行时建立“仅安装网络兼容层”的最小探针；不加载 DSH，先分清惰性接口初始化与真实请求失败。
2. 以 ark 的 jitless 模块为优先候选，做保留原生类的实现；回归流式首块、Abort、multipart、跨源密钥剥离。不要继续扩充无真实行为的 Agent/Dispatcher 桩。
3. 生成手机专属 profile/bundle（仍锁定 DSH 0.1.5-rc.2），物化可验证依赖树，保持用户数据和载荷分离。
4. 接入 ready/token 握手、ArkWeb 键盘与文件选择、ImageKit 附件桥；补独立单元和真机用例。
5. 后台长时生成和脚本/模板隔离保持独立门槛；本次仓库研究没有提供可直接关闭这两项的证据。

## 许可证与执行边界

两个仓库均有 MIT LICENSE。实际复制代码时保留原版权/许可，另登记第三方来源、commit 和修改点；Node、DSH 及各依赖继续按各自许可证处理。本报告只记录候选与源码证据，不代表已移植或已通过本手机回归。
