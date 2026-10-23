# 鸿蒙基础可玩版执行计划

2026-10-23 用户明确批准实施。原机继续，起点 codex/harmonyos-native-probe @ 928435e6。

## 目标与边界
普通 JSON/PNG 角色卡、JSON 静态世界书、前台流式对话、保存恢复，独立手机库。
真机连续 5 次冷启动每次 <=60s，不手动重连。保留旧数据/P2 载荷，不读密钥、不推送、不卸载旧包。
Worker 不等同进程隔离；JS/EJS/MVU/用户插件和锁屏长生成不纳入本轮支持。

## 阶段
1. [complete] P2 基线回归、分段启动计时与 bootId 前端就绪回执，诊断启动和首次连接。
2. [in_progress] 独立 Tavern 手机 profile、候选载荷、三侧能力限制（代码、50项相关回归与本机完整闭环已过；真机候选验收未完成）。
3. [in_progress] 文件选择导入/普通卡与静态世界书基本玩法（本机真实闭环已过（含用户输入EJS样例）；手机文件选择器未实机操作）。
4. [in_progress] 单存储所有者、写冲突/重启恢复、手机界面（本机存储、静态结算与重启恢复已过；手机界面待实机检查）。
5. [in_progress] 相关回归、构建签名、逐项真机验收与 5 次冷启动；本地分块提交。

预先采用计划中已认可的公共测试边界：宿主启动/认证/客户端就绪、Tavern RPC 导入与会话存储、客户端手机能力。不重做需求设计。

## 错误与限制
- 上一轮沙箱内 HDC 无法连接 server；沙箱外只读查询 1 个 target。设备身份/应用当前状态未复验。
- 签名配置存在但不读取；仅允许现有工具使用原签名，失败先报告，禁止卸载规避。

## 诊断假设（可证伪）
1. 插件图重复合成 indexed source maps：候选惰性补丁应显著缩短 plugins 阶段，认证时间不变。
2. ArkWeb navigator.onLine=false 被当成宿主不可达：loopback已可HTTP/RPC但Connection初始disconnected，手动reconnect可过；应只针对受控本机carrier调整network判断，不能假发online或自动点reconnect。
3. cookie/WS首次时序：若onLine=true但WS未就绪，应继续用真实连接代际/错误诊断，不放宽认证或超时。
