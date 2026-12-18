# Windows 使用指南（Gemini Cooperation）

> 状态：**代码已适配，未在 Windows 真机验证**。协作核心（提示词 / 会话 / 队列 / 额度 / 热点）
> 以纯协作模式（cooperation-only）在浏览器中运行；macOS 原生 App 专属功能按下方降级表处理。
> 数据全部保存在本机，不做云同步（本地优先）。

## 系统要求

- Windows 10 / 11（64 位）
- [Node.js](https://nodejs.org/) **≥ 22.5**（使用内置 `node:sqlite`，无需编译原生模块）
- 可选：[Git for Windows](https://git-scm.com/download/win)（工作区 Git 状态、跨设备 Git 快照、
  隧道 bash 脚本需要；不装不影响协作核心）
- 可选：Chrome / Edge（加载 `extensions/gemini-web-bridge` 扩展同步 Gemini 网页版额度）

## 安装与启动

```powershell
git clone https://github.com/rycan-top/gemini-cooperation.git
cd gemini-cooperation
.\start-windows.ps1
```

或双击仓库根目录的 **`start-windows.bat`**。

启动脚本会：

1. 检查 Node.js ≥ 22.5（不满足时给出升级提示并退出）；
2. 首次运行自动 `npm install --omit=dev`；
3. 以纯协作模式启动本地服务（仅监听 `127.0.0.1:3848`，不暴露公网）；
4. 服务就绪后自动打开浏览器 `http://127.0.0.1:3848/cooperation`。

停止：在启动窗口按 `Ctrl+C`。端口被占用时可换端口：
`.\start-windows.ps1 -Port 3850` 或 `start-windows.bat 3850`。
若服务已在运行，脚本只会打开浏览器，不会重复启动。

> PowerShell 执行策略拦截时，用
> `powershell -ExecutionPolicy Bypass -File .\start-windows.ps1` 启动，
> 或直接用 `start-windows.bat`。

手动启动（等价命令）：

```powershell
npm install --omit=dev
node src\index.js --cooperation-only --port 3848
```

## 数据目录

| 内容 | 路径 |
| --- | --- |
| 数据库 / 设置 / 密钥 | `%USERPROFILE%\.gemini-cooperation\`（`data.db`、`secrets.env`、`.env`） |
| 导出文件 | `%USERPROFILE%\Documents\GeminiExports\`（可在设置中改，支持 `~/` 与 `~\` 前缀） |
| MCP 运行状态（可选扩展） | `%USERPROFILE%\.gemini\mac-mcp-run\` |

注意：若「文档」被 OneDrive 重定向，默认导出目录仍是
`%USERPROFILE%\Documents\GeminiExports`，可在设置里指向 OneDrive 目录。
备份/迁移：停服后复制整个 `.gemini-cooperation` 目录即可。

环境变量（可选）：

| 变量 | 作用 |
| --- | --- |
| `GEMINI_COOPERATION_DB_PATH` | 自定义数据库文件路径 |
| `GEMINI_COOPERATION_EXPORT_DIR` | 自定义导出目录 |
| `MAC_MCP_ALLOWED_DIRS` | MCP 允许目录，Windows 用 `;` 分隔（如 `C:\Projects;D:\Work`） |
| `MAC_MCP_SHELL` | 指定 shell（如 `C:\Program Files\PowerShell\7\pwsh.exe` 或 `cmd.exe`） |
| `MAC_MCP_BASH_BIN` | 指定 Git Bash 路径（隧道脚本用） |
| `MAC_MCP_DISABLE_NOTIFY=1` | 关闭桌面通知（toast） |

## 功能降级表

| 功能 | macOS | Windows | 说明 |
| --- | --- | --- | --- |
| 协作面板（提示词/会话/队列/预览/热点） | ✅ 原生 App + Web | ✅ 浏览器 Web | 纯协作模式，功能一致 |
| 额度监控（扩展同步 / API 余额） | ✅ | ✅ | Chrome 扩展路径选仓库内 `extensions\gemini-web-bridge` |
| Gemini 原生 App 额度通道 B / 本地会话读取 | ✅ | ❌ unsupported | 无 Gemini.app；API 返回 `unsupported: true` 标记 |
| 打开 Gemini 会话 | ✅ 原生 App 深链 | ⚠️ 回退网页版 | 自动打开 `gemini.google.com` 对应会话 |
| 队列发送到 Gemini | ✅ 自动粘贴+发送 | ⚠️ 复制到剪贴板 | 手动切到浏览器 `Ctrl+V`；队列项保持待发送 |
| 剪贴板读写 | ✅ pbcopy/pbpaste | ✅ PowerShell Get/Set-Clipboard | 中文按 UTF-8 传递（待真机验证） |
| 打开文件/文件夹、定位文件 | ✅ Finder | ✅ 资源管理器（`start` / `explorer /select,`） | |
| 文件夹选择器 | ✅ 系统对话框 | ✅ FolderBrowserDialog | |
| 桌面通知 | ✅ 系统通知 | ⚠️ Toast（PowerShell WinRT） | 借用 PowerShell 的 AppId 显示；被系统专注模式拦截时静默失败 |
| Shell 执行（验证命令/快速运行/MCP run_shell） | zsh | PowerShell（pwsh 优先，其次 Windows PowerShell 5.1） | 命令语法需写 PowerShell；可用 `MAC_MCP_SHELL=cmd.exe` 切换 |
| 文件搜索 | rg / git grep / grep | rg.exe / git grep / Node 内置回退 | 无需安装 grep/find |
| 研究包 ZIP 打包 | zip | PowerShell Compress-Archive | 失败时仍保留文件夹包 |
| AppleScript / 快捷指令 / 截图 / 列出运行中 App | ✅ | ❌ unsupported | MCP 工具返回 unsupported JSON 标记，不崩溃 |
| iTerm2 / Terminal.app 终端控制 | ✅ | ❌ unsupported | tmux/WezTerm/Kitty 适配器在 Windows 未验证 |
| 公网隧道（ngrok/Cloudflare/Tailscale） | ✅ launchd + bash 脚本 | ⚠️ 需 Git Bash | 无 bash 时 API 返回 unsupported 标记；launchd 常驻不适用 |
| 应用内更新 | ✅ DMG / Sparkle / 热更新 | ⚠️ `git pull` 后重启 | 更新检查不会给出 .dmg 下载链接 |
| 开机自启 / 菜单栏 / 全局快捷键 | ✅ 原生 App | ❌ | 可用任务计划程序或启动文件夹放 `start-windows.bat` 快捷方式 |

## 常见问题

- **端口 3848 被占用**：换端口启动（见上），或结束占用进程后重试。
- **中文剪贴板/通知乱码**：脚本与引擎均按 UTF-8 传递；若仍乱码请反馈
  Windows 版本与 PowerShell 版本（`$PSVersionTable`）。
- **验证命令在 macOS 上能跑、Windows 报错**：验证命令在 Windows 以 PowerShell
  执行，`&&`、环境变量写法等需按 PowerShell 语法调整（如 `$env:FOO`）。
- **杀毒软件拦截 PowerShell 子进程**：剪贴板/通知/选文件夹通过 PowerShell
  实现；被拦截时对应功能报错但协作核心不受影响。
