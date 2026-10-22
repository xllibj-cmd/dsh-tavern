# 进度

- 真机 7/7 网络自检通过，惰性全局修复已单独提交 `321a42bf`。
- 取消手机 module fallback 整树复制，改为 scoped resolve hook；旧 home/v1 保留，v2 稳定复用。
- 已识别并锁住“HTML 200 但客户端模块图为空”的误报；新增非空图、bootstrap、真实 WebSocket `$events` ready、只读 session/list RPC 门槛。
- 自动审查拒绝持久加入 `--expose-internals` 后，用户明确批准仅在独立验证包启用。未更改系统沙箱或其他应用。
- 真机已看到真实 DSH 首页（50 客户端模块 / 2 批资源），通用设置可打开，搜索框可用系统键盘输入 P2-smoke。没有发送提示词，没有读取或填写模型密钥。
- 观察到冷启动约 139 秒，以及侧栏连接异常状态；新增有界网页诊断，并将同源 WS 纳入精确 authority 围栏。最终安装版本正等待协议和 UI 复验，不能只凭旧截图宣称最终通过。
- Mac 针对相关测试已通过 19 项（未跑全量）；最终代码/安装包回归仍需收口。

## 最终收口
- 最终签名包已安装：真机 7/7 网络、50/2 模块图、bootstrap、303→cookie→200、真实 mux ready 与 session/list RPC 全通过；启动 131.145 秒。
- 手动重连后显示真实 onboarding，选择稍后配置模型；未输入密钥或发起模型调用。首次自动连接仍是已记录缺陷，不能宣称发行级稳定。
- 最终相关测试 19/19；临时 DEBUG 已清除，有界诊断保留。详情见 harmonyos/host/VERIFICATION.md。
