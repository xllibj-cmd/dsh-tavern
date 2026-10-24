# 进度（2026-10-24）

- ArkTS导入选择器读取 OnShowFileSelectorEvent accept：卡入口允许 .json+.png，世界书入口仅 .json，未知类型直接空结果；仍 maxSelectNumber=1。
- module声明 orientation=unspecified，窗口启动设置 AUTO_ROTATION_RESTRICTED；当前SDK拒绝ability级resizeable，已按schema移除。
- v15运行时从固定哈希v14载荷物化并刷新仓库插件/移动端代码；打包器对refresh标记执行逐文件镜像校验，防止只换原生壳或复用陈旧前端。
- 相关自动化43项通过；显式真实业务闭环3项通过（合计46 pass/0 fail/0 skip）。v15→v16→v17五阶段均过，卡/静态世界书/Session/chatId保留，世界书进入合成模型请求。
- HAP `b69918fdeb74160e5e9fbbd8108014164630c68a533e730d7fcfe4d611507043`，SDK verify-app/codesign block/digest通过。同机覆盖安装成功，v14/v13及旧数据保留。
- `81f3f3db` 仅把开发机v14基线固定为独立归档并更新说明；删除临时v15源后可重建并通过镜像门禁，不影响已安装HAP。
- 升级首启51.668s≤180s；5次冷启动17.610/17.958/16.350/17.308/15.463s全部≤60s且accepted=true；最新显式全量校验3.453s。恢复冷启动18.411s。
- 用户手动导入JSON卡、世界书、PNG卡均成功；坏JSON明确报错且原数据完好；重复导入提示重复且原卡完好。
- 用户绑定静态世界书并开局；中文键盘、横竖屏、草稿保留、真实模型流式、停止、再次发送、生成中旋转均通过；强停重开后停止轮次与完整历史恢复。旧鸿蒙测试卡/世界书/历史仍正常。

阶段完成。既有重型物化超时继续独立记录，不宣称全仓库测试通过。
