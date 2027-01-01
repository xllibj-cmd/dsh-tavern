# dsh-antigravity-gateway（内置发行副本）

- 来源：npm 包 `dsh-antigravity-gateway@0.3.0`（仓库 https://github.com/Vikrant-Aleph/dsh-antigravity-gateway ，提交 9726147500f0872afa19c49e14cfdc6d3998c95f）
- npm tarball SHA-256：`cc038c1d38e4e403a1575bf5d4017b3d3e711ff7d340c7b90bc4ee216587785a`
- 许可证：MIT，见同目录 `LICENSE`
- 本地改动：去掉 `*.d.ts` / `*.map`，未附带 `docs/` 与英文/技术文档；`package.json` 补 `dsh.compatibility.tavernApiVersion: 8`；**`lib/core/auth.js` 的 `openBrowser()` 打了一个补丁**——鸿蒙没有 `xdg-open`，上游对 `spawn()` 的 ENOENT 没有挂 `error` 监听，点「登录」时 Node 会把它当未捕获异常，整个宿主进程退出（真机表现为闪退）；补丁让 `process.platform === 'openharmony'` 直接返回 `false`（授权链接仍在设置卡片上），并给其他平台的 `spawn` 子进程挂 `error` 监听。上游仓库提交 `97261475` 仍是原样。
- 分发形态：随 dsh-tavern 鸿蒙安装包发行，首次启动复制到 `<data>/plugins/dsh-antigravity-gateway/`，**默认停用**，由用户在插件页启用。

## 风险提示

非官方、实验性、仅限个人使用。它以 Google Antigravity 官方客户端的身份调用私有端点，**违反 Google 服务条款**；社区报告 Google 自 2026 年 11 月起会对经第三方工具使用 Antigravity 的 **整个 Google 账号**实施封禁（申诉机会一次）。只使用可以承受封禁的小号。
