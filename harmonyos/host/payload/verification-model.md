# DEBUG 隔离验收模型

固定 provider：`harmony-verification`；通过已有 model selection 切换：

| model | 固定行为 |
| --- | --- |
| `normal` | 每段延迟 5ms，固定文字正常完成 |
| `fail-after-token` | 延迟 5ms，首个文字增量后固定失败 |
| `slow` | 每段延迟 5000ms，等待期间可立即中止 |

5000ms 是 fixture 的固有延迟，用于留出人工强停窗口，不是业务验收超时。
测试只等待首个文字增量后 dispose；signal 和 dispose 中止均保留 `<500ms` 断言。
现有测试进程 15000ms 上限与业务验收超时均不扩大。

仍仅按受管 DEBUG 流程复制到固定隔离 profile，使用固定 iso home patch 接入；
不自动加入运行时，不改 bootstrap、normal home 或原生 ABI，不改变进程 cwd。
