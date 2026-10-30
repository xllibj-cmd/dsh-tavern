# 剧情分支准备层（2026-10-30）

固定点：d172b62a。实现文件：tavern-plugin/lib/domain/mobile-conversation-fork-preparation.js；结构投影复用mobile-game-save.js的既有白名单。

## 本增量接口与边界
- prepare(sessionId, turn)：验证当前普通静态源局、真实历史快照、原生已完成边界、空inbox与最近50个可见完成轮次；返回不透明预览票据、版本/摘要目标和预览摘要。
- materialize(sessionId, ticket, targets)：以服务端预先生成的新身份验证同一预览，返回独立Chat数据、原生fork配方及继承历史写保护要求。不写文件、不建立映射、不创建Agent、不发布新局、不调用模型。
- assertStatic是强制适配器，后续生产接入必须同时验证绑定资源及历史/投影执行面；native必须只观察，不可为读取而恢复Agent。该模块本身不是新的静态能力授权，也未注册手机RPC。
- 预览缓存最多64个、10分钟，仅保存摘要/版本等元数据。异步读取结束再次验证过期、成员身份、目标绑定及源局版本。重启/过期须用户重新预览。
- 新Chat不带旧请求身份/撤销事务或后台队列；正文中的旧ID字样不替换。保留Guide、偏好、模型非敏感引用、静态称呼及hidden/incomplete。未知凭据/队列字段的getter不读取。
- 原生摘要采用限定深度/规模的描述符校验和规范编码，不调用getter/toJSON。原生前缀及全局inbox均不得有未消费输入；不能把已完成轮次中提前排入的下一条消息带到子局自动运行。

## 原生实测及修复
真实锁定0.1.5-rc.2的SessionStore.fork用例运行于独立临时、仅含dsh-session的宿主：
1. 确认原生继承前缀、inheritedEventCount、session/end-seed及源日志不变，不包含后续轮次。
2. 通过真实replaceSessionSurface在turn/end后编辑正文，再按手机准备层切点fork；子局Chat与deriveMessages均为编辑后正文。不能仅复制新Chat正文却仍带旧模型上下文。
3. 保留旧的原版历史/边界、单局备份及有界回退回归。

原生正文替换遵守已有Tavern宿主补丁，必须使用规定的bin/test-tavern.mjs预载同一补丁，不能以去掉sourceEventSeqs来迁就未打补丁读取。独立host-session-patch用例验证未打补丁仍拒绝、补丁生效且官方文件不变；不是绕过既有补丁门槛。

## 保留的失败记录
- fork-preparation-inbox-fixture-failure.log：最初把队列事件替换到模型回复位置，实际先触发正文边界拒绝。改为插入并连续重排seq，准确测试“原切点队列未空、后来才消费”，未放宽产品检查。
- fork-native-envelope-failure.log：合成assistant缺少stream。按锁定V3真实格式补齐stream:[]，不削弱SDK恢复校验。
- fork-native-seed-marker-failure.log：误把最后事件当turn/end。核对源码及实际SDK后，改为分别验证末次turn/end、真实session/end-seed和完整继承前缀。
- 两个独立审查发现正文编辑切点、历史可见性、票据到期与JSON钩子问题；均有修复及独立回归。

## 尚未完成，禁止据此发布
- 持久事务/中断恢复、原生文件所有权、暂存及登记最后发布。
- 所有剧情写入口对继承历史的真实写保护，及单局备份往返后该保护仍在。清空checkpoints本身不足以证明不能回退；返回requiresMutationGuards只是强制接入要求，不是已完成的运行时保护。
- 手机预览/确认/新局入口、真实业务集成、300轮性能、隔离故障与正常库回归、最终HAP和冷启动验收。

源局数据和正常手机库均未写入；没有构建或安装v30，也未读取签名密钥/模型密钥或推送。

最终相关组合7个文件86/86通过、0跳过（fork-preparation-tests.log）；规定预载入口单文件13/13通过（fork-native-confirmation.log）；宿主补丁3/3通过、0跳过（fork-host-patch-tests.log）。本机验证边界如上，不等于真机或持久发布成功。

审查中的一次原生替换失败未使用指定的DSH_BOOT_MODULE，不能归为本夹具缺陷。审查者随后按同一锁定运行时及规定预载入口复跑13/13通过，并撤回该项；未删减sourceEventSeqs、未绕过补丁检查、未扩大超时。两个独立审查均确认本增量具体发现闭合，范围仍仅准备层。
