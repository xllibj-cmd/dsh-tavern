<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/flizzywine/dsh-tavern/main/docs/assets/brand/dsh-tavern-lockup-on-dark.svg">
    <img src="docs/assets/brand/dsh-tavern-lockup.svg" width="360" alt="DSH 酒馆">
  </picture>
</p>

# DSH Tavern

**基于 DSH（DeepSeek Harness）的 Agent 酒馆。兼容 SillyTavern 生态，人物卡导入就能玩。**

更快 · 更稳 · 更鲜活 · 所有模型都能用 · 手机也能玩

[![观看 3 分钟实机演示：兼容酒馆生态，更快、更稳、更鲜活](docs/images/readme/promo-video.jpg)](https://www.bilibili.com/video/BV1MHaU6NE7S/)

[下载安装](#快速开始) · [使用文档](https://flizzywine.github.io/dsh-tavern/) · [宣传视频](https://www.bilibili.com/video/BV1MHaU6NE7S/) · [讨论区](https://github.com/flizzywine/dsh-tavern/discussions) · [Discord 交流群](https://discord.gg/hYAEjKnpra)

- **兼容 SillyTavern 生态**：人物卡、世界书、预设、正则美化、MVU、酒馆助手脚本，导入就能用。
- **更快**：一轮约 10 秒，缓存命中率 95% 以上。
- **更稳**：状态栏不再掉格式。变量由后台按规则结算，每轮附更新结果，失败可单独重试；更新与重装都保留数据。
- **更鲜活**：同样的模型、同样的预设，比原版酒馆更有活人感。因为前台模型只管写正文，变量结算等任务性工作交给后台模型。
- **手机也能玩**：Android 手机直接安装；电脑上运行的酒馆，手机扫码就能远程游玩。

## 本仓库说明

> 这一节说明本仓库自己的情况，方便换设备后接着开发。其余内容是上游 README，原样保留。

### 项目来源

- 上游：[flizzywine/dsh-tavern](https://github.com/flizzywine/dsh-tavern)，GNU AGPL v3（见 `LICENSE`），当前版本 2.7.0。
- 本仓库：[xllibj-cmd/dsh-tavern](https://github.com/xllibj-cmd/dsh-tavern)，私有，`main` 对应本地分支 `codex/harmonyos-native-probe`。它在上游 `main`（`1d9a5a83`）之上多 200 多个提交，主要是鸿蒙原生宿主和手机端适配，代码在 `harmonyos/`、`tavern-plugin/src/client/features/mobile-*.js` 和 `tavern-plugin/lib/domain/mobile-*.js`。

### 主要功能

桌面和 Android 的功能见下文，这里只列本仓库为鸿蒙手机与鸿蒙 PC（2in1）加的部分：

- **独立鸿蒙应用**（包名 `io.github.flizzywine.dshtavern.host`，支持 `phone`、`tablet`、`2in1`）：进程内嵌入 OHOS Node 24.2.0，用 DSH 0.1.5-rc.2 的 app-boot 启动酒馆，ArkWeb 通过回环地址连接这个服务，不依赖卓易通、proot 或电脑。
- **鸿蒙手机上的日常操作（`harmonyos-basic`）**：
  - 角色卡（`.json` `.png` 与静态 `.dshcard`）和世界书经系统文件选择器单选导入，可以编辑，卡库可管理；静态卡包和存档可以导入导出（`.charx` 在手机端暂禁用）。
  - 历史阅读与搜索，手动压缩与检查点恢复，对话重命名、归档、恢复。
  - 从某一轮回复直接创建独立分支（回复行末的分支图标）。
  - 沉浸式全屏、横竖屏、安全区与中文键盘；切后台自动按需申请 `DATA_TRANSFER` 长时任务并在回前台时释放；升级失败可以在下次启动时重试或回退。
- **鸿蒙 PC（2in1）上的完整桌面能力（`harmonyos-desktop`）**：
  - 原生自由窗口（保留系统标题栏与最小窗口尺寸限制、主题容器色同步、存档保存期间关闭拦截保护）。
  - 开放完整桌面能力：卡片工作台、MVU、酒馆助手脚本、完整聊天历史与桌面分叉、`.charx`/多选文件导入、实体键盘发消息保焦与滚动条拖拽阅读。
  - 服务端 EJS 提示词模板通过 `worker_threads` 通道（`MessageChannel` + 4B `SharedArrayBuffer` 同步历史通道）在进程内执行，无需 `child_process.fork()`。

### 适配情况

| 平台 | 状态 |
| --- | --- |
| Windows / macOS / Linux | 上游支持，安装见下文「快速开始」。本仓库没有重新验收。 |
| Android | 上游经 DSHA 支持。本仓库没有验证。 |
| 鸿蒙手机（Phone） | 自建验证包（debug 签名），在单台手机上实测过，已完成后台轮询/首启校验/安全区与 `DATA_TRANSFER` 长时任务优化。 |
| 鸿蒙 PC（2in1） | 已完成自由窗口、完整桌面能力解耦与 `worker_threads` 模板通道改造并通过单测及 SDK 26 类型检查，待完整 HAP 真机回归。 |

鸿蒙部分的实测范围：

- 设备：VOL-AL00，OpenHarmony 7.0.0.115，API 26。
- 已通过：系统选择器导入角色卡和静态世界书、真实模型流式对话、停止和重发、横竖屏与中文键盘、强停恢复、升级与回退（2026-10-24，见 `harmonyos/host/` 下的 `VERIFICATION-DAILY.md` 和 `VERIFICATION-RELIABILITY.md`）。
- 最新真机包 v49（源码 `1eb978f0`，2026-12-05 构建）：首启 57.1 秒，五次冷启动 22.1–30.5 秒，隔离库里从回复创建分支的流程通过。后续已完成多端优化与 2in1 适配，**正常库的人工回归与 PC 真机回归待新包验收。**
- 已知边界：OS 应用沙箱不支持的 shell/PTY、外部打开、桌面目录选择器已禁用；图片处理用的 sharp 只有接口替身；手机端禁用动态脚本与 `.charx`，PC（2in1）开放完整桌面能力。详见 `harmonyos/host/README.md`。

### 安装要求

**桌面使用**：Node.js 22.19 以上、pnpm、一个模型服务的 API 密钥。按下文「快速开始」安装；手动安装依次运行 `pnpm install --frozen-lockfile`、`pnpm run install:tavern`、`pnpm run start:tavern`。

**鸿蒙手机 / PC 使用**：没有可下载的安装包，要自己构建 HAP。设备开启开发者模式和调试后用 `hdc install -r <包>.hap` 安装。首次启动要解压内置运行时，上限 180 秒。

**开发**：

- Node.js 22.19 以上、pnpm 11（上游文档写的是 `npm install -g pnpm@11.25.0`）、Git。
- 跑真实 DSH 集成测试要有 DSH 0.1.5-rc.2：`dsh` 在 PATH 上，或者用 `DSH_BOOT_MODULE` 指向它的 `@deepseek-ai/dsh-app-boot/lib/index.js`。
- 浏览器测试需要 Playwright 的 Chromium，或者用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定本机 Chrome；其中按需启用的用例还要 `TAVERN_BROWSER_TESTS=1`。
- 构建鸿蒙包另需 DevEco Studio 或 Command Line Tools（SDK API 26，可通过 `DEVECO_STUDIO_HOME` / `HMOS_CLT_HOME` 跨平台定位）及 `hdc`；HAP 产物校验脚本 `verify-host-artifact.mjs` 已纯 Node 实现，不再依赖 Python 3。

### 从其他设备继续

```bash
git clone https://github.com/xllibj-cmd/dsh-tavern.git
cd dsh-tavern
pnpm install --frozen-lockfile
node bin/build-tavern-client.mjs --check
node bin/test-tavern.mjs tests/mobile-fork-ui.test.mjs
```

- **客户端源码**在 `tavern-plugin/src/client/**`，改完运行 `node bin/build-tavern-client.mjs` 重新生成 `tavern-plugin/lib/client.js`，生成文件一起提交。`--check` 只确认两者一致。
- **测试**只跑相关的文件，全量约 3 分钟，发版时才跑。已知问题：`tests/harmonyos-tavern-runtime.test.mjs` 有一例在复制同步盘上的目录时会卡住；`harmonyos-safe-insets-browser` 已移除本机临时路径硬编码并改为按 `TAVERN_BROWSER_TESTS=1` 启用。
- **鸿蒙包**不能只靠克隆出来的仓库构建，下面几样不在 Git 里：
  - `output/harmonyos-toolchain/daily-v15/baseline-v14-runtime-payload.tar.gz`（58 MB）：运行时的基线归档，哈希固定在 `harmonyos/host/tools/prepare-daily-runtime.mjs` 里，换设备时要一起带走。
  - `output/harmonyos-toolchain/runtime/` 下的 `libnode.so.137` 和 Node 24.2.0 头文件：按 `harmonyos/host/runtime.lock.json` 里的地址和哈希重新下载。
  - `harmonyos/host/build-profile.json5`：个人签名配置，由 DevEco Studio 生成，模板是 `build-profile.template.json5`。证书或 profile 变了，手机上就不能覆盖安装，只能卸载重装，数据会丢，所以签名材料也要自己保管。
- **构建**的入口是 `node harmonyos/host/tools/build.mjs --runtime-sequence <序号>`，在完整检出里运行，步骤顺序见脚本本身。v40 到 v49 是在 `/tmp` 下的暂存工程里按这些步骤分步构建的；分步时 `package-runtime-payload.mjs` 的 `--source` 和 `--destination` 必须在 `/private/tmp` 下。
- **文档**：`AGENTS.md`（提交、推送、测试的约定），`CONTEXT.md`（领域术语），`docs/architecture.md`，`docs/plugin-api.md`；鸿蒙部分看 `harmonyos/host/README.md`、`harmonyos/host/INSTALLATION-OPERATIONS.md` 和同目录的各份 `VERIFICATION-*.md`。
- **同步上游**：`git fetch https://github.com/flizzywine/dsh-tavern.git main`，再合并或变基。
- **GitHub Actions**：`.github/workflows` 里是上游的工作流（Pages、运行时清单发布、Windows 安装包），在这个仓库里保持关闭。

## SillyTavern vs DSH Tavern

|           | SillyTavern                               | DSH Tavern                                                                                                  |
| --------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **上手门槛**  | ❌ 要自己配预设、正则、扩展，学习门槛高                      | ✅ 填好模型、导入人物卡就能玩，默认无需外部预设                                                                                    |
| **工作方式**  | ❌ 一口气：一个模型在一次请求里完成所有事                     | ✅ 分步：正文、变量结算、候选项各自完成                                                                                        |
| 出错重来      | ❌ 整轮重新生成，满意的部分也一起丢掉                       | ✅ 哪步出错重来哪步，正文和候选还能附上指导意见                                                                                    |
| 正文        | ❌ 写正文的同时要记住各种格式要求，注意力被分散                  | ✅ 前台专心写正文                                                                                                   |
| 状态栏       | ❌ 每一轮都要求模型重新输出状态栏，写长了容易掉格式                | ✅ 状态栏固化：MVU 版由固定模板按变量显示，不再由模型输出，绝对不会掉格式                                                                     |
| 候选项       | ❌ 写正文的同时还要兼顾生成候选项，注意力涣散，还可能掉格式            | ✅ 和正文任务拆分，专注生成候选项；通过工具提交并校验，显示在固定面板，绝对不会掉格式                                                                 |
| **剧情规划**  | ❌ 没有剧情规划，走向全靠模型临场发挥                       | ✅ 多种方式规划剧情：<br>① 剧本模式，沿剧本主线发展<br>② 注入 Guide，临时规划剧情走向<br>③ 候选项自动规划下一步，避免剧情停滞                                 |
| **记忆**    | ❌ 靠压缩总结提前猜测需要什么记忆，提前注入，难以预测真实需求           | ✅ 内置记忆检索工具，需要什么记忆，Agent 自行检索原文                                                                              |
| 缓存与速度     | ❌ 未考虑缓存利用：世界书条目内容一变化，缓存就失效                | ✅ 缓存命中率 95% 以上，一轮约 10 秒                                                                                     |
| 写作方法      | ❌ 写进预设，每轮常驻提示词                            | ✅ 写成 Skill，按场景调用                                                                                            |
| **边玩边改卡** | ❌ 想排错或按喜好调整，都要自己翻人物卡、世界书、正则，逐项手改          | ✅ 边玩边改：<br>① 排查错误：有问题随时交给调试 Agent，结合实际游玩记录分析并修复<br>② 调整内容：用对话告诉 Agent 哪里不喜欢，按自己的口味微调                        |
| **酒馆生态**  | ✅ 生态极其丰富：人物卡、世界书、预设、正则、MVU、酒馆助手脚本、大量第三方插件 | ✅ 兼容大部分人物卡（包括 MVU、正则、酒馆助手脚本、前端美化），世界书、预设可直接导入<br>⚠️ 不支持安装酒馆插件（DSH 插件可以装），但内置了酒馆助手、MVU、提示词模板等重要插件，足以支撑大部分人物卡 |

## 产品特色

### 剧本模式

导入小说、剧本或大纲，绑定到人物卡，就能走进原作亲历主线。剧本定方向和关键事件，你决定人物怎么走到那里，随时可以偏离。剧本按片段读取，再长的小说也不用整本塞进上下文。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#c01)

![剧本模式：正文沿剧本推进，右侧显示剧本进度与当前片段](docs/images/readme/script-mode.png)

### 长期记忆

每轮正文完整保存，Agent 需要时自己回查原文，不靠摘要硬记；配合上下文压缩，玩到几百层仍能记起开局的细节。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#d06)

### 对话式修改人物卡

不用懂卡片字段，告诉 Agent 哪里不喜欢、想改成什么样，它先给方案，你确认后才写入。也能从小说里提取人物做新卡，或用同样方式修改世界书和预设。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#h04)

![卡片模式：与 Agent 对话修改人物卡，右侧为人物卡字段](docs/images/readme/card-editor.png)

### 人物卡转 MVU 版，状态栏不再掉格式

正文里的状态栏老是掉格式？让 Agent 把人物卡转成 MVU 版：前台只写正文，变量由后台按规则结算，状态栏常驻右侧，原卡图片和设定都保留。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#h07)

### 自助调试 Agent

正则没生效、美化显示不对、状态栏没更新？在右侧展开「遇到显示或生成问题？」，点「交给卡片 Agent 调试」，Agent 会读取这局的实际游玩记录和日志，分析原因并修改相关资源，不用自己翻配置猜问题。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#h08)

### Guide：给这一局注入上下文指引

想要的写法、节奏或剧情走向写成一条 Guide，比如“多写心理活动，对白不超过三句”“好感度涨得慢一点”。它会注入上下文，之后每轮正文、候选和变量结算都会参考，不用每次重复。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#b09)

### 带意见重写

不满意这轮回复，写上哪里要改，比如“保留事件，但减少旁白解释”，只重写这一轮，比反复抽卡更可控。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#b07)

![带意见重写当前正文，右侧为本局 Guide](docs/images/readme/rewrite-body.png)

### 后台人物设计

重要人物登场时，后台为其设计完整档案：动机、性格、外貌、说话方式、与主角的关系，之后反复出场都按同一套设定来，不会前后走样。已有设定直接复用，不重复造人。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#d10)

### 写作 Skill

把写作教程或喜欢的样文交给 Agent，提炼成场景写作 Skill，比如打斗、悬疑、感情戏各有一套写法；游玩时模型按场景自动选用。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#m04)

### 支持插件生态

插件分两类：

**DSH 插件**：酒馆运行在 DSH 上，可以直接安装其他 DSH 插件一起使用，例如手机访问的 [dsh-pocket](https://github.com/shaobeichen/dsh-pocket)、远程登录认证的 [dsh-webui-auth](https://github.com/Yuuz12/dsh-webui-auth)、语音朗读插件等。缺什么能力，也可以让 Agent 帮你写一个自定义工具。[了解更多 →](https://flizzywine.github.io/dsh-tavern/#m07)

**DSH Tavern 专属插件**：为酒馆游玩专门开发的插件。社区已有：

| 插件                                                                           | 作用                                 |
| ---------------------------------------------------------------------------- | ---------------------------------- |
| [dsh-tavern-image](https://github.com/weixinlll/dsh-tavern-image)            | 剧情自动配图，支持 ComfyUI、NovelAI、Gemini 等多平台，带人物库 |
| [dsh-card-updater](https://github.com/flizzywine/dsh-tavern/discussions/149) | 卡片更新器，作者发布新版时提醒你                   |
| [dsh-wrongbook](https://github.com/flizzywine/dsh-tavern/discussions/150)    | 错题库，按人物卡记下调试踩过的坑                   |
| [动态世界书生成](https://github.com/flizzywine/dsh-tavern/discussions/147)          | 后台结算时生成世界书条目                       |

以上均为社区作者开发，更多插件见[讨论区的 Show and tell](https://github.com/flizzywine/dsh-tavern/discussions/categories/show-and-tell)。

## 看看实际效果

**MVU 状态栏**：人物状态随剧情变化，正文下方可查看本轮更新了什么。

![MVU 人物卡的变量更新结果与右侧酒馆状态栏](docs/images/readme/mvu-status-panel.png)

**小手机**：带小手机的人物卡也能用。

**场景插画**：为当前剧情配一张图。

![公开灯塔案例的场景插画与完整产品界面](docs/images/readme/scene-image-product.png)

## 快速开始

### Windows

**方式一：一键安装包（推荐）**

**[下载 Windows 安装包](https://github.com/flizzywine/dsh-tavern/releases/download/v2.6/DSH-Tavern-Desktop-2.0.13-x64-Setup8.exe)**（x64），双击运行，保持联网，按提示完成。以后从桌面「DSH Tavern」快捷方式打开，无需另装 Node.js 或 DSH Desktop。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-2)

**方式二：借助 DSH Desktop**

先安装 **[DSH Desktop 2.0.13](https://github.com/anywhere-labs/dsh-desktop/releases/tag/v2.0.13)**，在 **设置 → 通用设置 → 打开 DSH 终端** 中运行下面的命令，完成后重启 Desktop，选择 **tavern** Profile。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-3)

```powershell
$env:DSH_TAVERN_HOST='desktop'; $tavernInstaller=[Text.Encoding]::UTF8.GetString((New-Object Net.WebClient).DownloadData('https://cdn.jsdelivr.net/gh/flizzywine/dsh-tavern@main/install.ps1')); Invoke-Expression $tavernInstaller
```

**方式三：命令行**

需要 **Node.js 22.19+**，在 PowerShell 中运行，安装后自动打开网页，以后用 `dsh-tavern open` 打开。[详细说明 →](https://flizzywine.github.io/dsh-tavern/#a02--section-4)

```powershell
$env:DSH_TAVERN_HOST='cli'; $tavernInstaller=[Text.Encoding]::UTF8.GetString((New-Object Net.WebClient).DownloadData('https://cdn.jsdelivr.net/gh/flizzywine/dsh-tavern@main/install.ps1')); Invoke-Expression $tavernInstaller
```

### macOS

先安装 **[DSH Desktop 2.0.13](https://github.com/anywhere-labs/dsh-desktop/releases/tag/v2.0.13)**，在 **设置 → 通用设置 → 打开 DSH 终端** 中运行：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/flizzywine/dsh-tavern@main/install.sh | DSH_TAVERN_HOST=desktop sh
```

完成后重启 Desktop，选择 **tavern** Profile。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-3)

### Linux

需要 **Node.js 22.19+**，在终端运行：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/flizzywine/dsh-tavern@main/install.sh | DSH_TAVERN_HOST=cli sh
```

安装后自动打开网页；以后用 `dsh-tavern open` 打开。[详细说明 →](https://flizzywine.github.io/dsh-tavern/#a02--section-4)

### Android

**方式一：一键安装（推荐）**

**[下载 Android APK](https://github.com/flizzywine/dsh-tavern/releases/download/v2.1/dsh-tavern-android-release.apk)**（Android 11+、ARM64），安装后打开，点击启动，首次保持联网等待自动安装完成。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-5)

**方式二：借助 DSHA**

已在用 **[DSHA](https://github.com/DSH-APP/DSHA/releases)** 的，可以在 DSHA 中安装并启动酒馆。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-6)

### 手机远程访问

酒馆跑在电脑或服务器上，用手机浏览器也能玩。[详细说明 →](https://flizzywine.github.io/dsh-tavern/#a02--section-10)

- **电脑运行、手机扫码**：Desktop 版已自带 [dsh-pocket](https://github.com/shaobeichen/dsh-pocket)，在 **设置 → 手机访问** 选择局域网或公网，扫码即可。
- **服务器部署、账号登录**：安装 [dsh-webui-auth](https://github.com/Yuuz12/dsh-webui-auth)，为远程网页加上登录认证。

### 开始游玩

在 **设置 → 模型** 填入模型服务和 API 密钥（任意模型都可以，本地模型也行），导入人物卡就能开局。[图文教程 →](https://flizzywine.github.io/dsh-tavern/#a02--section-7)

**更新与重装：**在酒馆里点「更新到最新版」即可更新。需要重装时，重新运行原来的安装包或命令，只替换程序，人物卡、聊天和设置都会保留。[详细说明 →](https://flizzywine.github.io/dsh-tavern/#a02--section-9)

安装失败时看[常见故障](https://flizzywine.github.io/dsh-tavern/#a02--section-11)；macOS 命令行安装、已有 DSH 的[插件安装](https://flizzywine.github.io/dsh-tavern/#plugin-installation)等见[完整安装指南](https://flizzywine.github.io/dsh-tavern/#a02)（宿主适配 DSH **0.1.5-rc.2**）。

### 测试版：DSH 0.2.1 官方桌面

如需参与新宿主适配测试，可额外选择[测试版安装方法](https://github.com/flizzywine/dsh-tavern/blob/0.2.1%E7%89%88%E6%9C%AC/README-0.2.1-rc.2.md) · [测试版说明](https://github.com/flizzywine/dsh-tavern/releases/tag/v2.7.0-dsh0.2.1-test.2)。目前仅支持官方 DeepSeek Harness **0.2.1-rc.2** 桌面版（macOS / Windows），支持从旧命令行版及自定义目录备份、校验并迁移数据；暂不支持 DSHA、独立命令行或社区 Desktop。

## 交流与反馈

欢迎交流使用经验、分享人物卡或反馈问题：

- **[GitHub Discussions](https://github.com/flizzywine/dsh-tavern/discussions)**：任何人都可以直接发帖。
- **[Discord](https://discord.gg/hYAEjKnpra)**：DSH Tavern 交流频道，任何人都可以加入。

除 Discord 外，本项目没有官方的 QQ 群、微信群或其他群聊。

反馈故障时，可从对话顶部的“日志”下载执行记录；分享前请检查其中的对话和附件隐私。

## 用户怎么说

[![用户反馈：同样预设下比酒馆更有活人感，速度也更快](docs/images/readme/testimonials/more-alive-and-faster.jpg)](docs/images/readme/testimonials/more-alive-and-faster.jpg)

[![用户反馈：游玩五六百层后，仍能记起开局物品的来历](docs/images/readme/testimonials/long-chat-memory.jpg)](docs/images/readme/testimonials/long-chat-memory.jpg)

[![用户反馈：长局 184 轮仍保持 99% 缓存命中与 272 tok/s](docs/images/readme/testimonials/long-session-cache-hit.png)](docs/images/readme/testimonials/long-session-cache-hit.png)

[![用户反馈：会主动推进剧情，引入新角色和新事件](docs/images/readme/testimonials/proactive-story.webp)](docs/images/readme/testimonials/proactive-story.webp)

<details>
<summary>更多用户反馈</summary>

[![用户反馈：使用本地 27B 模型，体验非常良好](docs/images/readme/testimonials/local-27b.webp)](docs/images/readme/testimonials/local-27b.webp)

[![用户分享缓存命中率与几十轮游玩的实际花费](docs/images/readme/testimonials/cache-and-cost.webp)](docs/images/readme/testimonials/cache-and-cost.webp)

[![关于默认预设、回复速度与 Guide 剧情引导的反馈](docs/images/readme/testimonials/default-preset-and-guide.jpg)](docs/images/readme/testimonials/default-preset-and-guide.jpg)

[![关于使用体验的反馈](docs/images/readme/testimonials/ease-of-use.webp)](docs/images/readme/testimonials/ease-of-use.webp)

[![关于记忆系统的反馈](docs/images/readme/testimonials/memory-feedback.webp)](docs/images/readme/testimonials/memory-feedback.webp)

[![用户聊天反馈](docs/images/readme/testimonials/chat-feedback.webp)](docs/images/readme/testimonials/chat-feedback.webp)

[![关于文笔的反馈](docs/images/readme/testimonials/writing-feedback.webp)](docs/images/readme/testimonials/writing-feedback.webp)

[![社区用户对插件的反馈](docs/images/readme/testimonials/plugin-feedback.webp)](docs/images/readme/testimonials/plugin-feedback.webp)

[![用户对整体使用体验的评价与稳定版适配的询问](docs/images/readme/testimonials/overall-experience.webp)](docs/images/readme/testimonials/overall-experience.webp)

[![用户反馈：缓存命中率高](docs/images/readme/testimonials/cache-hit-feedback.webp)](docs/images/readme/testimonials/cache-hit-feedback.webp)

[![用户反馈：MVU 体验不错，喜欢按要求重新生成文本的功能](docs/images/readme/testimonials/mvu-and-rewrite.webp)](docs/images/readme/testimonials/mvu-and-rewrite.webp)

[![用户反馈：回复速度快，十几秒即可收到回复](docs/images/readme/testimonials/reply-speed.webp)](docs/images/readme/testimonials/reply-speed.webp)

[![用户反馈：特别好用，游玩体验更好](docs/images/readme/testimonials/play-experience.png)](docs/images/readme/testimonials/play-experience.png)

[![用户反馈：Agent 写作的输出质量更高](docs/images/readme/testimonials/agent-writing-quality.png)](docs/images/readme/testimonials/agent-writing-quality.png)

[![用户反馈：修改角色卡像给游戏装 MOD，改卡本身也很有趣](docs/images/readme/testimonials/character-card-editing.jpg)](docs/images/readme/testimonials/character-card-editing.jpg)

[![用户反馈：世界书和角色卡调整方便，与 DSH 语音阅读插件兼容良好](docs/images/readme/testimonials/setup-and-plugin-compatibility.jpg)](docs/images/readme/testimonials/setup-and-plugin-compatibility.jpg)

[![用户反馈：AI 修改内容方便，变量更新稳定，轻前端游玩体验不错](docs/images/readme/testimonials/ai-editing-and-variable-stability.jpg)](docs/images/readme/testimonials/ai-editing-and-variable-stability.jpg)

</details>
