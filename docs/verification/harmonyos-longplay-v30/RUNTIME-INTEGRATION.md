# v30 宿主接线与手机入口（构建前证据）

2026-10-31。承接d2526436，图标独立提交403f0a22。整阶段仍未完成。

## 已实施
- 私有事务接入真实sessionPersistence，Native/Chat持久保存、最后登记链接和索引；没有调用SessionStore.fork提前announce，没有创建Agent或模型请求。detached头固定受管tavern preset。
- 认证手机RPC仅新增列目标、预览、提交、查询、显式恢复五项；参数精确白名单，身份绑定来源会话，公开回执不返回私有路径、nonce、源正文。旧导入可见性与分支owner组合，未完成/损坏目标不公开。
- 普通前台和分支通过现有dialogueCommands.admitResource共享准入；恢复逐事务隔离。未知owner对象保留，不把一个失败事务变为全局RPC拒绝。
- 完成态归属不永久绑定可合法更换的cardPath；仍检查稳定身份与owner，发布检查当前索引和Chat匹配。完成后正常编辑、日志追加、换卡保持可见。
- 手机普通聊天在SDK组件挂载前固定末40节点，节点key/轮次/原生seq不重编号。宿主内存更新SDK bundle revision和清单，不改SDK文件或旧缓存URL。全局能力尚未到达时也先限制首帧。
- 服务端native尾窗口固定40条，不接受fullView/historyFrom扩为全文。普通读先校验元数据；已知未完成body/regen保留恢复路径。窗口对话操作目标保留全局600消息计数；只读DTO不会将局部数组错误解释为继承边界，继承末轮禁编辑/重生成/回退。
- 旧格式仅用户明确确认后调用原迁移RPC，保留原文件与历史；不自动迁移或扩读。分支UI先预览、确认后持久outbox，同身份查询/显式恢复，不自动重发或导航，不触碰草稿。
- 真机DOM验收调试仅DEBUG + 固定reliability-v1命名空间打开ArkWeb USB调试；正常库关闭，没有监听新TCP端口/任意代码RPC。

## 测试与审查
最终相关24个文件238/238通过，0失败、0跳过（runtime-integration-tests.log）；包括真实HTTP/SDK/JSONL、真实宿主dispose重开、300消息窗口目标、Chrome DOM/迁移/outbox、旧数据保护和图标。另managed native preset32/32、审查修复pub/API/HTTP26/26通过。两位独立审查确认具体发现闭合；代码生成--check及diff检查通过。

失败完整保留：无SDK测试宿主启动被fork适配器错误要求完整能力(现仅分支明确拒绝、不影响旧功能)；Mac /var别名被路径保护拒绝(夹具使用真实/private/tmp)；重启夹具重复注册SDK查询服务(改复用)；关闭Helper的静态手机夹具错误断言Helper非null(改为检查真实窗口并条件检查Helper)；600/40全局目标及继承按钮、完成换卡可见性、恢复全局屏障均已修复，不放宽严格写协议。

## 额外既有P2测试的缺口，未掩盖
新增DEBUG静态门禁1/1通过。额外运行既有harmonyos-host.test.mjs，最初沙箱回环EPERM；获准脱离沙箱后网络自检7/7通过，但3条真实旧P2 runtime测试以INVALID_RUNTIME_EXPECTED拒绝。确认这些测试文件及node-runtime bootstrap与d2526436逐字未改；其output旧runtime清单不符合现有完整性契约。未扩超时、改生产完整性检查、跳过或把失败归为通过。该旧夹具门禁仍需按当前锁定载荷重建；真实最终HAP/同机验收亦尚未执行，不以238项本机证明替代。

## 待验
最终签名HAP、同机覆盖安装、隔离断网/故障矩阵、300轮5次热打开各≤5秒、5次全校验冷启动各≤60秒、正常库人工确认。固定300轮本机fixture是合成SDK存储，不是设备性能已通过。设备当前已检测到，同一手机系统VOL-AL00 7.0.0.111；不宣称新机验证。

不读密钥、不推送、不卸载/清数据；五份未知归档保留。

## 2026-10-31：真机发现的旧分叉入口
首个v30隔离包300轮真实打开0.698秒后发现助手行仍渲染桌面旧分叉入口。修正为手机隐藏该入口，仅使用“酒馆状态→设置→剧情分支”的预览/持久请求协议；宿主Controller.fork在手机额外前置拒绝，防止绕过新事务。桌面未改变。新守卫先复现失败，再通过；48条相关真实SDK/Chrome测试通过，0跳过，新增静态入口断言单独复跑。首个受限浏览器执行失败保留为环境失败，不记通过。最终候选改用序列31，首个v30数据只作中间包证据。


## 2026-10-31：迁移入口与现行P2夹具复核
真机状态面板暴露getStorageMigration已接线但未进入手机RPC许可集。真实HTTP先复现相同拒绝，再将getStorageMigration/migrateStorage纳入静态许可；两者仅接受合法sessionId，拒绝额外chatId/path等参数，仍由会话映射定位，不增加任意路径能力。未知状态不再误称旧格式，仍只有重新检查入口。相关真实HTTP/Chrome回归通过（v31-migration-green.log），不自动迁移任何手机旧局。

旧P2门禁使用HARMONY_TEST_RUNTIME=/private/tmp/dsh-harmony-runtime-v15指向当前锁定且带完整树清单的运行时，在原测试文件、原超时、未跳过条件下11/11通过，含两次禁链接启动及空客户端图反例。此前旧夹具INVALID_RUNTIME_EXPECTED与沙箱EPERM记录仍保留；这关闭本机旧夹具门禁缺口，不等于手机故障矩阵通过。
