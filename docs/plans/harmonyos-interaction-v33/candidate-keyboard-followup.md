# 候选填入不主动唤起键盘（v34已装机）

用户明确要求：点击候选仅填入草稿，用户手动点击会话输入框才弹键盘；保留多选、取消和发送后隐藏，桌面不变。

## 定位与实现
- 锁定SDK的 `InputHub.setDraft` 在Lexical更新中执行 `root.selectEnd()`，默认DOM选择同步会抢焦点。
- 仅在手机内存呈现适配器扩展 `setDraft(text, {focus:false})`，携带 `skip-dom-selection`、`skip-selection-focus`、`skip-scroll-into-view`，保留内部末尾光标及历史合并。
- 手机候选选入/取消均走静默写入；桌面仍走原单参数调用。手机输入器挂载/切换会话/解锁时的主动聚焦也取消，显式用户点按入口保留。不编辑SDK安装文件、不新增网页RPC或原生权限。
- 内存补丁升级v2；对未知SDK形状或已混入旧补丁的输入拒绝，不叠加不明补丁。

## 自动验证
- 新增回归先失败；期间定位并修复补丁匹配范围过宽的问题，改为只匹配 `setDraft` 方法。
- 直接Node单元命令：`DSH_BOOT_MODULE=/private/tmp/dsh-v30-transaction-runtime-w0tpu5u4/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js node --test tests/mobile-composer-accepted.test.mjs tests/mobile-candidate-dismiss.test.mjs tests/mobile-candidate-consumption-identity.test.mjs`，21/21、零跳过。读取锁定SDK源验证真实方法与补丁可解析、幂等，但不是完整宿主或真机测试。
- 项目包装器一次尝试在预载阶段没有输出，已取消，不计为通过；未扩大任何测试超时。日志 `/private/tmp/v34-candidate-no-focus-*` 保留。

## v34构建、安装与启动
- 候选焦点修复提交为 `ee576d4f`。首次v34构建被精确载荷白名单正确拒绝：DevEco 又生成了 `runtime-payload 7.tar.gz` 保留副本；随后把模块资源忽略规则收窄为 `**/runtime-payload *.tar.gz`，并保留HAP完整路径白名单。构建门禁15/15通过，规则提交为 `d5575cc2`。未打开、移动或删除这些未知归档。
- HAP：`output/harmonyos-toolchain/daily-v34/dsh-tavern-d5575cc2-v34-signed.hap`，188804277字节；SHA-256 `ad020b14a2300c526740da32fd4e68e3bdeaa0a600d3841cb3668357e03f3019`。SDK `verify-app` 独立验签通过，公钥证书链与v33一致；ZIP载荷仅规范清单与归档。
- 已在同一台手机覆盖安装成功，不卸载、不清数据。升级后首启业务就绪52.409秒，当前运行时 `dsh-tavern-runtime-v34-021931ed` confirmed，v33保留为前一版本，全量校验4.456秒。
- 连续五次正常冷启：19.750 / 19.686 / 16.705 / 20.740 / 21.085秒，均≤60秒；全量校验耗时4.272 / 3.893 / 4.388 / 4.090 / 5.658秒，均为v34 confirmed。记录见 `normal-upgrade-ready.json`、`normal-five-cold-starts.json`、`ARTIFACT.json`。
- 本轮无代理发起的真实模型请求，也未写入正常库剧情或资源。用户已在手机确认：候选选入/取消不弹键盘，手动点击输入框正常弹键盘，发送被接受后仍立即收键盘。v34候选焦点后续修复标记完成。
