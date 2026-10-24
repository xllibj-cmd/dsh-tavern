# 手机日常使用闭环验收（2026-10-24）

## 结论

**本阶段验收完成。** 系统文件选择器导入、普通角色卡与静态世界书、前台真实模型流式对话、停止/重发、横竖屏与中文键盘、强停恢复、后台返回、旧数据保留及5次冷启动全部通过。

- 运行代码：`04f5e45a`（导入与旋转）＋`32ca4b3d`（v15载荷流水线）。HAP内载荷清单 sourceRevision 为 `32ca4b3d`。
- `81f3f3db` 仅固定开发机v14基线归档与文档，不改变已安装HAP、bootstrap或业务树。
- HAP：`../../output/harmonyos-toolchain/daily-v15/dsh-tavern-daily-32ca4b3d-signed.hap`，188389713 bytes，SHA-256 `b69918fdeb74160e5e9fbbd8108014164630c68a533e730d7fcfe4d611507043`。
- SDK `verify-app`：签名块、codesign block、权限签名与SHA-256 digest通过；debug profile，公开证书指纹 `15ff5a2ba19e4b6747ce08ab3f8ddf9c2c4d367bf7d269ce4ec060c1ab74f003`。未读取私钥/密码。
- 运行时 `dsh-tavern-runtime-v15-152ccfe0`：31,230文件、260,444,199字节，树哈希 `f86379a1633d1a4e938d433b147af7b47d50bc15cbbf3bfbd0b960d016fff0d9`；归档哈希 `152ccfe0f2dbc7936c95b87e8b91e05aa32410aca9934446ef476d39de30d464`。
- 构建链：生成客户端check → v15固定源刷新/锁校验 → 仓库代码逐文件镜像门禁 → USTAR打包 → DevEco签名 → 13个bootstrap逐字节校验。ArkTS“函数可能抛异常”警告保留，不作为真机成败证据。

## 本机测试

- 相关自动化：43 pass / 0 fail / 0 skip。显式启用真实业务闭环：3 pass / 0 fail / 0 skip，合计46项。
- 真实macOS app-boot/Tavern/Chromium/native Session＋合成模型五阶段：v15基线10.324s、v16升级9.665s、未确认候选退出、回退4.891s、再次冷启动4.377s。卡/静态世界书/Session/chatId保留，世界书内容进入模型请求。
- 带refresh标记但仓库代码漂移时，打包在产出前失败 `RUNTIME_SOURCE_DRIFT`；不能只换原生壳或复用陈旧前端。
- 桌面移动布局浏览器夹具因开发宿主包缺失未运行，不计为通过；本阶段横竖屏/键盘以真机用户操作验收。

## 真机安装与性能

| 项目 | 结果 |
| --- | --- |
| 设备 | 同一手机，OpenHarmony 7.0.0.111(SP8C00E100R5P6)，debug包 |
| 覆盖安装 | `install bundle successfully`；不卸载、不清数据 |
| 安装状态 | 装前v14/v13；装后confirmed v15/v14，attempts=2，无错误 |
| 升级首启 | 51.668s≤180s，无手动重连；runtime-install阶段36.867s |
| 5次冷启动 | 17.610/17.958/16.350/17.308/15.463s，全部≤60s，accepted=true |
| 全量校验 | 每次启动执行；最新显式verifyMs=3.453s，计入启动耗时 |
| 强停恢复启动 | 18.411s，单样本passed（采集器固定5次门槛故accepted=false，不表示失败） |
| 后台返回 | PID/bootId/host目录不变，前台页面恢复 |

5次启动均有唯一coldStartId/bootId，先确认旧进程停止、后确认新进程存活，自动Connection与业务回执匹配。

## 手动导入与真实业务

用户在本轮会话中逐项确认：

- JSON普通卡 `dsh-daily-json-card.json`：导入成功并看到新卡。
- 静态世界书 `dsh-daily-worldbook.json`：导入成功，系统选择器只显示JSON。
- PNG普通卡 `dsh-daily-png-card.png`：导入成功并看到PNG卡/头像。
- 坏JSON `dsh-daily-bad.json`：明确报错，原数据完好，无半成品。
- 重复导入JSON卡：提示重复，原卡完好。
- 新卡绑定“日常验证静态世界书”并进入开场。
- 中文键盘、横屏、转回竖屏：输入区/候选可用，未发送草稿保留。
- 真实模型：用户主动发送“城门关了吗？”，流式出现后停止有效；再次发送“城门和旅人徽记的情况分别是什么？”，生成中横竖屏旋转，回复完整且未重复发送。未读取、代填密钥或自动发送。
- 强停重开：新卡、世界书绑定、停止轮次、完整回复历史全部恢复，无重复丢失。
- 旧正常库“鸿蒙测试 · 城门旅人”：旧卡、世界书和历史均正常。

## 证据与边界

### 2026-10-24 启动布局修复

用户报告“app启动后ui界面只显示在下半屏”。根因是 `showNativeStatus` 默认开启，认证 Web 就绪后240vp安装诊断区仍占据上方布局。`780e5ff5` 在首次拿到认证页面时自动收起诊断区；后续500ms状态轮询不会关闭用户手动重新打开的面板，宿主停止时重新展示诊断。

- 当前推荐HAP：`../../output/harmonyos-toolchain/daily-v15-layoutfix/dsh-tavern-daily-780e5ff5-signed.hap`，188,389,478 bytes，SHA-256 `618aa0192c78e90b84af69f6a4a1f8cfdc28fe31181ffebe156d92116e27deb2`。
- SDK verify-app、13个bootstrap文件校验和23项相关UI回归通过。
- 同机覆盖安装成功；冷启动48.892s≤180s，安装状态confirmed，当前 `v15-20e94a6a`、上一成功 `v15-152ccfe0`，无错误。
- 真机布局：诊断区不可见；原生按钮栏y=150/高120px；Web y=294、1854×1320px，高度占整屏83.06%。用户确认“已恢复完整，仅顶部一条原生按钮栏”。
- 该修复只改变原生界面布局；业务运行树哈希不变，不卸载、不清数据、不读取密钥。

主索引：`../../docs/verification/harmonyos-daily-device-2026-10-24.json`；本机与业务证据见 `harmonyos-daily-local-2026-10-24.json`，采集器原始JSON见同目录 first-start/five-cold-starts/recovery-start。只保存脱敏结果，不提交认证URL、原始布局dump、手机日志、密钥或签名配置。

HDC共享存储对测试夹具写入返回permission denied；改由用户AirDrop传入并由系统选择器显式选择。临时可访问性布局均已删除。

不新增动态脚本/插件、任意路径或命令接口；不把Worker称为进程隔离。既有重型物化同条件120秒超时仍单独未通过，不宣称全仓库测试通过。按功能本地提交，不推送。
