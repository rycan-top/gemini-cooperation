# Gemini Cooperation（Gemini 协作桌面应用）

一个面向 macOS 的原生桌面应用（**`Gemini Cooperation.app`**）与本地智能工作台——内置自包含 Node.js 引擎与 `WKWebView` 原生浮窗，**拖入 `/Applications` 双击即用**，所有数据保存在本机 `~/.gemini-cooperation/data.db`（SQLite WAL）。

> **美学设计**：内置 **「宋韵工笔」**（暖米白宣纸 / 黑底描金 + 复古金箔 + 矿物质石青 + 四角梅兰竹菊工笔留白）与 **「水墨风」**（纯墨五色 + 烟波素宣 / 玄墨朱砂双态山水画卷）两套纯净东方主题，顶栏一键实时切换，原生窗口底色同步联动。

<p align="center">
  <img src="docs/assets/preview-song.png" alt="宋韵 · 梅兰竹菊素宣描金" width="49%" />
  <img src="docs/assets/preview-ink.png" alt="水墨风 · 烟波素宣" width="49%" />
</p>

## 立即下载与一键安装（macOS 13+ · Apple Silicon）

### ⚡ 推荐：终端一行命令直接安装（免进系统设置弹窗，装完自动打开）

```bash
curl -fsSL https://raw.githubusercontent.com/rycan-top/gemini-cooperation/main/scripts/install-app.sh | bash
```

> 自动检测本机环境：已有 Node.js ≥ 22.5 时自动下载 **12 MB 轻量版**，否则自动下载 **40 MB 独立版**；也可在末尾加 `-s -- --lite` 或 `-s -- --standalone` 手动指定。

### 📦 直接下载 `.dmg` 安装包

| 版本 | 体积 | 直接下载链接 | 说明 |
| --- | ---: | --- | --- |
| **轻量版（Lite）** | **12 MB** | [点击下载 Gemini-Cooperation-1.5.1-arm64-lite.dmg](https://github.com/rycan-top/gemini-cooperation/releases/latest/download/Gemini-Cooperation-1.5.1-arm64-lite.dmg) | 推荐开发者，本机已有 Node.js ≥ 22.5 即可双击即用 |
| **独立版（Standalone）** | **40 MB** | [点击下载 Gemini-Cooperation-1.5.1-arm64-standalone.dmg](https://github.com/rycan-top/gemini-cooperation/releases/latest/download/Gemini-Cooperation-1.5.1-arm64-standalone.dmg) | 内置 Node.js 22 运行时，完全零依赖开箱即用 |

> *浏览器直接下载 `.dmg` 拖入 `/Applications` 后，如首次打开提示「无法验证开发者」，执行一次 `xattr -dr com.apple.quarantine "/Applications/Gemini Cooperation.app"` 即可直接双击启动（无需进入系统设置）。*

---

## 核心功能

- **独立 macOS 桌面 App（双击即用）**：内嵌完整协作引擎，自动托管本地后台进程，支持菜单栏常驻 / Dock 图标双形态切换、原生登录项开机自启、**4 步首次启动引导向导**与全局快捷键（`⌘⇧G` 呼出浮窗、`⌘⇧R` 引用追问、`⌘⇧E` 报错送修、`⌘⇧S` 区域截图提问）。
- **双层自动更新（免换包热更新 + 原生壳升级）**：
  - **免换包热更新（默认开启）**：每次向 `main` 推送前端/服务端改动时，GitHub Actions 自动打包约 **400 KB** 的 `hot-bundle.tar.gz` + SHA256 清单至滚动通道 `hot-latest`；App 启动自动校验并热切换至 `~/.gemini-cooperation/hot-server/`，**不替换 `.app`、不触发 Gatekeeper 拦截、不丢失辅助功能权限**，启动异常自动回退内置版本。
  - **原生壳升级**：仅在 Swift 原生壳变更时通过 GitHub Releases `.dmg` / Sparkle 2 升级。
- **双美学风格 & 四态主题**：顶栏一键切换「宋代美学 / 水墨风」，设置内自由切换浅色 / 深色与背景意境画卷（宋代月洞框景 / 墨韵双态山水画卷）。
- **多平台额度监控 & 精细化用量告警（额度 Tab）**：
  - 汇总展示 Antigravity（`5h + 7d` 双周期池）、Gemini App（Chrome 扩展无感同步 + 客户端后台读取）、DeepSeek API 实时余额；
  - 支持**按模型多选**（默认全不选，未选模型不告警）、**时间窗口选择**（`5h 滚动池` / `Weekly 周池` / `5h + Weekly`）及**剩余比例阈值**触发原生桌面告警通知。
- **全球 AI 热点与开源热榜（热点 Tab）**：聚合 40+ 一手信源（各大模型厂商官方动态、GitHub Releases / 飙升榜、Hugging Face 论文与模型首发、HN / Lobsters 等），按天分组倒排、未读追踪、软删除防复活、可选 Gemini Flash 中文一句话摘要。
- **提示词库 & 会话归档（提示词 / 会话 Tab）**：支持 `{{变量}}` 模板、SQLite FTS5 全文搜索、文件夹树拖拽分类、一键导出 Markdown、跨设备 Git 快照（GitHub / Gitee）。
- **协作队列 & Markdown 渲染（队列 / 预览 Tab）**：支持图文排队发送、KaTeX 公式、Mermaid 图表渲染与高清 PNG / PDF 导出（全部本地离线静态库，无外部 CDN 依赖）。
- **可选 Mac MCP Server 扩展（默认隐藏，设置内一键开关）**：普通用户开箱零打扰；进阶用户可在「设置与同步 → Mac MCP 扩展能力」中开启，启用前提供完整接入须知与一键复制给 AI 的配置提示词。

---

## 安装与启动（App 形态优先）

### 方式一：安装独立 `Gemini Cooperation.app` / `.dmg`（推荐，双击即用）

1. **直接安装打包好的 `.dmg` 或源码一键构建安装**：
   - 直接点击上方表格中的 **轻量版（12 MB）** 或 **独立版（40 MB）** 链接下载 `.dmg`，打开后将 **`Gemini Cooperation.app`** 拖入 **`Applications`（应用程序）** 文件夹；
   - 或在本地仓库中一行命令打包安装：
     ```bash
     git clone https://github.com/rycan-top/gemini-cooperation.git gemini-cooperation
     cd gemini-cooperation
     npm install
     npm run install:app    # 构建独立版 Gemini Cooperation.app 并安装到 /Applications
     npm run build:dmg:lite # 生成 ~12 MB 轻量版 .dmg
     npm run build:dmg:all  # 同时生成 lite + standalone 双版本 .dmg 与 SHA256SUMS
     ```
2. **双击启动（首次打开解除安全拦截提示）**：
   - 在启动台或 `/Applications` 中双击 **`Gemini Cooperation`** 即可自动拉起内置协作服务并打开桌面面板；
   - **社区构建版首次打开提示**：若未经过 Apple Developer ID 公证，macOS Gatekeeper 首次可能会提示「无法验证开发者」或「已损坏」，只需放行一次即可正常双击使用：
     - 打开 **「系统设置 → 隐私与安全性」**，在拦截提示旁点击 **「仍要打开」**；
     - 或在终端执行一次：`xattr -cr "/Applications/Gemini Cooperation.app"`
   - *平台说明*：Releases 预编译 `.dmg` 默认面向 **Apple Silicon（M 系列芯片）+ macOS 13+**；
     **Intel Mac** 可本地构建 Universal / x86_64 版（见下方「系统要求与平台支持」），
     **Windows** 以浏览器纯协作模式运行（见 [`docs/windows.md`](docs/windows.md)）。
     两者均已完成代码适配，但**尚未真机验证**。
   - 右键菜单栏图标可直接切换「在 Dock 中显示图标」「开机自动启动」「纯协作模式 / 完整协作 + Mac MCP 模式」。
3. **首次启动权限引导向导（Onboarding）**：
   - 首次打开 `Gemini Cooperation.app` 会弹出 **4 步引导向导**（概览 → 辅助功能 → 额度通道 A/B 说明 → 系统通知与合规提示），提供一键跳转开启「辅助功能」与「系统通知」授权、一键复制 Chrome 扩展目录路径并在返回窗口时自动刷新状态；后续也可从「设置 → 应用更新与引导」或菜单栏 **「首次启动向导…」** 重新打开。
   - **（开发者提示）**：若需频繁自行重新编译源码，建议在「钥匙串访问」创建并始终信任自签名代码签名证书，然后通过 `COOPERATION_SIGN_IDENTITY="你的证书名称" npm run install:app` 构建，重编译后无需重新授予辅助功能权限。
4. **正式发布、Developer ID 公证与 Sparkle 2 自动更新**：
   - 本仓库已内置 Hardened Runtime 权限配置（`entitlements.plist` / `entitlements-node.plist`）、`xcrun notarytool` 公证装订脚本、`scripts/generate-appcast.mjs` 与 GitHub Actions 自动构建发布工作流（`.github/workflows/release.yml`）。
   - 完整配置方法见 [`docs/RELEASE_GUIDE.md`](docs/RELEASE_GUIDE.md)；本地运行 `npm run build:notarize` 即可执行签名、公证、装订与 Gatekeeper 校验，推送 `v*` 标签即可自动发布 Release `.dmg`、`appcast.xml` 与 `SHA256SUMS.txt`。

### 方式二：向导脚本一键部署（CLI / 后台服务模式）

如果你习惯使用命令行或仅需 Web 面板（`http://127.0.0.1:3848/cooperation`），支持 Node.js `>= 22.5.0`（使用内置 `node:sqlite`，零 C++ 原生编译依赖）：

```bash
git clone https://github.com/rycan-top/gemini-cooperation.git gemini-cooperation
cd gemini-cooperation
bash scripts/setup.sh
```

> 支持静默参数一步到位（纯协作 + 编译安装 App + 开机自启）：
> ```bash
> bash scripts/setup.sh --cooperation-only --build-app --launchagent --yes
> ```

### 系统要求与平台支持

| 平台 | 形态 | 要求 | 状态 |
| --- | --- | --- | --- |
| macOS 13+（Apple Silicon） | 原生 App `.dmg`（lite / standalone） | standalone 零依赖；lite 需本机 Node.js ≥ 22.5 | ✅ 已发布验证 |
| macOS 13+（Intel） | 原生 App 本地构建 | Xcode Command Line Tools；standalone 需对应架构官方 Node | ⚠️ 代码已适配，**未真机验证** |
| Windows 10/11 | 浏览器纯协作模式 | Node.js ≥ 22.5（可选 Git for Windows） | ⚠️ 代码已适配，**未真机验证** |
| Linux | 浏览器纯协作模式 | Node.js ≥ 22.5 | ⚠️ 核心测试在 CI 运行，桌面集成为回退实现 |

**Intel Mac 本地构建**（在任意 Mac 上交叉构建亦可）：

```bash
npm install
# Universal（arm64 + x86_64，Swift 主程序与内嵌 Node 均 lipo 合并）：
# standalone 需先下载 nodejs.org 的 darwin-x64 官方 Node 并指定路径
COOPERATION_NODE_BIN_X86_64=/path/to/node-v22.x-darwin-x64/bin/node \
  ARCHS=universal npm run build:dmg:all
# 仅 Intel 版：
COOPERATION_NODE_BIN_X86_64=/path/to/node-v22.x-darwin-x64/bin/node \
  ARCH=x86_64 npm run build:dmg
# 轻量版（复用本机 Node，无需下载跨架构 Node）：
ARCHS=universal npm run build:dmg:lite
```

产物命名：`Gemini-Cooperation-<版本>-<arm64|x86_64|universal>-<lite|standalone>.dmg`。

**Windows 启动**：双击 `start-windows.bat` 或运行 `.\start-windows.ps1`
（自动检查 Node ≥ 22.5、装依赖、启动纯协作模式并打开浏览器）。
数据目录、功能降级表与常见问题见 [`docs/windows.md`](docs/windows.md)。

---

## 可选功能配置指引

### 1. 开启 Mac MCP Server 扩展（默认关闭）

默认情况下，`Gemini Cooperation.app` 以纯净协作模式运行，顶部导航栏不显示 `MCP` 标签页。如需让 AI 读写本机工作区、执行终端或控制桌面：

1. 点击右上角 **设置（齿轮图标）**，打开 **「Mac MCP 扩展能力（可选） → 启用 Mac MCP Server 扩展」** 开关；
2. 弹窗会展示两项关键使用须知及 **3 条可直接复制 / 填入队列发给 AI 的配置提示词**：
   - **本地使用限制**：在本地 Gemini 桌面端中，自定义 MCP 工具**仅在「任务（Task）」模式**下才会调用，普通「对话（Chat）」模式不会触发；
   - **远程网络前置**：若需通过网页版 `gemini.google.com` 或外部网络访问本机 MCP，**必须先配置公网 HTTPS 域名 / 隧道**（ngrok 固定域名 / Cloudflare Tunnel / Tailscale Funnel），并以双端口 OAuth 模式运行（`:3847` 对外 MCP，`:3848` 本机协作面板物理隔离绝不暴露公网）。
3. 确认开启后，顶部标签栏即显示 **`MCP`** 标签页，可一键启停公网隧道、审批 6 位本地 PIN 写操作及查看实时工具审计日志。

### 2. Gemini App 额度 A/B 双通道说明（优先级、扩展路径与 B 方案注意点）

系统内置 **A → B 自动回退双通道**，无需手动切换：优先读取通道 A（Chrome 扩展），通道 A 离线时自动切至通道 B（原生客户端最小化保活）。

- **通道 A（推荐 · Chrome 扩展无感同步）**：
  - **扩展目录位置**：
    - 通过 `.dmg` / 一键脚本安装：`/Applications/Gemini Cooperation.app/Contents/Resources/extensions/gemini-web-bridge`（可在引导页或设置中一键复制）
    - 通过 `git clone` 源码运行：项目根目录下的 `extensions/gemini-web-bridge`
  - **加载方法**：打开 Chrome 访问 `chrome://extensions/` → 开启右上角 **「开发者模式」** → 点击 **「加载已解压的扩展程序」** 并选中上述目录 → 保持任意一个已登录 `https://gemini.google.com/app` 标签页即可自动同步。
- **通道 B（原生客户端后台只读）及注意点**：
  - **工作机制**：首次同步时通过 macOS 无障碍 API 自动打开 `Gemini.app` 的「设置 → 用量限额」窗口，读取后立即**最小化到程序坞**后台保活，后续每 2 分钟及每次回复完成时静默刷新（手动点刷新立即生效）。
  - **注意事项**：需保持 `Gemini.app` 处于运行状态并已授予「辅助功能」权限；建议保留最小化的「用量限额」窗口（若手动关闭，后台会按需重新静默打开并最小化）。
  - **零注入安全说明**：通道 B 仅调用 macOS 系统公开的无障碍只读接口，**不注入代码、不修改 `Gemini.app` 二进制或内存、不拦截网络包、也不读取或盗用 Cookie**。

### 3. 外部账号与 API 配置（可选）

所有配置保存在 `~/.gemini-cooperation/.env`（独立 `.app` 首次启动时自动初始化）或界面弹窗中，不填不影响核心功能：

| 配置项 | 配置位置 | 作用 |
|---|---|---|
| `MAC_MCP_GITHUB_TOKEN` | `~/.gemini-cooperation/.env` | 提升热点中 GitHub 仓库/Release 抓取额度（无 Token 60 次/小时，配置后 5000 次/小时） |
| `DEEPSEEK_API_KEY` | 页面「额度」页卡片或 `secrets.env` | 实时展示 DeepSeek 官方 API 账户余额 |
| Gemini API Key（中文摘要） | 页面「热点 → 信源健康抽屉」 | 为英文开源/论坛资讯生成一句话中文摘要 |
| Git 跨设备快照仓库 | 页面「设置 → 高级与数据维护」 | 填写私有 GitHub / Gitee 仓库地址，一键 Push / Pull 提示词与文件夹快照 |

---

## 安全与隐私设计

- **数据完全本地化**：SQLite 数据库、审批密钥、操作日志全部存储在用户本机目录（`~/.gemini-cooperation/` 与 `~/.gemini/`），不上传任何第三方统计。
- **防跨站请求保护**：所有协作写接口同时校验 `isLoopback ∧ validOrigin ∧ X-Cooperation-Token`（动态内存随机令牌）。
- **双端口物理隔离**：开启公网隧道时，协作 UI 与审计面板仅绑定 `127.0.0.1:3848`，与公网 MCP 端口彻底隔离。
- **Secret Shield 脱敏**：MCP 工具输出层自动掩码常见私钥块与 API Key 前缀，防止凭据意外泄漏。

### 合规与安全使用提示

- 本项目定位为**个人本地效率辅助工具**（提示词管理、本地会话归档、官方界面只读额度观测与人工队列编排），遵循 Google 服务条款中关于个人合理使用的边界；
- **请勿将本项目用于**：多账号矩阵批量刷量、无人值守高频并发循环请求、自动化绕过平台限流，或将个人订阅账号二次封装转售/中转给第三方；
- 队列发送请按正常人工问答节奏使用，所有本地状态与数据仅保存在 `~/.gemini-cooperation/`，绝不上传任何第三方服务器。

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
├── .github/workflows/release.yml       # GitHub Actions 自动构建 Release DMG & appcast.xml
├── apps/gemini-cooperation-menubar/    # macOS 原生 App（Swift）、entitlements 与签名公证脚本
├── docs/RELEASE_GUIDE.md               # Developer ID 签名公证与 Sparkle 2 自动更新指南
├── scripts/
│   ├── setup.sh                        # CLI 一键安装与配置向导
│   └── generate-appcast.mjs            # Sparkle 2 appcast.xml 与 SHA256SUMS 生成脚本
├── bin/                                # 启动脚本与隧道管理脚本（ngrok / cloudflared / tailscale）
├── src/
│   ├── index.js                        # 统一入口（--cooperation-only / --oauth / --http / stdio）
│   ├── cooperation/                    # 协作核心（web.js、hud/、db.js、quota.js、news.js、updater.js）
│   ├── tools/                          # 可选 Mac MCP 工具集
│   └── oauth.js / audit.js / pin_gate.js
├── extensions/gemini-web-bridge/       # 可选 Chrome MV3 扩展
└── test/                               # 单元测试套件
```

---

## 开源协议（MIT License）

本项目基于 **[MIT License](LICENSE)** 开源：
- 你可以自由地使用、复制、修改、合并、发布、分发及用于个人或商业用途；
- 唯一要求是在分发副本或衍生作品中保留原版权声明（`Copyright (c) 2026 rycan-top`）与 `LICENSE` 许可文本。
