# DSH Tavern 鸿蒙迁移 P0 依赖闭包审计

日期：2026-10-22。数据源：`config/cli-runtime/package-lock.json`（lockfileVersion 3，585 个包，根依赖 `@deepseek-ai/dsh@0.1.5-rc.2`）。静态审计，未安装、未运行。

## 结论

1. **P2 启动入口 `@deepseek-ai/dsh-app-boot@0.1.5-rc.2` 无任何原生依赖**：仅 dsh-atomic-write、dsh-package-manifest、js-yaml、resolve.exports（peer 均为纯 JS）。鸿蒙宿主应以 app-boot 程序化启动，绕过 `@deepseek-ai/dsh` CLI 主入口。
2. `@deepseek-ai/dsh` CLI 主入口直接依赖 `node-addon-require-builtin`（平台变体仅 darwin/linux/win32，无 OHOS），CLI 路径在鸿蒙上不可用。
3. `dsh-base` / `dsh-sdk-minimal` 以**硬依赖**（非 optional）包含 `dsh-subprocess-local`；但 cordis 插件按配置加载，手机端插件清单必须排除终端/子进程类插件，未加载即不需要其原生模块。

## 原生风险闭包（无 OHOS 平台变体）

| 依赖 | 引用方 | 鸿蒙处置 |
| --- | --- | --- |
| `node-pty` | dsh-subprocess-local | 排除（手机端无终端需求） |
| `koffi`（有 android-arm64，无 ohos） | dsh-fs-local、dsh-session-persistence-jsonl、dsh-subprocess-local、dsh-host-directory-picker-native、dsh-sandbox-windows-acl、dsh-win32-process | 需逐个确认加载时机；会话 JSONL 持久化若硬性加载则需 OHOS 构建或替代 |
| `sharp` + `@img/sharp-*` | dsh-attachment-local | 排除附件图像处理或用纯 JS 解码替代 |
| `@vscode/ripgrep` | dsh-tool-fs-search | 排除 fs-search 插件 |
| `@deepseek-ai/node-addon-system-*` | dsh-subprocess-local 等 | 仅 darwin/linux/win32；子进程类功能整体不可用（与 P1 结论一致） |
| `node-addon-require-builtin-*` | @deepseek-ai/dsh CLI 入口 | 不走 CLI 入口 |
| `dsh-win32-process` | windows 沙箱 | 不适用 |

## 对既定方案的影响

- P2 以 `dsh-app-boot` + 最小插件清单启动的路线成立；启动配置需在 Mac 构建期生成并预解析依赖树，手机端不跑 npm/pnpm/git。
- P1 已证实 NativeChildProcess 被设备禁用；本审计再次确认 DSH 侧所有子进程/终端/沙箱插件在手机端必须整层排除，而非修补。
- `dsh-session-persistence-jsonl`（koffi）是否在最小清单内被硬加载，是 P2 第一个要实证的点；若被加载且失败，需要 OHOS 版 koffi 或改用仓库自带的文件持久化。

## 未验证边界

- 本审计只读 lock 文件，未确认各 dsh 包 `package.json` 的 engines/os 字段与 require 时机；结论需 P2 真机启动验证。
- 未审计 `@earendil-works/pi-ai` → `@google/genai` 的 install script 在鸿蒙 jitless 下的行为（模型 provider 层，P2 后再查）。

