# Gemini Cooperation Harness Skill (Lean Cloud Discipline)

## Role Split
- **Cloud Gemini**: planning, architecture, code reasoning, safety & final verification.
- **Local Mac MCP**: high-density execution via the frozen 15-tool facade + internal 72+ tool registry.

## Mandatory 2-Beat Harness Rhythm (Avoid Tool-Call Limits & Save Tokens)
1. **Beat 1 — Orient & Read (1–2 calls max)**:
   - Call `project_bootstrap` ONCE at task start (workspace, git status, recent commits, scripts, `HANDOFF.md` & `PLAN.md`).
   - Read multiple files in ONE `batch_read_files` call (up to 20 files, water-filling budget). NEVER spam fragmented single-file `read_file` calls.
   - Skip re-reading files/diffs already attached via Cooperation panel `@file` / `+Diff` chips.
2. **Beat 2 — Edit, Diagnose, Verify, Handoff (1 `do_all_process` call)**:
   - Chain `edit_file` → `diagnose_changes` → `run_shell` → `write_handoff` inside ONE `do_all_process` call.
   - Use step `id` + `{{steps.<id>.text|json.field}}` for cross-step data passing, and `return_output: "on_error"` or `"summary"` on intermediate steps.

## Cross-Group & External Tools (Zero Cache Miss)
- All 72+ internal tools and external stdio MCPs (`mcp_hub`) are reachable via `do_all_process` or `find_tools` + `invoke_tool`. Never ask to switch profiles.

## Timeouts, Logs & Delegation
- Long commands (>14s) auto-promote to background jobs returning `job_id`; poll incrementally via `invoke_tool("read_shell_job", { job_id, offset })`.
- Inspect distilled/spilled logs via `read_file(path, tail_lines/filter)` — never dump full logs.
- For heavy cross-repo or >10-file refactors, ask user confirmation and delegate to local Antigravity (`invoke_tool("start_desktop_task", { ..., user_confirmed: true })`).
