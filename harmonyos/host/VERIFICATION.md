# P2 Host 状态（2026-10-22）

## 已验证（Mac）

- 网络兼容层：GET/POST/SSE/Abort/FormData、gzip/deflate/br、跨源凭据剥离、同源凭据保留、响应背压；`node --jitless` 子进程自检全部通过。
- DSH 启动：不再猜测 profile-boot 哈希入口，改用锁定版本导出的 app-boot/boot + loadProfileDirectory；普通 Node 与 jitless 均通过认证 token → cookie → 页面探测并 `BOOT_PASSED`。
- 构建：ArkTS、native C++ 与签名 HAP 构建成功。

## 未验证（手机）

- `files/dsh-runtime` 更新后的完整真机闭环、ArkWeb 页面交互、键盘与滚动。
- 首轮真实会话写入（包含硬链接回退与 flock 替身的设备行为）、附件管线。

## 边界

- 不填写模型密钥；不得由宿主启动推断酒馆业务或长时锁屏生成可用。
- shell/PTY、外部打开、桌面目录选择器和相关权限 UI 明确禁用；附件与脚本隔离能力另行过关。
