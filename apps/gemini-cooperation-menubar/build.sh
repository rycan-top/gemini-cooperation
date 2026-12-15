#!/usr/bin/env bash
set -euo pipefail

APP_SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_APP="${APP_SRC_DIR}/Gemini Cooperation.app"
CONTENTS_DIR="${OUT_APP}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

# Generate macOS AppIcon.icns cleanly from monochrome ink-wash source artwork
ICON_TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${ICON_TMP_DIR}"' EXIT
swift "${APP_SRC_DIR}/make-icon.swift" "${APP_SRC_DIR}/AppIcon-source.jpg" "${ICON_TMP_DIR}"
/usr/bin/iconutil -c icns "${ICON_TMP_DIR}/AppIcon.iconset" -o "${RESOURCES_DIR}/AppIcon.icns"
cp "${ICON_TMP_DIR}/AppIcon.iconset/icon_512x512.png" "${APP_SRC_DIR}/AppIcon-preview.png"

cat > "${CONTENTS_DIR}/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Gemini Cooperation</string>
  <key>CFBundleDisplayName</key>
  <string>Gemini Cooperation</string>
  <key>CFBundleIdentifier</key>
  <string>local.macmcp.gemini-cooperation-menubar</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleVersion</key>
  <string>1.4.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.4.0</string>
  <key>CFBundleExecutable</key>
  <string>GeminiCooperation</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

swiftc -O \
  -framework Cocoa \
  -framework WebKit \
  -framework Carbon \
  -framework UserNotifications \
  "${APP_SRC_DIR}/main.swift" \
  -o "${MACOS_DIR}/GeminiCooperation"

chmod +x "${MACOS_DIR}/GeminiCooperation"
SIGN_IDENTITY="${COOPERATION_SIGN_IDENTITY:-Gemini Cooperation Local Signer}"
if [[ -n "${SIGN_IDENTITY}" ]] && security find-identity -p codesigning 2>/dev/null | grep -Fq "${SIGN_IDENTITY}"; then
  codesign --force --sign "${SIGN_IDENTITY}" \
    --requirements "=designated => identifier \"local.macmcp.gemini-cooperation-menubar\" and certificate leaf[subject.CN] = \"${SIGN_IDENTITY}\"" \
    "${OUT_APP}"
  echo "Signed with persistent identity: ${SIGN_IDENTITY}"
else
  codesign --force --sign - "${OUT_APP}" >/dev/null 2>&1 || true
  echo "Signed ad-hoc (tip: create a self-signed Code Signing cert in Keychain and set COOPERATION_SIGN_IDENTITY to keep Accessibility permissions across rebuilds)"
fi
echo "Built: ${OUT_APP}"
