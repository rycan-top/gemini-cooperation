# Gemini Cooperation（Gemini 协作桌面面板）

一个面向 macOS 的 **Gemini 本地桌面协作面板**（可选开启 **Mac MCP Server** 深度协同能力），采用零外部构建依赖的轻量 Web 面板 + 原生 macOS 菜单栏浮窗（`WKWebView`）架构，所有数据保存在本机 `~/.gemini-cooperation/data.db`（SQLite WAL）。

> **美学设计**：内置 **「宋韵工笔」**（暖米白宣纸 / 黑底描金 + 复古金箔 + 矿物质石青 + 四角梅兰竹菊工笔留白）与 **「水墨风」**（纯墨五色 + 烟波素宣 / 玄墨朱砂双态山水画卷）两套纯净东方主题，顶栏一键实时切换，原生窗口底色同步联动。

<p align="center">
  <img src="docs/assets/preview-song.png" alt="宋韵 · 梅兰竹菊素宣描金" width="49%" />
  <img src="docs/assets/preview-ink.png" alt="水墨风 · 烟波素宣" width="49%" />
</p>

---

## 核心功能

- **双美学风格 & 四态主题**：顶栏一键切换「宋代美学 / 水墨风」，设置内自由切换浅色 / 深色与背景意境画卷（宋代月洞框景 / 墨韵双态山水画卷）。
- **多平台额度监控（额度 Tab）**：汇总展示 Antigravity、Gemini App（支持 Chrome 扩展无感同步与客户端后台读取）、DeepSeek API 实时余额与低额度 macOS 系统通知。
- **全球 AI 热点与开源热榜（热点 Tab）**：聚合 40+ 一手信源（各大模型厂商官方动态、GitHub Releases / 飙升榜、Hugging Face 论文与模型首发、HN / Lobsters 等），按天分组倒排、未读追踪、软删除防复活、可选 Gemini Flash 中文一句话摘要。
- **提示词库 & 会话归档（提示词 / 会话 Tab）**：支持 `{{变量}}` 模板、SQLite FTS5 全文搜索、文件夹树拖拽分类、一键导出 Markdown、跨设备 Git 快照（GitHub / Gitee）。
- **协作队列 & Markdown 渲染（队列 / 预览 Tab）**：支持图文排队发送、KaTeX 公式、Mermaid 图表渲染与高清 PNG / PDF 导出（全部本地离线静态库，无外部 CDN 依赖）。
- **可选 Mac MCP Server（变更 / MCP Tab）**：同仓兼容完整 MCP 服务端，开启后支持工作区 Git Diff 实时监控、高危写操作本地 6 位 PIN 审批、实时审计日志、文件自动快照与一键回滚。

---

## 两种运行模式（为什么同仓兼容 MCP）

本项目采用 **「同仓双模式」** 设计，按需选择启动方式：

| 运行模式 | 启动命令 | 监听端口 | 适用人群 |
|---|---|---|---|
| **纯协作模式（推荐新手）** | `npm run start:cooperation` | 仅 `127.0.0.1:3848` | 只想使用桌面协作台（额度、热点、提示词、会话、队列、渲染），**零公网暴露、零 MCP 配置** |
| **完整协作 + MCP 模式** | `npm run start:oauth` 或 `stdio` | `:3847`（MCP）+ `:3848`（本机协作） | 需要让 Gemini.app / Claude / Cursor 通过 MCP 读写本机代码、实时看 Diff、审阅高危命令的进阶用户 |

> 双端口隔离下，`:3848` 协作与审计界面**物理不挂载**在对外 MCP 端口上，绝不会通过公网隧道暴露。

---

## 一键安装与快速启动（新用户 1 分钟跑起来）

### 前置要求

- **操作系统**：macOS 13+（Web 面板可在任意支持 Node 22 的系统用浏览器访问；原生菜单栏浮窗与辅助功能集成仅支持 macOS）
- **Node.js**：`>= 22.5.0`（使用 Node 内置 `node:sqlite`，**零 C++ 原生模块编译**）
- **可选**：如需编译原生菜单栏 App（`Gemini Cooperation.app`），需安装 Xcode Command Line Tools（`xcode-select --install`）

### 方式一：一键安装向导（推荐）

```bash
git clone https://github.com/rycan-top/gemini-cooperation.git gemini-cooperation
cd gemini-cooperation
bash scripts/setup.sh
```

安装向导会自动完成：
1. 自动探测本机 Node.js >= 22.5（兼容 Homebrew / nvm / 系统 PATH）；
2. 安装 npm 依赖并初始化 `~/.gemini-cooperation/` 数据目录与默认 `.env`；
3. 让你选择 **纯协作模式** 或 **完整协作 + MCP 模式**；
4. 可选：自动编译并安装 `Gemini Cooperation.app` 到 `/Applications/`；
5. 可选：按当前用户目录动态生成 `LaunchAgent` 并注册开机自启。

> 支持静默参数一步到位（例如纯协作 + 编译 App + 开机自启）：
> ```bash
> bash scripts/setup.sh --cooperation-only --build-app --launchagent --yes
> ```

### 方式二：3 条命令极速试玩（无需编译 App）

```bash
git clone https://github.com/rycan-top/gemini-cooperation.git gemini-cooperation
cd gemini-cooperation
npm install
npm run start:cooperation
```

然后在浏览器打开：**http://127.0.0.1:3848/cooperation** 即可立即使用！

---

## 新用户接入完整清单（按需一步步配置）

本项目遵循 **「零配置可启动，高级能力按需开关」** 原则。下面按使用深度列出新接入时每一步该做什么：

### 第一步：必做基础接入（0 配置）

1. 启动服务（`npm run start:cooperation` 或通过 `setup.sh` 注册开机自启）。服务启动时会自动读取仓库根目录的 `.env`（无需手工写进 LaunchAgent plist）。
2. 打开 `http://127.0.0.1:3848/cooperation`（或启动 `/Applications/Gemini Cooperation.app`）。
3. **Antigravity 双周期额度开箱即用**：只要本机已登录并运行 Antigravity（或安装 `agy` CLI），协作面板会通过内置的零依赖环回探针直连本机 Language Server 读取 `5h + 7d` 双周期额度，无需额外安装外部脚本。
4. **兼容性提示**：内置自动检测 SQLite FTS5 模块——若本机使用 Homebrew Node（未编译 `ENABLE_FTS5`），会自动平滑降级为普通表 + `LIKE` 子串搜索，不会崩溃。
5. 点击右上角 **「宋韵 / 水墨」** 切换你喜欢的风格；点击齿轮图标可切换浅色 / 深色与背景纹饰。

### 第二步：可选 — 启用原生 macOS 菜单栏浮窗与快捷键

如果你希望像原生工具一样按 `⌘⇧G` 随时呼出协作浮窗、支持一键向 Gemini.app 粘贴/发送队列：

1. **编译安装**：运行 `npm run build:app`，并将生成的 `apps/gemini-cooperation-menubar/Gemini Cooperation.app` 拖入 `/Applications/`（`setup.sh` 已可自动完成）。
2. **授予辅助功能权限（用于自动发送与会话同步）**：
   - 打开「系统设置 → 隐私与安全性 → 辅助功能」；
   - 点击 `+` 添加 `/Applications/Gemini Cooperation.app` 并打开开关。
3. **（进阶建议）避免重编译后重复授权**：
   - 默认构建采用 Ad-hoc 签名；若你计划自行修改源码并频繁重新编译，建议在 macOS「钥匙串访问」创建一个自签名「代码签名」证书（例如命名为 `Gemini Cooperation Local Signer`），然后在 `.env` 或终端设置：
     ```bash
     COOPERATION_SIGN_IDENTITY="你的证书名称" npm run build:app
     ```
4. **常用全局快捷键**：
   - `⌘⇧G`：显示 / 隐藏协作浮窗
   - `⌘⇧R`：引用当前选中文本并切入追问队列
   - `⌘⇧E`：快速捕获报错送修
   - `⌘⇧S`：区域截图提问

### 第三步：可选 — 安装 Chrome 扩展（无感同步网页额度 & 反向调研）

如需在协作面板中自动同步 `gemini.google.com` 网页端用量，或使用反向调研桥接：

1. 打开 Chrome 地址栏输入 `chrome://extensions/`，开启右上角 **「开发者模式」**。
2. 点击 **「加载已解压的扩展程序」**，选择本项目的 `extensions/gemini-web-bridge` 目录。
3. 保持一个已登录的 `https://gemini.google.com/app` 标签页即可自动同步。

### 第四步：可选 — 配置 AI 热点与外部账号（均可在页面内或 `.env` 配置）

以下配置**全部为可选项**，不填不影响核心功能：

| 配置项 | 配置位置 | 作用 |
|---|---|---|
| `MAC_MCP_GITHUB_TOKEN` | `.env` | 提升热点中 GitHub 仓库/Release 抓取额度（无 Token 60 次/小时，配置后 5000 次/小时） |
| `DEEPSEEK_API_KEY` | 页面「额度」页卡片或 `.env` | 实时展示 DeepSeek 官方 API 账户余额 |
| Gemini API Key（中文摘要） | 页面「热点 → 信源健康抽屉」 | 为英文开源/论坛资讯生成一句话中文摘要 |
| Git 跨设备快照仓库 | 页面「设置 → 高级与数据维护」 | 填写你自己的私有 GitHub / Gitee 仓库地址，一键 Push / Pull 提示词与文件夹快照 |

### 第五步：可选 — 接入 MCP 客户端（进阶）

如果你希望在 AI 客户端中调用本机文件编辑、终端执行、macOS 自动化或协作队列工具，请按客户端类型接入：

#### A. 本地 `stdio` 客户端（Antigravity / Claude Desktop / Cursor / Claude Code）

在客户端的 MCP 配置文件中添加：

```json
{
  "mcpServers": {
    "mac-mcp-server": {
      "command": "/你的node22绝对路径/bin/node",
      "args": ["/你的项目路径/gemini-cooperation/src/index.js"],
      "env": {
        "MAC_MCP_ALLOWED_DIRS": "/Users/你的用户名/Projects"
      }
    }
  }
}
```

#### B. 远程 OAuth 2.1 客户端（如 Gemini.app 自定义连接器）

1. 启动双端口 OAuth 模式（`:3847` 对外 MCP，`:3848` 仅限本机协作 UI）：
   ```bash
   npm run start:oauth
   ```
   首次启动会自动在 `~/.gemini/mac-mcp-secrets.json` 随机生成审批密码（用于 OAuth 授权确认页）。
2. 启动任意一种 HTTPS 隧道将 `127.0.0.1:3847` 映射到公网：
   - **Cloudflare Quick Tunnel（零注册）**：`npm run tunnel:start`
   - **ngrok（支持免费固定域名）**：先配置 `ngrok config add-authtoken <TOKEN>`，再运行 `MAC_MCP_NGROK_DOMAIN=你的域名.ngrok-free.dev npm run ngrok:start`
   - **Tailscale Funnel**：`npm run funnel:start`
3. 将终端输出的 `https://<你的隧道地址>/mcp` 填入客户端，按 OAuth 授权页提示输入本机审批密码完成连接。
4. 如需最高安全级别，可在 `.env` 中开启 `MAC_MCP_PIN_GATE=1`，所有写文件 / Shell 操作都会在协作面板弹出 6 位本地 PIN 确认条。

---

## 环境变量说明

完整模板见 [`.env.example`](.env.example)。所有配置项均为可选，默认零配置即可运行：

- **端口**：`MAC_MCP_LOCAL_PORT`（默认 `3848`）、`MAC_MCP_PORT`（默认 `3847`）
- **存储路径**：`GEMINI_COOPERATION_DB_PATH`（默认 `~/.gemini-cooperation/data.db`）、`GEMINI_COOPERATION_EXPORT_DIR`（默认 `~/Documents/GeminiExports`）
- **安全边界（仅 MCP 模式）**：`MAC_MCP_ALLOWED_DIRS`、`MAC_MCP_TOOL_PROFILE`（`readonly` / `coding` / `full`）、`MAC_MCP_PIN_GATE`、`MAC_MCP_SAFE_MODE`

---

## 安全与隐私设计

- **数据完全本地化**：SQLite 数据库、审批密钥、操作日志全部存储在用户本机目录（`~/.gemini-cooperation/` 与 `~/.gemini/`），不上传任何第三方统计。
- **防跨站请求保护**：所有协作写接口同时校验 `isLoopback ∧ validOrigin ∧ X-Cooperation-Token`（动态内存随机令牌）。
- **双端口物理隔离**：开启公网隧道时，协作 UI 与审计面板仅绑定 `127.0.0.1:3848`，与公网 MCP 端口彻底隔离。
- **Secret Shield 脱敏**：MCP 工具输出层自动掩码常见私钥块与 API Key 前缀，防止凭据意外泄漏。

---

## 开发与测试

```bash
# 运行全部自动化测试（需 Node >= 22.5）
npm test

# 仅运行协作与资讯核心测试
node test/cooperation.test.js
node test/cooperation_hud.test.js
node test/news.test.js

# 本机环境体检
npm run doctor
```

### 目录结构

```text
├── scripts/setup.sh                  # 一键安装与配置向导
├── bin/                              # 启动脚本与隧道管理脚本
├── src/
│   ├── index.js                      # 统一入口（--cooperation-only / --oauth / --http / stdio）
│   ├── cooperation/                    # 协作核心（web.js、hud/、db.js、quota.js、news.js、routes/）
│   ├── tools/                        # 可选 Mac MCP 工具集
│   └── oauth.js / audit.js / pin_gate.js
├── apps/gemini-cooperation-menubar/    # macOS 原生菜单栏浮窗源码（Swift）与构建脚本
├── extensions/gemini-web-bridge/     # 可选 Chrome MV3 扩展
└── test/                             # 单元测试套件
```

## License

[MIT](LICENSE)
