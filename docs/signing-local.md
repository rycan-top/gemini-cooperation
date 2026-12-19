# 本地固定签名（方案 A）：辅助功能只授权一次

无 Apple Developer 账号时，用一张自签名代码签名证书固定身份，
TCC（辅助功能）授权绑定到「Bundle ID + 证书」而不是每次变的 cdhash，
Sparkle 自动更新/覆盖安装后不用重新授权。

注意：自签名 ≠ 公证。浏览器下载的 DMG 仍带 quarantine，首次打开仍要
「仍要打开」；Sparkle 自动更新下载不带 quarantine，不弹 Gatekeeper。

## 一次性设置

1. 钥匙串访问 → 证书助理 → 创建证书：
   - 名称：`Gemini Cooperation Local Signer`（与 build.sh 默认值一致）
   - 身份类型：自签名根证书；证书类型：代码签名
2. 双击该证书 → 信任 → 代码签名：始终信任。
3. 验证：`security find-identity -v -p codesigning` 能看到该证书。
4. 导出 p12：在「我的证书」右键导出为 .p12 并设密码（密码存密码管理器）。
5. 转 base64 并填 GitHub Secrets（仓库 Settings → Secrets → Actions）：
   - `MACOS_CERTIFICATE_P12_BASE64`：`base64 -i cert.p12 | pbcopy` 后粘贴
   - `MACOS_CERTIFICATE_PASSWORD`：p12 密码
   - `MACOS_SIGN_IDENTITY`：`Gemini Cooperation Local Signer`
   p12 文件和密码不要提交到仓库、不要发给任何人。
6. 覆盖 release.yml（CI 导入证书并设置信任）。

## 切换后最后一次授权

```bash
tccutil reset Accessibility local.macmcp.gemini-cooperation-menubar
xattr -dr com.apple.quarantine "/Applications/Gemini Cooperation.app"
```

装新版 → 系统设置 → 隐私与安全性 → 辅助功能勾选一次。之后更新不再掉。

## 验证签名身份

```bash
codesign -dr - "/Applications/Gemini Cooperation.app"
# 应含 certificate leaf[subject.CN] = "Gemini Cooperation Local Signer"，不应只有 cdhash
```
