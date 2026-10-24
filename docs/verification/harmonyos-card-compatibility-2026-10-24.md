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

## v17 构建与覆盖安装

- 业务源码提交：5b191dadb5deb2fca7b357408f214e884a871702。
- 运行时：dsh-tavern-runtime-v17-d131b553；归档SHA-256 d131b5536dbdf40f4c927ad65bdbb89b81d767d4cd8772d5f2ca3663dcad77bc；31,329文件、263,036,407字节；树SHA-256 b9f918e4ecdf5120d460aa6b74ae15e847d29c36e07b39cbe59226fb91afd7fa。
- HAP：output/harmonyos-toolchain/daily-v17/dsh-tavern-5b191dad-v17-signed.hap；248,670,413字节；SHA-256 a9e1e07124a49c1a0be7b3e2539c0f55f74f9ca9e0d82da7e946ad79eab82d18。
- SDK verify-app成功，13个bootstrap逐字节校验通过；公开签名指纹与之前相同（15ff5a2b…ab74f003），未读取私钥。
- 同一手机 install -r 成功，不卸载、不清数据；原库原始卡文件未改写。代码目录每次全量校验策略不变。
- rawfile 中先前已存在的非跟踪 runtime-payload 2.tar.gz 未删除、未提交。本轮未修整这个额外资源，不应将其视作第二个有效运行时载荷。
- 真机首启47.346秒≤180秒，认证前端/业务就绪且无手动重连；安装事务已持久 confirmed，current=v17-d131b553、previous=v16-8e0f5f89，无候选、无错误。证据：output/harmonyos-toolchain/daily-v17/first-start.json。采集器只采1次所以整体 accepted=false，不能称为5次通过。
- 实际v17运行树宿主相关回归11/11通过（隔离临时库）；加上能力/RPC/静态语义20项，共31项相关测试通过，不是全量测试。
- 第三张手动开局尚待用户确认；候选/正文重生成/回退及最终5次冷启动仍未完成本轮验收。
