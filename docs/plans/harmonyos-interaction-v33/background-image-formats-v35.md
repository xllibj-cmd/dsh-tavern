# 背景图片常用格式支持（v35已验收）

用户要求背景图片不再只支持 PNG，加入 JPG、JPEG、BMP 等常用格式。实现保持人物卡 PNG-only 导入语义、既有压缩与安全边界，不新增任意路径、URL下载或脚本执行权限。

## 实现
- 定位：`dsh-dream-skin` 网页端壁纸选择使用 `image/*`，ArkWeb 传给原生 `OnShowFileSelectorEvent` 后被鸿蒙桥接层折叠成 PNG 语义，因此系统选择器只显示 PNG。
- 网页端改为显式声明 `.png,.jpg,.jpeg,.webp,.gif,.bmp` 及对应 MIME。
- 原生选择器识别非 PNG-only 图片请求（含 `image/*`、JPEG/WebP/GIF/BMP扩展名或MIME），使用 `图片|.png,.jpg,.jpeg,.webp,.gif,.bmp` 过滤器；仅 `.png`/`image/png` 时继续走“PNG 角色卡”过滤器，JSON+PNG 组合仍为“角色卡或世界书”。
- 图片仍由网页现有 FileReader/Image/canvas 解码并压缩为 JPEG data URL，沿用原有存储上限；原生只转发用户在系统选择器显式返回的URI。

## 自动验证
- `tests/harmonyos-runtime-ui.test.mjs` 32/32：覆盖 `image/*`、显式常见格式列表、PNG-only、JSON+PNG、不支持的 `.md`，并断言最多返回一个显式选择URI。
- `tests/dream-skin-scheme.test.mjs` 2/2：锁定壁纸输入的显式格式列表，禁止回退到 `image/*`。
- 源码提交 `11fa891f`。

## 构建、安装与启动
- 首次构建被 macOS iCloud `dataless` 源码占位阻塞，未当作产品失败；中断的构建临时树重命名保留为 `/private/tmp/dsh-harmony-runtime-v15.failed-v35-20261102`。随后从本地 Git 对象按当前提交物化源码并重建，未删除未知归档。
- HAP：`output/harmonyos-toolchain/daily-v35/dsh-tavern-11fa891f-v35-signed.hap`，188803540字节；SHA-256 `4f845880048113db1a4723a2a148aa65cff44878f6c0afd931204d0f50535c82`。SDK `verify-app` 独立验签通过，公钥证书链与v34一致；ZIP载荷仅规范清单和归档。
- 同一设备覆盖安装成功，不卸载、不清数据。升级后首启业务就绪53.293秒，当前运行时 `dsh-tavern-runtime-v35-b6191590` confirmed，v34保留为上一版本，全量校验4.108秒。
- 连续五次正常冷启：23.948 / 23.015 / 23.770 / 25.508 / 23.790秒，均≤60秒；全量校验耗时8.925 / 7.584 / 7.432 / 9.322 / 7.783秒，均为v35 confirmed。

## 人工验收与边界
- 用户明确确认：JPG/JPEG/BMP可选、可应用并正常显示；PNG背景与清除背景也正常。
- 人物卡PNG/JSON导入语义由自动化合同测试覆盖；本轮未单独要求用户在真机重复导入，不把该项写成人工确认。
- 本轮无代理发起的真实模型请求，未写入正常库剧情或资源。应用留在正常库。构建后出现未跟踪的 `runtime-payload 8.tar.gz` 文件名，仅观察名称，未读取或移动；它不在已验证HAP内。
