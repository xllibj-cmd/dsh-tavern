# 鸿蒙基础可玩版验证（2026-10-23）

> 历史阶段记录，不是本轮可靠性或新机验收。schema2启用后本文旧P2手工修改选择文件的回退步骤失效；改用原生“下次启动回退/重试”，见 INSTALLATION-OPERATIONS.md。当前可靠性验收见 VERIFICATION-RELIABILITY.md。

## 结论

**代码实现、本机完整业务闭环、真机 5 次冷启动和后台/前台返回验收通过；真实模型调用与系统文件选择器的用户手动导入仍待用户验收。**

- 手机：OpenHarmony 7.0.0.111，`io.github.flizzywine.dshtavern.host`。
- 运行时：`dsh-tavern-runtime-v12`，profile `harmony-tavern`，数据根 `profile-data/tavern-mobile`。
- HAP SHA-256：`45a1a3b6a25e89131a96a0a99293e3dd1de240123a8f121b72f1a3e35919101b`。
- 候选归档 SHA-256：`d293db0b1d73edb332e1b3f3f5befdf10b5e2e1ffc2195b1c28b5b181dc3b196`。
- 运行时树 SHA-256：`cddfdb9c8c7e8339e9df062a33c20b7483c89fc2fde26689e3231e6f4604de19`。

## 已验证

| 项目 | 证据 |
| --- | --- |
| 真机 5 次冷启动 | 13.48s / 12.26s / 10.74s / 12.29s / 12.30s，全部 ≤60s，`accepted=true`；每次随机 `coldStartId`、独立 `bootId`，先确认旧进程停止、后确认新进程存活 |
| 就绪定义 | 后端 ready 不算通过；要求页面挂载、真实 Connection generation、Tavern 业务 RPC（能力/卡库/会话列表）成功 |
| 手动重连 | 5 次均为自动连接，无手动重连 |
| 后台/前台返回 | Home 后与返回前后 PID、host 目录、bootId 均不变，`frontendReady=true`，未重复初始化 Node |
| 普通卡/静态世界书/前台流式/保存恢复 | 本机真实 app-boot + Tavern + Chrome 412×915 + Native Session 闭环通过；合成模型分块输出，静态世界书内容进入模型请求，重启后卡/书/会话恢复 |
| 复杂内容 | JSON/PNG 原文保留并标记不可玩；JS/EJS/MVU/用户插件/未知扩展在宿主、RPC、浏览器三侧阻断 |
| 对话正文 | 用户/模型正文中的 HTML、代码块、EJS 样例按纯文本传输和转义渲染，不执行，也不使会话不可用 |
| 手机库 | `profile-data/tavern-mobile` 独立；同根第二 backend 被拒绝；关闭时排空在途请求后释放所有者 |
| 回归 | 项目相关 50/50 通过、0 skip；后台 Agent 相关 13/13 通过；完整闭环输出 `HARMONY_BASIC_NATIVE_GAMEPLAY_PASSED` |
| 数据保留 | `dsh-home`、`dsh-home-harmony-v1`、`dsh-home-harmony-v2`、`dsh-runtime`、`dsh-runtime-perf-v1`、`dsh-runtime-perf-v2` 均仍在 |

脱敏真机结果：`docs/verification/harmonyos-basic-device-2026-10-23.json`。
截图：本地 `output/harmonyos-toolchain/dsh-tavern-v12-device.jpeg`（不入库）。

## 仍未宣称通过

1. **真实模型调用**：未读取、填写或传输任何模型密钥。需要你在手机上自行配置模型并主动发送一条真实消息；完成后才算真实模型验收。
2. **系统文件选择器**：ArkTS 已接入 `DocumentViewPicker`，只允许用户显式选择 1 个 `.json` 或 `.png`；仍需一次真机手动选择文件导入验收。
3. 本轮不包含图片生成、通用附件、任意 JS/EJS/MVU、第三方插件、锁屏长时生成、离线一键安装、ImageKit 附件桥或独立进程隔离。Worker 仍不等同进程隔离。
4. 嵌入 Node 每进程仅初始化一次。若宿主线程停止，应用会明确提示重新打开应用，不在同进程伪造重启。

## 回滚

当前选择文件为 `files/dsh-host-selection.json`：

```json
{"schema":1,"runtimeDirectory":"dsh-tavern-runtime-v12","mode":"tavern"}
```

回滚 P2 只需把它改为：

```json
{"schema":1,"runtimeDirectory":"dsh-runtime","mode":"web"}
```

旧 P2 载荷与所有旧 home 均未删除。
