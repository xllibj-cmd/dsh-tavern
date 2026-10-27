# Findings

- 手机布局 CSS 以 (max-width:1023px) AND (pointer:coarse) 生效；布局夹具必须建模触摸指针，否则正文列塌成 60px。
- 宽视口+触摸指针下 #frame 的 position:fixed 来自 dsh-tavern-viewport-pinned；“卸载清除移动状态”应断言释放 pin 后的状态。
- 受管补丁必须是对 pristine 包的单段 diff；对已打补丁树生成的增量在干净安装必失败。
- pnpm add 被提前终止会留下锁/清单不一致中间态；恢复依赖需一次完整在线安装。
- 手机压缩用剥离后台 participant 的第二 autoCompaction 实例保证前台-only。
- dialogue-commands 的 resolve 为可选依赖，桌面路径不变（55 条旧测试全过）。
- 资源副本复用 fileResources.copyCard（复制 PNG 头像、拒绝同名、重置 id）。

- 真实手机资源客户端会发送 envelope.sessionId；此前服务端字段白名单拒绝它。新增真实 HTTP RPC 覆盖后，显式绑定外层owner、内层sessionId与target。
- UTF8分页必须全程使用字节偏移；用字符串slice读取字节偏移会在长中文内容中提前返回空片并无法推进，emoji还会被拆开。新增100/300/1000轮与emoji完整往返测试。
- “资源文件已写，手机回执未写”不应重新执行：已有resource-mutation日志可把资源文件与操作证明一起提交，重启后先恢复物理事务，再补原身份回执。真实RPC关闭重开测试已经覆盖此边界。
- 原生投影确认是独立持久阶段；故障后不能只返回成功，也不能让新的发送跨过待同步资源版本。
- 上述失败均作为本轮发现处理，失败日志已存入docs/verification/harmonyos-longcontext-v27，不通过扩大超时掩盖。
