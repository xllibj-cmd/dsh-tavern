# 手机安装状态与恢复操作

## 日常使用

在应用顶部点“原生版本与安装状态”。摘要含当前/上一成功/候选目录、阶段、固定错误码、校验耗时和实际处理文件/字节数；未知阶段不显示假百分比。“复制安全摘要”仅复制脱敏指标与Node/V8/libuv版本，不复制认证地址、配置或模型内容。

- **下次启动重试**：写入一次性 `retry` 意图。彻底关闭应用后重新打开，从HAP校验/修复载荷缓存，再发布到全新repair目录；不会覆盖损坏目录。
- **下次启动回退**：写入一次性 `rollback` 意图。彻底关闭后重新打开，只选经过全量校验的上一成功版本。不存在时显示 `ROLLBACK_UNAVAILABLE`，不猜测版本。
- 按钮不热切换、不在同进程重新初始化Node。准备/解包/发布未试启动的中断可重做本安装器暂存；试启动未确认或超时的候选暂停自动重试。
- 首装/升级/修复180秒未就绪：宿主停止并保留错误界面，下次冷启动尝试可信回退。普通冷启动每次也全量校验代码目录；不扫描手机库或用户home。

## 状态兼容

`dsh-runtime-install-state.json` schema2为唯一状态依据。`dsh-host-selection.json` schema1保留为镜像：有效但陈旧的镜像由事务恢复；损坏JSON/非法目录明确报错，不静默重置。**schema2启用后，手工修改选择镜像不再是回退方法。**

已有schema1状态/选择迁移时先校验对应运行时。最早P2清单不含files/bytes/tree哈希时显示 `LEGACY_RUNTIME_UNVERIFIABLE`，保留原目录与数据，不凭目录存在就当作成功版本；点“下次启动重试”安装内置新版本。无可信旧版本时不承诺回退。

每次确认需要本轮bootId、认证、页面挂载、真实Connection及Tavern业务成功回执，并先持久化确认再报告就绪。重复确认不把previous变成自身。

常见错误：

| 错误 | 含义 |
| --- | --- |
| `INSTALL_STATE_CORRUPT` / `INVALID_RUNTIME_SELECTION` | 状态损坏；保留记录供排查，不手工删库“修复” |
| `CANDIDATE_INTERRUPTED` / `STARTUP_TIMEOUT` | 候选未确认/超时；自动尝试已校验当前成功版本，候选需显式重试 |
| `RUNTIME_INTEGRITY_FAILED` / `ROLLBACK_INTEGRITY_FAILED` | 当前或旧版本校验失败；停止加载，损坏目录保留 |
| `RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE` | 无可信版本且失败候选暂停，需显式重试 |
| `RUNTIME_INSTALL_SPACE_INSUFFICIENT` | 空间不足，未覆盖旧运行时；先由用户释放其他空间 |
| `ROLLBACK_UNAVAILABLE` | 没有上一成功版本；一次性意图已消费 |

## 开发机构建与验收

运行 `node harmonyos/host/tools/build.mjs`。当前准备工具依赖本机已验证归档 `output/harmonyos-toolchain/dsh-tavern-runtime-v12.tar.gz`，必须匹配工具内固定SHA-256；源物化到新的临时v14目录，打包器再次核对全树。保留原归档；缺失时不要用未知来源文件替换。构建使用现有本地签名配置，不输出其内容。

固定隔离入口**仅debug构建**：

```sh
"$HDC" shell aa start -a EntryAbility -b io.github.flizzywine.dshtavern.host \
 --ps harmonyVerificationNamespace reliability-v1 --ps harmonyColdStartId isolated-start-1
```

唯一隔离目录为应用files下 `reliability-verification-v1`，运行时、home、状态、缓存都在其中。不接受任意路径/命名空间。正常库启动不传此参数。故障注入只能针对该隔离目录；不得对正常运行时或home执行删除、篡改、清数据。

只读采集安全指标并执行独立冷启动：

```sh
node harmonyos/host/tools/verify-cold-starts.mjs --hdc "$HDC" \
 --verification-namespace reliability-v1 --runs 1 --budget-ms 180000 \
 --output output/harmonyos-toolchain/reliability-first-start.json
node harmonyos/host/tools/verify-cold-starts.mjs --hdc "$HDC" --runs 5 --budget-ms 60000 \
 --output output/harmonyos-toolchain/reliability-normal-five-starts.json
```

第一条单次首启采集不会输出“五次验收PASS”，退出状态非零应按单次sample解释；五次验收只接受第二条的五个唯一启动标识和完整业务回执。断网由用户切换；不能仅凭USB或本机HTTP成功宣称断网。


## 构建产物门禁与固定阻塞监督验收

开发机构建还需Python3供ZIP产物检查使用；`build.mjs`打包后自动运行`verify-host-artifact.mjs`，核对全部13个bootstrap文件非空、哈希/长度与源码匹配，拒绝缺失/额外/重复/链接项。签名通过不代替该检查。最终交付和本轮成绩见VERIFICATION-RELIABILITY.md。

仅在上述固定隔离debug入口、已用原生按钮写入下一次retry意图后，可额外传 `--ps harmonyVerificationFault block-startup-js`，验证候选进入持久booting后真正阻塞Node事件循环。此固定故障无任意代码/路径参数；release、正常库或非候选均不生效。原生180秒监督停止Node，界面显示STARTUP_TIMEOUT；彻底关闭后正常启动隔离入口（不再传fault）验证回退。不要在同一进程重建Node，也不要对正常库实施此故障。

本轮实际原生期限触发180004ms，随后冷启动25.021s回退；4ms调度延迟单独记录，不作为成功启动成绩。
