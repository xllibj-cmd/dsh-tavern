# 实施发现与验收边界（2026-10-24至25）

- v17基线用户旧卡/世界书/历史及样本A回归确认已保留在原验收文件，非本轮新结果。
- 全屏功能提交 f12a1e9d；候选重启终态 2ed8dfda；故障诊断/独立安全区订阅 d1646248；主题色/独立方向设置 7d8e191c。
- v18 SDK构建、签名、13个bootstrap校验通过；同机覆盖安装和56.729秒认证业务就绪通过，但用户明确报告系统栏仍黑、自动旋转开启却应用不旋转。v18全屏验收失败，不能记为通过。
- 全屏审查两轴发现：宿主failed且回执为空/损坏时原生诊断不可达；停止轮询后旋转安全区不刷新。已先红后绿修复。后续真机故障界面尚未验证。
- v19不再固定黑色系统栏：固定宿主JS仅读取计算后的主题色，只有完整六位hex进入原生颜色设置；不读页面文本、认证URL、模型配置或密钥。方向设置与可选样式调用分离，仍尊重系统自动旋转锁。
- 候选queued恢复原测试会永久busy；新测试先红后绿验证改为interrupted终态、重启幂等、不调用模型、新requestId可手动成功重试；已有完成结果仍优先恢复。
- 运行既有编辑/重生成恢复测试时必须匹配实际锁定DSH 0.1.5-rc.2，不能混用开发机全局0.2.1-rc.2。显式DSH_BOOT_MODULE及NODE_PATH指向已打包运行树后，body-editor、body-editor-native、regeneration-abort-safety、regeneration-recovery、failed-turn-session-restore、rollback-action共21项通过，含SIGKILL真实journal/native Session恢复。未放宽校验、增加超时或跳过测试。
- 原生UI就绪测试先遇沙箱loopback EPERM；授权后又明确报旧缓存RUNTIME_SYMLINK，改为显式指定有效锁定运行树后通过。浏览器测试缺默认Playwright下载浏览器；显式使用本机Chrome的独立临时配置后4项通过，不读取日常浏览器配置。
- 本阶段写操作持久requestId/目标版本审计、手机隔离故障恢复与最终5次冷启动仍须闭环；静态复杂世界书精确位置/概率和动态卡支持不混入此全屏修复。

## v19交付预验包

- HAP：output/harmonyos-toolchain/daily-v19/dsh-tavern-7d8e191c-v19-signed.hap，248697047字节，SHA-256 be02c4f01d9217d70791f62d67925cc08260a00ce69e47685fd3d34709e3a516。
- sourceRevision：7d8e191cc85d52ff070dbc443c563c4c21b8b50c；运行时v19-7ea6ed87，archive SHA-256 7ea6ed8776ecb8a6828bb46ad0d8be4aab3b53ea72ae0987663004dea897d256；31329文件、263037095字节。
- SDK签名验证通过，公开叶证书指纹15ff5a2ba19e4b6747ce08ab3f8ddf9c2c4d367bf7d269ce4ec060c1ab74f003与之前相同。未读取私钥或签名密码。
- v19同机覆盖安装成功；首启57.362秒；用户已确认颜色衔接/旋转/键盘/草稿正常，不引用v18结果替代。
- v20最终包追加迟到主题回调保护；升级首启60.479秒≤180秒，5次正常冷启动均≤60秒，用户在5次后确认界面、数据与诊断返回正常。完整证据见harmonyos/host/VERIFICATION-FULLSCREEN.md。
- 最终同一相关测试集合87/87通过，无跳过。手机隔离故障与统一写操作持久去重仍未闭环，整阶段不标记完成。
