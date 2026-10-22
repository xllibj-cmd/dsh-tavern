# 鸿蒙手机安装与卓易通兼容性核查

核查日期：2026-10-20。仅文档与源码研究，未做鸿蒙真机验证。

## 结论

- 当前项目推荐独立 Android APK，要求 Android 11+、ARM64。先部署内置环境，再联网安装酒馆；无需另外安装 DSHA 或 Termux。[项目当前 README](https://github.com/flizzywine/dsh-tavern#android)、[Android 安装文档](https://github.com/flizzywine/dsh-tavern/blob/main/docs/android-install.md)
- DSHA 官方 README 的“已知限制”将“卓易通 / 鸿蒙 anco”列为“未验证”，说明为“理论可行，尚无真机回归”。这既不是明确不兼容，也不是已验证可用。[DSHA 已知限制](https://github.com/DSH-APP/DSHA#已知限制)
- 酒馆 Android 包不是纯网页壳，复用 DSHA 的 Ubuntu、Node 和 DSH 环境。推断：APK 安装成功仅证明安装阶段通过，还须验证环境部署、子进程启动、网页进入、模型生成和重启后数据保留；具体卓易通兼容结果依机型与版本。[APK 架构说明](https://github.com/flizzywine/dsh-tavern/blob/main/android/apk/README.md)、[DSHA 架构](https://github.com/DSH-APP/DSHA#架构)
- 不依赖安卓兼容环境的路径是电脑/服务器运行、鸿蒙浏览器访问。项目当前 README 指示安装 dsh-pocket，在“设置 → 手机访问”选择局域网或公网扫码；服务器路线另列 dsh-webui-auth。[手机远程访问](https://github.com/flizzywine/dsh-tavern#手机远程访问)

## 建议操作

1. 需手机本地运行：从项目当前文档链接下载 APK；在卓易通允许本地 APK 安装的前提下尝试安装，不假定所有 APK 均可安装。[当前 APK 下载入口](https://github.com/flizzywine/dsh-tavern/releases/latest/download/dsh-tavern-android-release.apk)、[卓易通常见问题](https://www.droitong.com/CommonQues.html)
2. 保持应用前台完成首次部署及联网安装，配置模型，导入一张人物卡，验证生成；退出重进后检查存档。以上为建议验收步骤，不是本次实测结果。
3. 若主要需求是手机游玩，优先考虑浏览器连接电脑的方式；运行服务的电脑仍需开机并保持联网。

## 版本边界

本地 checkout 为 `1d9a5a83`，其文档仍引用 v2.1 APK 与 DSH 0.1.5；核查到的线上 main 文档已使用新的独立 APK 入口，并列出 DSHA v0.2.0-rc2。安装建议以线上当前文档为准，未拉取、变基或修改现有程序代码。远程文档会继续更新，不能把这份日期快照视作永久版本约束。
