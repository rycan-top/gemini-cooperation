# Performance & Resource Baseline (P2-4)

记录菜单栏常驻端与本地 Node 引擎的量化基线，用于后续拆分与优化前后对比。

## 采集项

- **冷启动耗时**：从启动 `Gemini Cooperation.app` 到 `/api/cooperation/state` 首次返回 200 的耗时
- **空闲内存（RSS）**：无活跃任务静默 60s 后的 `GeminiCooperation` 与内嵌 `node` 进程 RSS
- **空闲 CPU 占用**：无活跃任务静默 60s 后的平均 CPU%
- **轮询与抓取频率**：额度轮询间隔、热点信源后台抓取间隔（关闭热点模块时应为 0）

## 补充说明

- 窗口不可见时优先降频轮询，避免牺牲额度阈值告警的及时性。
- 每次完成 `web.js` / `db.js` / `main.swift` 拆分 PR 后，追加一轮对比记录。
