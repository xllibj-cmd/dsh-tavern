# 三张新增 PNG 的静态兼容缺陷（2026-10-24）

## 复现与原因

通过 PNG tEXt 的 chara/ccv3 双份数据调用真实 createMobileCapabilities('harmonyos-basic').assertContent，未执行卡内代码或指令，未改写原 PNG。

- `202512281701377831.png`：含1条启用正则，替换模板含脚本。仍不属于静态卡；另有空 outlet_name/false ignore_budget 默认元数据误拒。
- `034193d1f96af073.png`：含启用的正则、TavernHelper_scripts 远程模块导入和动态模板内容。仍不属于静态卡。
- `fe83e95228d80629.png`：regex_scripts=[]、tavern_helper={scripts:[],variables:{}}，世界书 outlet_name=''、ignore_budget=false；这些空/关闭默认值不应视作动态依赖。修复后 chara/ccv3 均通过本地静态检查。尚需手机开局验收。

## 修复范围

仅接受精确形状的空容器，不删除/转换源数据；非空变量、非空脚本（即便禁用）、未知 Helper 字段仍拒绝。仅允许 outlet_name 空串和 ignore_budget=false，不声称实现 outlet 或预算绕过功能。执行扩展拒绝现在优先输出实际字段路径，不再被“未知扩展”错误掩盖。

没有新增脚本/插件执行、网络抓取或 Worker 隔离。前两张若要完整兼容，需要另立动态脚本运行方案，不以删除依赖或降级副本冒充原卡正常。

## 测试与边界

新增2条测试先复现失败，修复后相关20项全通过：mobile-capabilities、mobile-capabilities-rpc、worldbook-static-semantics。RPC 集成覆盖带空容器卡的真实导入/开局，原始资源保持不变；不是实际手机/真实模型验证。

脱敏本地探测证据：output/harmonyos-toolchain/card-compatibility/three-cards.json，只包含文件名、哈希、兼容结果和字段路径；不包含卡正文或脚本内容。

既有 v16 样本A真实回复由用户确认完整正常；不代表这三张卡均已开局，也不代表候选、重新生成、回退和整阶段验收完成。手机更新与手动验收结果另行记录。
