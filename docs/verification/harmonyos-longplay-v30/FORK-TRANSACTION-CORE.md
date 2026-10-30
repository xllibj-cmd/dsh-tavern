# v30 分支持久事务核心（未接生产宿主）

2026-10-31，承接7b8a7e02。整阶段仍未完成，未构建或安装v30。

## 本轮交付
1. 请求身份、来源会话和票据严格绑定；服务端生成chat/session/branch身份。received → staged → publishing → completed，终止记录为failed。每个请求持久保存，重复或重启查询不创建第二局，异参冲突不覆盖旧身份。
2. 私有事务目录持久保存请求、所有权和完整Chat/原生快照。目录0700、文件0600，原子rename/fsync回执；no-follow、单硬链、有界读取、前后文件身份检查，暂存体大小/哈希校验。根与journal/staging身份持久保存并复验，子目录替换不能被当作新空库。
3. 生产接线必须通过withSource，共享普通前台发送及全部剧情写入的准入互斥，从物化持有到staged持久边界；当前仅测试了此适配器契约，尚未接实际宿主互斥。
4. 新原生实现使用锁定SDK的detached Session.create / fromRestore，与SessionStore.fork相同继承前缀及end-seed语义，但不enter/announce到宿主。只复制固定头字段和指定原生前缀，不创建Agent、不执行模型、不恢复队列。物化recipe的来源、目标、切点及parentSession必须匹配。
5. received/staged中断后只清理本请求私有大载荷并记录失败，须重新预览；不自动重做分支。publishing中断仅可调用幂等发布适配器补持久注册，不物化源局或重新构建原生分支。query严格只读，不偷偷恢复。
6. 清理先核对nonce/请求/身份、固定文件名、哈希及链接情况；未知、损坏或无所有权对象保留。清理后永久保留小型owner墓碑和目录，避免删除凭据后崩溃使恢复卡死。请求记录不自动裁剪；completed的私有快照本轮也不做回收。

## 当前API及必须保留的接线边界
- createMobileForkStore：私有read/write/list/stage/load/discard；不是任意路径RPC。
- createMobileForkTransaction：commit/query/recover/recoverAll；内部记录不是手机公开回执格式。正式RPC仍须认证、白名单、来源会话检查及脱敏投影。
- createDetachedMobileFork：只接受内部recipe和可信源码读取适配器，返回可验证的detached快照。
- publish / isPublished仍是必须提供的受信任适配器契约：必须证明目标所有权、持久保存Native与Chat、最后登记、幂等恢复，严禁调用模型/Agent。测试使用独立合成登记器，**尚未接真实conversationRegistry/sessionPersistence**。因此本轮不等于生产新局发布成功，也没有在正常库创建分支。
- 内部目录身份依赖当前文件系统inode，不是跨设备备份格式；不能直接复制目录后把身份不一致静默视为新库。用户存档继续使用既有.dshsave。
- 既有手机备份可见性守卫会拒绝未知session-mobile-*身份。正式分支接线必须正确组合该守卫，不能直接开放此前缀或绕过鉴权。本轮未改守卫/正常入口。

## 本机验证
最终14个相关文件236/236通过、0失败、0跳过：fork-transaction-tests.log。新增10个用例包含10个阶段前后断点、清理/回执间中断、发布失败恢复、身份重复/冲突、并发、坏记录、参数getter不执行、目录替换、篡改/额外文件/链接/硬链及源数据标记保留。

真实SDK用例串联既有分支准备层、detached原生快照、实际临时文件落盘及重新读取，确认Chat与Native正文相同、原生源日志不变、继承前缀与end-seed正确。登记投影仍是合成适配器；这些不是原生文件发布、OS级所有写入点SIGKILL、空间耗尽、设备隔离故障或手机业务通过。

两个独立只读审查发现的所有权错误码、清理丢失凭据和子目录替换问题已修复，二者均单文件10/10通过并确认原发现闭合。生成包--check、源文件语法及diff检查通过；只跑相关测试，没有扩大超时。

## 失败与环境记录
- fork-transaction-red.log：模块尚不存在的首个红灯；随后逐个补持久与故障行为。
- fork-transaction-ownership-failure.log：链接被拒绝但ELOOP未映射固定OWNERSHIP码，修复存储边界映射，不放宽链接检查。
- fork-transaction-directory-red.log：同根下替换journal/staging可使重复请求被误判首次；新增子目录持久身份校验后热/冷均拒绝。
- fork-transaction-precondition-skip.log：初次组合234通过、2条宿主补丁测试因独立运行时参数缺失而跳过。未把它作为完成成绩。补齐TAVERN_DSH_015_RUNTIME，在同一锁定SDK单跑3/3通过，再完整重跑相关组合236/236、0跳过，未删除或改动skip条件。
- 旧/private/tmp测试运行时已被清理，不能沿用其历史成功。核验当前现有v29归档SHA-256为68d9fcd599b6b84dbc405514c32c9534f9d1c9aed2b9adf9b64a349f5a4f1d91、清单哈希及树哈希，并校验31317个运行时文件/261342482字节后，恢复到新的独立临时目录；SDK确认0.1.5-rc.2。runtime-manifest.json单独校验、不计入运行时代码文件数；初次将它计入导致断言失败，核对打包器规范后纠正，不更改载荷或清单。

## 后续必做，保持未勾选
真实宿主发布/所有权适配、普通写操作准入及可见性组合，手机预览/确认/回执恢复入口；普通聊天长历史接管与旧格式显式迁移；300轮性能和同机故障矩阵；最终签名HAP、升级≤180秒、5次全校验冷启动各≤60秒和正常库用户确认。

本轮没有读取密钥、推送、写正常手机库或处理5份未知归档。未查询/安装当前手机；历史v29成绩不计新验收。
