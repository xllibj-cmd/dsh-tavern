# 发现与处理

1. 当前DevEco schema允许orientation但不允许ability级resizeable；首次构建失败后移除，不用侥幸忽略校验错误。
2. OnShowFileSelectorEvent可用 getAcceptType 区分卡与世界书入口，不能只用统一 .json,.png 过滤，否则世界书入口可选PNG后端才报错。
3. AUTO_ROTATION_RESTRICTED受系统旋转开关控制，比强制AUTO_ROTATION更符合用户当前设置；旧系统失败时回退module unspecified。
4. 本机iCloud/dataless再次影响yaml与dsh-web-mobile读取。v15准备工具从固定哈希载荷重建，不用未验证的开发node_modules冒充输入；错误JSON带具体文件名。
5. v14树与当前仓库业务代码相同，因此v15业务树哈希不变；transport归档哈希因清单溯源变化而不同，安装器将其视为新候选身份。
6. 仓库镜像门禁只在refresh标记存在时启用，避免旧合成测试被迫伪造完整运行时；真正v15构建不能绕过。
7. 移动布局浏览器测试依赖缺失的开发宿主包，当前环境不能作为失败归因；保留默认skip，真机横竖屏/键盘验收不以桌面模拟替代。
8. 手机共享存储对HDC写入拒绝；用户明确授权唯一文件名后系统仍permission denied。最终由用户AirDrop传入，系统选择器可见，说明问题在HDC共享存储权限而非应用picker。
9. 可访问性布局会暴露ArkWeb地址中的认证token。本轮只保留尺寸/指定测试文本布尔结果，临时dump本机和手机均立即删除，证据不含URL。
10. verify-cold-starts的一run输出accepted=false是采集器固定requiredRuns=5，不代表样本失败；单次升级/恢复样本以status=passed和elapsedMs判定。
11. 真实模型验收完全由用户主动发送；代理只记录用户确认结果，不读取模型配置、密钥或对话正文。
12. 启动准备诊断不能在业务页面就绪后常驻占位；自动收起必须只执行一次，否则500ms轮询会赶走用户手动打开的状态面板。
