# 三项真机修复的独立复核

固定范围0746f6f7..37a0ee98；Standards与Spec分别只读审查，均未发现具体可复现P1/P2。审查不替代设备故障矩阵。

- Standards：旧fork宿主守卫、迁移RPC严格参数/会话映射、OHOS根目录/端口/认证隔离、新模块提取及异常安装路径；11条本机验证通过，含8类非法迁移参数。实际pinned SDK Gateway fork在Native读取前拒绝，卸载守卫正常恢复。
- Spec：实际Gateway session/fork（含Controller延迟注册）拒绝；显式迁移仅以sessionId映射旧库，不开放任意路径；稳定origin提取链及持久请求身份无自动重发。

审查时v32尚待连接安装；之后的同机安装、稳定origin真实请求重启核对和正常库成绩独立记录于DEVICE-V32.md。两位审查未改文件、读密钥、操作手机或归档、推送，任务已关闭。
