# 发现

- 2026-10-22 host-1792682804921/native.log: server-create / server-listening / get-enter 后退出；完整堆栈根因在安装阶段 `defineGlobalShim` → `Object.getOwnPropertyDescriptor` → builtin undici → lazyllhttp 异步 rejection。说明不得仅凭最后日志认定 http.request 故障。
- 旧 dsh-home 保留，计划采用稳定 `dsh-home-harmony-v1` 隔离旧失败 profile 复制残留。
- 内存快速检索未命中项目历史，不依赖记忆结论。
- 扩展堆栈对照：去掉 getOwnPropertyDescriptor 后，失败点移动到 Object.defineProperty。OHOS/V8 的 native lazy DATA property 连重定义也会触发原初始化；修复需先 Reflect.deleteProperty 再定义全新值（普通 JS accessor 模拟须同时拦截描述符和重定义）。
- 认证 303 → cookie → HTML 200 仍会误判成功：真机 ArkWeb 实际显示“HTML did not preload …/client.js”，模块图 entries/batches 为空。已加 readiness 断言与 bootstrap 资源校验，空图必须失败。
- 根因：移除 native addon 后 Cordis 无法取内部 loader；其后备 createRequire.resolve 不受 registerHooks 接管。临时 Mac `--expose-internals` 对照后插件图与 bootstrap 完整，纯 JS 内部 loader 支持 scoped hook。
- 自动审查曾拒绝持久加入该标志；已向用户说明访问边界，用户明确允许仅在独立验证包启用。未改鸿蒙权限、系统沙箱、其他应用或 Node 全局配置。
