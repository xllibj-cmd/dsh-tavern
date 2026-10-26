# v25 构建交付（待手机验收）

**本机实现、相关测试、真实宿主UI闭环及构建验签已完成；整阶段未完成。** 2026-10-27已通过HDC同签名覆盖安装v25，未卸载/清数据；尚未启动验收。

## 交付物

- 分支：`codex/harmonyos-native-probe`
- 构建源码：`9724651babac5bb70e9ea62438ee3fbfeb536080`
- [签名HAP](</Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v25/dsh-tavern-9724651b-v25-signed.hap>)（190636467 bytes）
- [SHA256SUMS](</Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v25/SHA256SUMS>)
- [构建元数据](</Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v25/candidate-artifact.json>)
- [逐项脱敏证据](</Users/xlibj/Documents/DSH Tavern/docs/verification/harmonyos-dialogue-backup-v25.json>)
- [手机操作说明](</Users/xlibj/Documents/DSH Tavern/docs/plans/harmonyos-dialogue-backup/USER-GUIDE.md>)
- [状态兼容说明](</Users/xlibj/Documents/DSH Tavern/docs/plans/harmonyos-dialogue-backup/STATE-COMPATIBILITY.md>)
- [验收矩阵](</Users/xlibj/Documents/DSH Tavern/docs/plans/harmonyos-dialogue-backup/ACCEPTANCE.md>)

SHA-256：
```text
7489ad1988dbc6e9f401ede2a5d26a54764ab29dcaad57c74005a08f257cce69
```

本机复核：
```sh
shasum -a 256 "/Users/xlibj/Documents/DSH Tavern/output/harmonyos-toolchain/daily-v25/dsh-tavern-9724651b-v25-signed.hap"
```

## 已实际验证

- 相关485项全部通过，0失败、0跳过；只跑相关文件，锁定DSH0.1.5-rc.2及SDK Node24.14.1。
- 对话去重、版本/会话校验、提交后投影恢复、终态及旧队列防重放；不重新调用模型恢复旧请求。
- 实际v25载荷暂存树启动真实宿主和Chrome：编辑/重复提交、重生成/重复提交、认证二进制导出/上传/新局导入、原新局实际可见正文/编辑器/原生surface、再次导出及新host重启恢复均通过。
- 合成模型总调用3次（标题、初次正文、显式重生成各1）；导入、打开、重启和重复请求没有额外调用。未使用真实模型密钥或真实模型服务。
- 官方SDK验签及权限签名校验通过；公共签名证书链与已核验v20一致。715个仓库lib文件与载荷逐个一致，完整13项bootstrap清单通过；HAP仅有规范归档和清单，无未知重复归档。
- v24曾验签但存在导入展示问题，未安装且不作为可用交付；v25通过惰性展示标记、严格轮次/anchor引用修复，未恢复旧bodyEdit执行身份。失败原因和中间记录保留。

## 尚未验证

1. 同机覆盖安装v25、升级至业务就绪≤180秒。
2. 用户断网后的固定隔离命名空间首装/强停/手动重试/导入中断恢复。
3. 手机系统选择器保存、取消、导入预览及新局往返。
4. 正常库旧卡、世界书、历史、草稿、全屏/旋转/键盘/诊断保留性人工确认。
5. 最终v25连续5次冷启动各≤60秒，包含每次全量代码校验。

v21的隔离在线首启57.511秒和v20旧成绩仅作历史记录，不计本轮最终门槛。不宣称新机、离线或手机验收通过。

## 继续时的边界

仍用同一手机、包名、签名；保留旧运行时和正常库。不卸载、不清数据、不读取密钥、不自动推送、不自动重发模型请求。断网由用户主动切换；真实模型消息由用户主动发送。固定隔离home/state/runtime不等于额外进程隔离。
