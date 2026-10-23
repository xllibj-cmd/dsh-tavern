# 鸿蒙本机独立安装与升级验证（2026-10-23）

## 结论

**自带完整运行时的 HAP 已在本机完成构建、覆盖安装、首次启动与 5 次冷启动验收。**

- 设备：OpenHarmony 7.0.0.111，`io.github.flizzywine.dshtavern.host`。
- HAP：`entry-default-signed.hap`，180MB，SHA-256 `e0ec6b1c4f7bac9cc25e0a1565e8039991925aab74af2dcdcab43020b5f1b8b4`。
- 内嵌载荷：`runtime-payload.tar.gz`，56MB，SHA-256 `638612b6afb26e37d80a974f3da1d91dfc326f8f523c9f3201bc0955157f6a0c`。
- 运行时目录：`dsh-tavern-runtime-v13-638612b6`。

## 已验证

| 项目 | 结果 |
| --- | --- |
| 首次自带运行时启动 | 28.131s，≤180s；`runtime-install` 13.699s，业务就绪回执通过 |
| 安装后 5 次冷启动 | 13.817s / 13.098s / 12.448s / 13.148s / 12.988s，全部 ≤60s，`accepted=true` |
| 连接 | 5 次均自动连接，无手动重连 |
| 进程 | 每次先确认旧进程停止、后确认新进程存活，PID/`bootId`/`coldStartId` 均独立 |
| 数据保留 | `dsh-home`、`dsh-home-harmony-v1/v2`、`dsh-runtime`、`dsh-runtime-perf-v1/v2`、`dsh-tavern-runtime-v12` 均仍在；新 v13 目录独立新增 |
| HAP 内容 | 仅一个 `libnode.so.137`，无重复 macOS 副本；rawfile 内含完整 USTAR/Gzip 载荷与清单 |
| 定向测试 | 离线载荷 6/6、宿主源码契约 10/10、Tavern 载荷补丁 3/3、安装器 4/4 通过 |

## 未通过或待验收

1. `tests/harmonyos-host.test.mjs` 中既有 P2 web `--self` 用例在本机超过 30s，仍停在 `plugins` 阶段；这是 P2 载荷本身的速度问题，与本阶段 Tavern 离线安装无关。
2. `tests/harmonyos-host-runtime-stage.test.mjs` 的重型“无原生载荷”用例在本机超过 120s；其余候选/链接/漂移测试通过。
3. 真实模型调用与系统文件选择器导入仍沿用上一阶段的待验收状态；本阶段未读取或填写任何模型密钥。
4. 本阶段未验证其他手机、离线分发、ImageKit 附件或锁屏长时生成。

## 回滚

当前选择文件仍为 `files/dsh-host-selection.json`。如需回退 P2，可将其改为：

```json
{"schema":1,"runtimeDirectory":"dsh-runtime","mode":"web"}
```

所有旧运行时和手机库均未删除。
