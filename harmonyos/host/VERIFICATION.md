# P2 Host 验证（2026-10-23，HarmonyOS 7.0.0.109 sp10）

> 本文是早期P2技术验证历史，不代表当前发行能力或本轮真机结果。后续基本玩法见 VERIFICATION-BASIC.md，v13启动历史见 VERIFICATION-OFFLINE.md，本轮可靠性缺口见 [可靠性记录](VERIFICATION-RELIABILITY.md)。

## 结论

**独立原生宿主的技术闭环通过；尚未达到完整 Tavern 手机发行版门槛。**

最终安装包在真机运行 OHOS Node 24.2.0 / openharmony / arm64，锁定 DSH 0.1.5-rc.2，未使用卓易通、proot、CLI 子进程或模拟服务。

## 已验证

| 项目 | 证据 |
| --- | --- |
| 网络兼容层 | 真机 GET/POST/SSE/Abort/FormData/http-lazy 7/7 通过；Mac 另覆盖压缩、背压、跨源凭据剥离 |
| 客户端图 | 50 entries、2 batches，bootstrap 资源真实获取成功 |
| 认证 | token → 303 → HttpOnly cookie → 首页 200，HTML 26202 bytes；导出记录中 token 已脱敏 |
| WebSocket | 真实 `/api/remote.mux` `$events` 收到 `item/ready`，非 echo 或替身 |
| HTTP RPC | 真实 `session/list` 只读请求成功；未发送模型提示词 |
| 页面 | ArkWeb 显示 DSH 首页；通用设置可打开，搜索框系统键盘输入 `P2-smoke` 成功 |
| 重启 | 覆盖安装、强制停止后再次启动仍使用同一 v2 home；Mac 两轮 boot/auth/close 验证标记保留且禁止 OS links |
| 自动化 | 3 个相关测试文件，19 pass / 0 fail；包括“HTML 200 但空客户端图”必须失败的反例 |
| 构建 | ArkTS/native、签名 HAP 成功；最终包 SHA-256 `7357e8893c189af4c09ae9a6c2af8f9dfa20672e9fa023b97262fbb66a2c6495` |

真机最终原始状态的脱敏副本：`../../docs/verification/harmonyos-p2-device-2026-10-23.json`。
截图与布局保存在本地 `output/harmonyos-toolchain/p2-*.jpeg` / `p2-*-layout.json`，不提交原始私有日志或签名材料。

## 尚存的问题与边界

1. **启动慢**：最终真机启动用时 131.145 秒，较前一轮约 139 秒；尚未做启动性能优化。
2. **初始连接体验**：ArkWeb 首次加载曾显示连接异常；手动点“立即重连”后进入真实内测提示与引导。已加入有限网页诊断；初始自动连接稳定性尚未验收，不把后端协议就绪等同浏览器自动连接无故障。
3. **移动端布局**：设置弹窗偏窄；只验证基本页面、设置和搜索输入，未覆盖全部滚动/旋转/软键盘场景。
4. **不是完整 Tavern**：当前是 DSH web profile，尚未接入完整 Tavern 插件、角色卡与世界书。没有执行真实模型对话；引导中选择“稍后配置”，没有读取或填写模型密钥。
5. **载荷预置**：HAP 未包含完整 DSH 依赖树，当前由开发机预置 `files/dsh-runtime`。
6. **独立门槛**：真实会话写入/并发安全、sharp/ImageKit 附件处理、脚本/模板独立进程隔离、锁屏长时生成均未验收。flock 单进程替身不视为完整锁契约。
7. **受控启动参数**：用户明确批准仅在独立验证包启用 `--expose-internals`。未变更鸿蒙权限或沙箱，正式发行前仍须审查内部 loader 依赖。

## 数据与工作区

- 旧 `dsh-home` 和试验 `dsh-home-harmony-v1` 保留，未删除或覆盖；稳定新 home 为 `dsh-home-harmony-v2`。
- 没有导入桌面 Tavern 数据、账号凭据或模型配置。
- 已清除临时 DEBUG 代码；正式保留的 `ui.log` 有界且脱敏。
- 仅本地提交，不推送远程。验证使用的 Mac→手机转发端口在结束时清理。

## 下一阶段

先解决启动耗时与首次自动连接，再接入 Tavern 最小插件闭环及会话持久化；随后分别推进离线载荷安装、ImageKit 附件桥、独立进程与锁屏门槛。

## 2026-10-25 后续阶段（尚未验收）

对话可靠性闭环与单局可恢复备份正在实施。已接受的 v20 全屏与启动结果是历史对照；本轮 v21 中间包曾同签名安装，仅隔离库在线首启57.511秒，不是最终包成绩；v22发现准入缺陷未安装，v23构建已中止。用户要求先完成构建，断网和最终包验收暂缓，不复用旧结果。领域/SDK适配器/合成宿主自动化不等同同机隔离或正常库验收。完整逐项状态见 `../../docs/plans/harmonyos-dialogue-backup/ACCEPTANCE.md`；所有必验门槛齐备前不标记整阶段完成。


### 当前构建候选：v25（非设备通过）

v25源码`9724651b`已完成485项相关测试、真实Mac宿主/Chrome/合成模型单局备份UI及重启闭环、SDK构建验签、与v20公共签名链连续性和715个源文件载荷一致性检查。未安装v25；v24虽构建但因导入展示问题不交付使用，已由v25修复。用户选择先完成构建，断网/系统选择器/故障恢复真机验收及正常库保留性确认仍待进行；本轮没有最终升级180秒或5次60秒成绩。详见`../../docs/plans/harmonyos-dialogue-backup/DELIVERY.md`。
