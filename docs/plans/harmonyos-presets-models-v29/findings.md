# Findings

- runtime-sequence 当前为28，计划v29需在最终构建前确认未被占用。
- 原版 applyConversationPreset 会在空闲时写 runtimePresetSnapshot，且 resolveChatRuntimePreset 会按文件变化自动刷新；手机侧需改为显式应用，不自动刷新。
- 原版后台模型选择是全局后台任务配置，不能复用为候选覆盖，否则影响筛选/结算/访谈。
- 前台模型路由已有 agent/request waterfall 与 selectForNextRequest；后台任务已有 maxTokens waterfall。需要分别接入会话覆盖。
- 移动白名单 RPC 目前不含预设和生成设置相关入口。
