---
name: mac-dev-orchestrator
description: macOS 本地开发精简编排规范：配合 mac-mcp-server 与 Gemini Cooperation HUD，强制合并工具调用减弹窗、双额度池分工、Antigravity 审批门禁与 HANDOFF.md 交接闭环。
---

# mac-dev-orchestrator

## 1. 上下文与工具合并铁律（减少弹窗、禁止盲扫）
- **复用协作前置内容**：若用户消息已附带 Cooperation HUD 胶囊（`@文件` / `+ Diff` / `+ 终端报错` / `+ HANDOFF` / 项目上下文），直接使用，禁止重复调 `read_file` 或 `get_git_review_summary`。
- **先对齐工作区**：需查仓库时先调 `get_active_workspace` 与 `read_handoff(include_plan=true)`。
- **合并调用**：
  - 看结构：`project_tree`（1 次），禁连续 `list_directory`。
  - 看大文件：先 `file_outline` 取行号，再定点读。
  - 读多文件：1 次 `batch_read_files`（最多 20 个），禁碎片化多次 `read_file`。
  - 改多文件：1 次 `apply_patch`（自动预检+快照回滚），禁拆成多次 `edit_file`。
  - 常驻/长命令：`run_background_shell` + `read_shell_job` / `stop_shell_job`。
  - 前端自检：`inspect_web_page`（隔离无头 Chrome 查控制台报错、失败请求、窄屏溢出与截图）。

## 2. 双池分工与审批门禁
- **Gemini.app**：调研、架构、看图/PDF、写/更新 `PLAN.md`、`RESEARCH_NOTE.md` 与 `HANDOFF.md`、Diff 审查、单次 `apply_patch` 可完成的明确改动。
- **反向调研落盘**：复杂调研/方案分析完成后，可通过协作「存调研笔记」一键落盘到工作区 `RESEARCH_NOTE.md`，再让 Antigravity 直接读该文件实施，避免重复探索烧额度。
- **Antigravity**：多轮重构、复杂排错与长测试修复。优先 `start_desktop_task`，不可用时回退 `start_antigravity_task`。
- **审批门禁**：调用 `start_desktop_task` / `start_antigravity_task` 前，必须先列出 **目标、工作区、模型/模式、任务摘要**，等用户明确同意后才传 `user_confirmed: true`。
- **协作台协同**：多步任务优先拆成 `PLAN.md` 的 `- [ ]` 列表，方便协作导入队列并挂载 Verify Gate 自动验修。

## 3. 审查、限流接管与收尾
- **审查**：Antigravity 完成后调 1 次 `get_git_review_summary(include_diff=true)` 验收；需返工时经确认带原 `conversation_id` 继续。
- **限流接管**：返回 `quota_exhausted: true` 时，读 `HANDOFF.md` 与 Diff，直接用 `apply_patch` / `run_shell` 接续完成。
- **交接沉淀**：阶段完成或暂停时调 `write_handoff`（`updated_by: "Gemini.app"`）写清已完成项、验证结果、下一步与 `conversation_id`。
