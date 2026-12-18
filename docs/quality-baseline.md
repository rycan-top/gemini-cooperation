# 质量基线（阶段一验证地基）

记录日期：2026-12-18
基线提交：main 84c9980（本文件随阶段一 patch 落地）
环境：Linux（Altare），Node v22.24.0

## 测试分组

- `npm run test:core`：双平台（macOS / Windows / Linux）必过集，共 11 个文件：
  platform、quota_health、shared_modules、hot_signing、audit、desktop、terminal、
  cooperation、cooperation_hud、news、doctor_snapshot。
  这些测试不 spawn `bin/mac-mcp-server`（bash 脚本，Windows 不可直接执行）、不依赖 osascript/Chrome。
- `npm run test:mac`：macOS / 完整集成集，共 5 个文件：
  smoke、oauth、tunnel_pin_research、coding_tools、control_profile_trace。
  其中 smoke 在非 macOS 直接打印 SKIP 并 exit 0；其余在 Linux 上也会真实运行
  （spawn bash 入口、本地 HTTP），只是不进 Windows CI。
- `npm test` = `test:core` + `test:mac`，与历史全量集（16 个文件）一致，兼容旧习惯。

### 环境型 skip（只看环境，不看结果）

- smoke.test.js：`process.platform !== "darwin"` 时 SKIP（osascript / running-apps 仅 macOS）。
- coding_tools.test.js 第 7 段（inspect_web_page）：用产品同款
  `findLocalChromeBinary()` 探测，无 Chrome/Chromium 二进制时 SKIP 该段，其余段照常断言。
- control_profile_trace.test.js 第 5–6 段（HTTP）：先做 loopback 探活
  （127.0.0.1 临时端口 listen + fetch），不可达才 SKIP；探活通过后任何失败都算真失败。
  HTTP 端口改为临时空闲端口，避免固定端口并行冲突（oauth.test.js 同）。
- doctor_snapshot.test.js symlink 段：Windows 无 symlink 权限（EPERM/EACCES）时 SKIP 该段。
- terminal.test.js iTerm2 段：既有逻辑，非 macOS / iTerm2 未运行时 SKIP。

## 覆盖率基线

命令（Node 内置覆盖率，无第三方依赖）：

```bash
GEMINI_COOPERATION_ENV_FILE=/dev/null MAC_MCP_ALLOWED_DIRS="" npm run test:coverage
# 等价于 node --experimental-test-coverage --test <test:core 的 11 个文件>
```

结果（2026-12-18，Linux，Node v22.24.0；16 个 test 计入 node:test 汇总，全部 pass）：

- all files：line 72.57% / branch 55.21% / funcs 59.89%
  （含 test 文件本身，偏高；下表为核心模块口径）

| 模块 | line % | branch % | funcs % |
| --- | ---: | ---: | ---: |
| src/platform.js | 87.50 | 90.00 | 66.67 |
| src/cooperation/quota_health.js | 100.00 | 80.00 | 100.00 |
| src/cooperation/updater.js | 12.54 | 40.00 | 11.11 |
| src/cooperation/db.js | 79.88 | 56.24 | 86.27 |
| src/cooperation/db_intel.js | 91.63 | 57.22 | 92.31 |
| src/cooperation/news.js | 89.42 | 34.46 | 90.10 |
| src/cooperation/web.js | 57.89 | 49.65 | 57.89 |
| src/audit.js | 70.05 | 60.00 | 75.00 |
| src/snapshot.js | 92.19 | 68.42 | 53.85 |
| src/tools/terminal.js | 87.88 | 67.02 | 60.00 |
| src/tools/desktop.js | 71.58 | 42.42 | 56.25 |

已知短板：updater.js 几乎无直接测试（仅被 import），是下一阶段补测首选；
news.js / db_sync.js 分支覆盖偏低。覆盖率只作基线记录，暂不设 CI 阈值门禁，
CI 仅在 ubuntu 上把摘要写入 step summary。

## checkJs 白名单（typecheck）

- `npm run typecheck` = `tsc --noEmit -p jsconfig.json`
- devDependencies：typescript ^5.9.3、@types/node ^22.20.8（仓库有 package-lock.json，
  lockfile 已同步更新；无 lockfile 的仓库才需要改用 npx 方案）。
- 白名单（jsconfig.json include）：src/platform.js、src/cooperation/updater.js、
  src/cooperation/quota_health.js。2026-12-18 实测零错误。
- 扩大白名单时：把文件加入 include，补 JSDoc 直到零错误，再提交；不要用
  `// @ts-nocheck` 绕过。

## 性能基线（P2-4，2026-12-18 实测）

环境：Altare Linux x86_64（共享机），Node v22.24.0，`--cooperation-only` 模式。
macOS 上 Swift 壳 + WKWebView 的开销不在此列，数字仅作引擎侧回归基线。

| 指标 | 实测 | 方法 |
| --- | --- | --- |
| 冷启动到 HTTP 可响应 | 766 / 771 / 794 ms（中位 771 ms） | 进程启动到 `GET /cooperation` 成功，3 次 |
| 首页 HTML | 463,055 字节 | curl 下载量（含内联 CSS/JS） |
| 空闲 RSS | 约 86–97 MB | 启动后 8s / 18s ps 采样 |
| 空闲 CPU | 约 3–5.6%（含启动余波，共享机噪声大） | ps %CPU 采样 |

轮询与抓取频率（代码现状）：

- 额度面板自动刷新：30s 一次，仅窗口可见且额度 Tab 激活时
  （web_client_settings.js 末尾 setInterval，document.hidden 时跳过）；
  SSE 推送即时更新，轮询只是兜底。
- 派发忙碌状态：60s 一次，窗口隐藏时跳过。
- 资讯信源 TTL：5–15 分钟分级（news.js SECTION_TTL_MS），且资讯模块
  延迟加载，首次打开「热点」Tab 前零抓取。
- 额度低余量告警在额度同步路径上即时评估，不依赖前端轮询，
  因此窗口隐藏降频不影响告警及时性。

后续优化候选：首页 HTML 463KB 可考虑 gzip（本地回环收益有限，低优先）；
空闲 CPU 需在 macOS 真机用 Activity Monitor 复测壳+引擎合计。
