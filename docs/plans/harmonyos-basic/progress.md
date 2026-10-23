# Progress

## 2026-10-23
- 用户批准实施下一阶段；创建计划，平行只读调查 profile/依赖与导入/存储接入点。
- 尚未改动手机、签名配置或旧数据；尚未完成本轮运行验收。
- 原始三个鸿蒙回归本轮 19 pass / 0 fail / 0 skip（node --test）。项目测试入口初次缺 yaml；按锁文件 ignore-scripts 安装完成，未修改锁文件；随后切回项目选择文件入口。
- 离线安装缺 tarball，按现有锁文件在线安装解决；未更改全局配置。
- 新增分段 boot trace 与真实客户端挂载/Connection generation 回执；未认证401、陈旧bootId拒绝、断连撤回ready的真实集成回归通过。
- 新增独立脱敏 boot-metrics.json，用于真机计时，避免读取带认证URL的node-status.json。
- 本机诊断HAP构建成功；待覆盖安装/真机运行。手机debug命名空间在启动一段时间后恢复，未改权限。
- 同一手机旧三个home和dsh-runtime目录均实查存在；现有签名 install -r 成功，未卸载，未迁移或删除数据。
- 原宿主+新就绪回执12项回归通过（含真实认证路由）。自动启动/重入保护 ArkTS 构建通过。
- 准备一次180s诊断冷启动（不算5x60s验收），只读取 boot-metrics.json，不读原始node-status认证URL。
- 新Tavern候选 v2 本机真实boot + Chrome412px页面挂载 + generation=1回执通过，0 pageerror，约4.10s（仅Mac）。
- 前端捕获宿主能力声明：消息和开场按静态文本显示、脚本构建/执行入口拒绝、iframe无allow-scripts；默认桌面相关7项回归通过。
- 后端真实RPC导入JSON/PNG普通卡、绑定静态书、开局、复杂卡保留并阻断、native请求复查、存储单所有者/关闭重开等18项相关回归通过。
- 原载荷真机分段：plugins132958ms，authentication63ms，挂载后disconnected；一次180s诊断未通过，未手动重连。
- 已本地提交性能与loopback候选补丁 779d53c4；追加linked patch input保护 bcd7641d；均未推送。
- 宿主/nonce工具/前端边界/桌面相关定向回归28/28通过，无skip；P2原有测试仍通过。
- 真实完整Tavern浏览器闭环暴露手机allowlist漏掉只读getResourceWorkspace、手机owner与未禁用桌面updater子store冲突，已修订；继续验证原生前台流式与重启恢复，不将shell-only烟测当成完整通过。
- 分块本地提交：52f4f6c2宿主就绪/nonce验收，c0bcb6ea手机Tavern profile staging，fed565e9前端静态限制，ddc560d4手机静态结算，b6372afc完整闭环测试。均未推送。
- 完整候选v12本机闭环与50项定向回归通过。手机在准备传输完整候选前断开（hdc list targets为空），未执行最终5次验收；已准备约60MB候选包。
- 审查修复提交：c1789add对话正文惰性化，058c7670宿主停止提示，cd0f7607测试替身与skip保护。
- 最终候选v12包含静态运行时正文修复；用户输入包含<% run() %>的完整UI/原生Session/合成模型闭环通过。
- 手机仍处于断开状态，最终5次<=60秒真机验收未执行。
- 真机v12最终验收：5次冷启动 13476/12265/10741/12286/12296 ms，全部≤60s，accepted=true；无手动重连。后台Home再返回与重复拉起均保持同一PID/bootId，未重复初始化Node。
- 真机截图与脱敏验证JSON已保存；旧P2载荷和三个home实查仍在。真实模型调用与用户手动文件选择导入仍未执行。
