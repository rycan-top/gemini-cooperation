# macOS 正式发布、签名公证与 Sparkle 2 自动更新指南

本仓库已内置完整的 macOS 独立分发流水线：
- **Hardened Runtime 权限配置**：`apps/gemini-cooperation-menubar/entitlements.plist`、`entitlements-node.plist`
- **一键签名 / 公证 / 装订 / Sparkle 2 集成构建脚本**：`apps/gemini-cooperation-menubar/build.sh`
- **Sparkle 2 更新源生成脚本**：`scripts/generate-appcast.mjs`
- **GitHub Actions 自动发布流水线**：`.github/workflows/release.yml`

---

## 一、Apple Developer ID 签名与公证配置

外部用户下载 `.dmg` 后要避免 macOS Gatekeeper 拦截弹窗，需具备 **Apple Developer Program（$99/年）** 账号并完成以下一次性配置：

### 1. 创建并导出 Developer ID Application 证书
1. 登录 Apple Developer 后台 → **Certificates, Identifiers & Profiles** → 新建 **`Developer ID Application`** 证书（用于 Mac App Store 以外的独立分发）。
2. 双击安装到本机「钥匙串访问」后，右键该证书与私钥 → **导出为 `.p12`**（设置一个导出密码）。
3. 将 `.p12` 转为 Base64（用于 GitHub Actions Secret）：
   ```bash
   base64 -i DeveloperID.p12 | pbcopy
   ```
4. 查看准确证书名称：
   ```bash
   security find-identity -v -p codesigning
   # 示例输出: "Developer ID Application: Your Name (TEAMID1234)"
   ```

### 2. 本地一键签名 + 公证 + 装订（`.app` 与 `.dmg`）

推荐先保存一个本机 `notarytool` 钥匙串配置（或使用 App Store Connect API Key）：

```bash
# 方式 A：使用 Apple ID + App 专用密码存入钥匙串（一次性）
xcrun notarytool store-credentials "gemini-coop-notary" \
  --apple-id "you@example.com" \
  --team-id "YOUR_TEAM_ID" \
  --password "xxxx-xxxx-xxxx-xxxx"

# 执行签名、公证、装订并生成 dist/Gemini-Cooperation-1.5.0-arm64.dmg 与 SHA256SUMS.txt
COOPERATION_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID1234)" \
NOTARY_PROFILE="gemini-coop-notary" \
npm run build:notarize
```

也可以直接传入 App Store Connect API Key（CI 推荐）：

```bash
COOPERATION_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID1234)" \
ASC_KEY_PATH="/path/to/AuthKey_XXXX.p8" \
ASC_KEY_ID="XXXX" \
ASC_ISSUER_ID="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" \
npm run build:notarize
```

构建完成后脚本会自动执行：
- 对内嵌 `node`、`Sparkle.framework`（如存在）及主 `.app` 进行 `--options runtime --timestamp` 加固签名；
- 提交 `.app` 与 `.dmg` 至 Apple 公证服务并等待结果；
- 运行 `xcrun stapler staple` 装订公证票据并执行 `spctl` Gatekeeper 校验。

---

## 二、Sparkle 2 EdDSA 更新签名密钥

1. 从 [Sparkle Releases](https://github.com/sparkle-project/Sparkle/releases) 下载 `Sparkle-2.10.1.tar.xz` 并解压。
2. 生成 Ed25519 公私钥（私钥存入 macOS 钥匙串，终端输出公钥）：
   ```bash
   ./bin/generate_keys
   ```
3. 将导出的 **公钥** 配置到构建环境变量 `SPARKLE_PUBLIC_ED_KEY`（或 GitHub Secret 同名变量），`build.sh` 会自动写入 `Info.plist` 的 `SUPublicEDKey`。
4. 如需在 GitHub Actions 中自动签署 `.dmg`，导出私钥：
   ```bash
   ./bin/generate_keys -x sparkle_private.key
   cat sparkle_private.key   # 填入 GitHub Secret: SPARKLE_PRIVATE_ED_KEY
   ```

> 注：未放置 `Sparkle.framework` 时，本地 `npm run build:app` 仍可零依赖编译通过，并自动使用内置的 **Appcast / GitHub Releases 更新检查器**。若本地希望启用完整 Sparkle 2 原生 UI 框架，只需设置：
> ```bash
> SPARKLE_FRAMEWORK_PATH="/path/to/Sparkle.framework" npm run build:app
> ```

---

## 三、GitHub Actions 自动构建与发布 Release

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中按需添加以下 Secrets（全部为可选项，不填也能自动发布未公证的社区构建版 `.dmg`）：

| Secret 名称 | 是否必填 | 说明 |
|---|---|---|
| `MACOS_CERTIFICATE_P12_BASE64` | 签名必填 | `Developer ID Application` `.p12` 证书的 Base64 |
| `MACOS_CERTIFICATE_PASSWORD` | 签名必填 | 导出 `.p12` 时设置的密码 |
| `MACOS_SIGN_IDENTITY` | 签名必填 | 完整证书名，如 `Developer ID Application: ...` |
| `ASC_KEY_P8_BASE64` | 公证推荐 | App Store Connect `.p8` 私钥 Base64 |
| `ASC_KEY_ID` | 公证推荐 | App Store Connect Key ID |
| `ASC_ISSUER_ID` | 公证推荐 | App Store Connect Issuer ID |
| `APPLE_ID` / `APPLE_TEAM_ID` / `APPLE_APP_PASSWORD` | 公证备选 | 若未配置 ASC API Key，可改用 Apple ID 方式公证 |
| `SPARKLE_PUBLIC_ED_KEY` | 自动更新推荐 | Sparkle EdDSA 公钥（写入 `Info.plist`） |
| `SPARKLE_PRIVATE_ED_KEY` | 自动更新推荐 | Sparkle EdDSA 私钥（用于 CI 签署 `.dmg`） |

### 发布新版本（必写用户向更新说明）

- **谁来写**：提交版本号变更的发版人 / PR 作者。
- **写在哪里**：仓库根目录 `RELEASE_NOTES.md` 文件顶部。
- **格式要求**：使用 `## [vX.Y.Z] - YYYY-MM-DD` 标题，并按 `### 新增功能`、`### 体验优化`、`### 问题修复` 分组列点，面向普通用户描述本次功能与体验变化；**禁止**直接粘贴 `feat(...)` / `fix(...)` 等技术 commit 信息或 `TODO` 占位符。
- **自动校验拦截**：
  - 本地可运行 `npm run release:check-notes` 预先检查；
  - CI（`.github/workflows/ci.yml`）、热更新发布（`.github/workflows/hot-update.yml`，`REQUIRE_RELEASE_NOTES=1`）和正式发版流水线（`.github/workflows/release.yml`）都会自动执行 `scripts/check-release-notes.mjs`，缺少或不符合规范的更新说明会直接失败并拦截发版；
  - 校验通过后，结构化更新说明会自动注入 `hot-manifest.json`、`appcast.xml` 和 GitHub Release 正文，并在 App 内更新弹窗中分组展示。

只需更新 `RELEASE_NOTES.md` 与 `package.json` 中的 `version` 并推送标签即可自动触发构建、生成 `appcast.xml`、`SHA256SUMS.txt` 并发布 GitHub Release：

```bash
npm run release:check-notes
git tag v1.5.19
git push origin v1.5.19
```

也可以手动在本地生成 `appcast.xml`：

```bash
npm run release:appcast -- --version 1.5.0 --dmg dist/Gemini-Cooperation-1.5.0-arm64.dmg --output dist/appcast.xml --checksums dist/SHA256SUMS.txt
```
