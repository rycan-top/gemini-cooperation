#!/usr/bin/env bash
set -euo pipefail

APP_SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${APP_SRC_DIR}/../.." && pwd)"
OUT_APP="${APP_SRC_DIR}/Gemini Cooperation.app"
CONTENTS_DIR="${OUT_APP}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"
SERVER_RES_DIR="${RESOURCES_DIR}/server"

LITE_MODE=0
DO_INSTALL=0
DO_DMG=0
VERSION_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lite) LITE_MODE=1; shift ;;
    --install) DO_INSTALL=1; shift ;;
    --dmg) DO_DMG=1; shift ;;
    --version) VERSION_OVERRIDE="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: bash apps/gemini-cooperation-menubar/build.sh [--lite] [--install] [--dmg] [--version X.Y.Z]"
      exit 0
      ;;
    *) shift ;;
  esac
done

find_node22() {
  local candidates=()
  if [[ -n "${COOPERATION_NODE_BIN:-}" && -x "${COOPERATION_NODE_BIN}" ]]; then
    candidates+=("${COOPERATION_NODE_BIN}")
  fi
  if [[ -n "${MAC_MCP_NODE_BIN:-}" && -x "${MAC_MCP_NODE_BIN}" ]]; then
    candidates+=("${MAC_MCP_NODE_BIN}")
  fi
  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    while IFS= read -r p; do
      candidates+=("$p")
    done < <(ls -1d "${HOME}/.nvm/versions/node"/v2[2-9]*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  candidates+=("/opt/homebrew/opt/node@22/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node")
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi

  for bin in "${candidates[@]}"; do
    [[ -x "$bin" ]] || continue
    local ver major minor
    ver="$("$bin" -p 'process.versions.node' 2>/dev/null || true)"
    [[ -n "$ver" ]] || continue
    major="${ver%%.*}"
    minor="$(echo "$ver" | cut -d. -f2)"
    if [[ "$major" -gt 22 ]] || [[ "$major" -eq 22 && "$minor" -ge 5 ]]; then
      echo "$bin"
      return 0
    fi
  done
  return 1
}

NODE22_BIN="$(find_node22 || true)"

APP_VERSION="${VERSION_OVERRIDE}"
if [[ -z "${APP_VERSION}" ]]; then
  if [[ -n "${NODE22_BIN}" && -f "${REPO_ROOT}/package.json" ]]; then
    APP_VERSION="$("${NODE22_BIN}" -p 'require(process.argv[1]).version || "1.5.0"' "${REPO_ROOT}/package.json" 2>/dev/null || echo "1.5.0")"
  else
    APP_VERSION="$(grep -E '"version"' "${REPO_ROOT}/package.json" 2>/dev/null | head -n 1 | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || echo "1.5.0")"
  fi
fi
[[ -n "${APP_VERSION}" ]] || APP_VERSION="1.5.0"

# Clean previous app bundle so stale files never linger
rm -rf "${OUT_APP}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

# 1. Generate macOS AppIcon.icns cleanly from ink-wash source artwork
ICON_TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${ICON_TMP_DIR}"' EXIT
swift "${APP_SRC_DIR}/make-icon.swift" "${APP_SRC_DIR}/AppIcon-source.jpg" "${ICON_TMP_DIR}"
/usr/bin/iconutil -c icns "${ICON_TMP_DIR}/AppIcon.iconset" -o "${RESOURCES_DIR}/AppIcon.icns"
cp "${ICON_TMP_DIR}/AppIcon.iconset/icon_512x512.png" "${APP_SRC_DIR}/AppIcon-preview.png"

# 2. Write standard macOS Info.plist
cat > "${CONTENTS_DIR}/Info.plist" <<PLIST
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
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleExecutable</key>
  <string>GeminiCooperation</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.productivity</string>
  <key>NSHumanReadableCopyright</key>
  <string>Copyright © 2026 rycan-top. MIT License.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>用于与 Gemini.app 协同切换会话与自动发送提示词。</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>用于区域截图快速提问（⌘⇧S）。</string>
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

# 3. Compile native Swift host binary
swiftc -O \
  -framework Cocoa \
  -framework WebKit \
  -framework Carbon \
  -framework ServiceManagement \
  -framework UserNotifications \
  "${APP_SRC_DIR}/main.swift" \
  -o "${MACOS_DIR}/GeminiCooperation"

chmod +x "${MACOS_DIR}/GeminiCooperation"

# 4. Bundle standalone Node.js 22+ runtime & server payload (unless --lite)
if [[ "${LITE_MODE}" -eq 0 ]]; then
  if [[ -z "${NODE22_BIN}" ]]; then
    echo "❌ 未检测到 Node.js >= 22.5，无法打包独立自包含 App（如需仅打包轻量壳子，请加 --lite 参数）。" >&2
    exit 1
  fi
  if [[ ! -d "${REPO_ROOT}/node_modules" ]]; then
    echo "→ 未检测到 node_modules，正在安装生产依赖..."
    (cd "${REPO_ROOT}" && PATH="$(dirname "${NODE22_BIN}"):${PATH}" npm install --omit=dev --no-fund --no-audit)
  fi

  NODE_VER="$("${NODE22_BIN}" -v)"
  echo "→ 正在内嵌 Node.js ${NODE_VER} 运行时与协作服务端..."
  cp -L "${NODE22_BIN}" "${MACOS_DIR}/node"
  chmod 755 "${MACOS_DIR}/node"

  mkdir -p "${SERVER_RES_DIR}"
  cp "${REPO_ROOT}/package.json" "${SERVER_RES_DIR}/package.json"
  [[ -f "${REPO_ROOT}/.env.example" ]] && cp "${REPO_ROOT}/.env.example" "${SERVER_RES_DIR}/.env.example"
  rsync -a --exclude='.DS_Store' "${REPO_ROOT}/src/" "${SERVER_RES_DIR}/src/"
  if [[ -d "${REPO_ROOT}/bin" ]]; then
    rsync -a --exclude='.DS_Store' "${REPO_ROOT}/bin/" "${SERVER_RES_DIR}/bin/"
    chmod +x "${SERVER_RES_DIR}/bin/"* 2>/dev/null || true
  fi
  rsync -a --exclude='.DS_Store' --exclude='.cache' "${REPO_ROOT}/node_modules/" "${SERVER_RES_DIR}/node_modules/"
  echo "✓ 已内嵌完整服务端与 Node ${NODE_VER} 运行时"
else
  echo "→ 轻量模式 (--lite)：跳过内嵌 Node 运行时，将连接外部已运行的本地服务"
fi

# 5. Code sign nested binaries and outer .app bundle
SIGN_IDENTITY="${COOPERATION_SIGN_IDENTITY:-Gemini Cooperation Local Signer}"
if [[ -n "${SIGN_IDENTITY}" ]] && security find-identity -p codesigning 2>/dev/null | grep -Fq "${SIGN_IDENTITY}"; then
  if [[ -f "${MACOS_DIR}/node" ]]; then
    codesign --force --sign "${SIGN_IDENTITY}" "${MACOS_DIR}/node"
  fi
  codesign --force --sign "${SIGN_IDENTITY}" \
    --requirements "=designated => identifier \"local.macmcp.gemini-cooperation-menubar\" and certificate leaf[subject.CN] = \"${SIGN_IDENTITY}\"" \
    "${OUT_APP}"
  echo "✓ Signed with persistent identity: ${SIGN_IDENTITY}"
else
  if [[ -f "${MACOS_DIR}/node" ]]; then
    codesign --force --sign - "${MACOS_DIR}/node" >/dev/null 2>&1 || true
  fi
  codesign --force --sign - "${OUT_APP}" >/dev/null 2>&1 || true
  echo "✓ Signed ad-hoc (tip: trust a local Code Signing cert in Keychain to keep Accessibility permissions across rebuilds)"
fi

echo "✓ Built: ${OUT_APP} (v${APP_VERSION})"

# 6. Optional: install into /Applications/Gemini Cooperation.app
if [[ "${DO_INSTALL}" -eq 1 ]]; then
  INSTALL_DST="/Applications/Gemini Cooperation.app"
  echo "→ 正在安装到 ${INSTALL_DST} ..."
  rm -rf "${INSTALL_DST}"
  cp -R "${OUT_APP}" "${INSTALL_DST}"
  touch "${INSTALL_DST}"
  echo "✓ 已安装: ${INSTALL_DST}"
fi

# 7. Optional: create distributable macOS .dmg disk image
if [[ "${DO_DMG}" -eq 1 ]]; then
  ARCH_TAG="$(uname -m)"
  DIST_DIR="${REPO_ROOT}/dist"
  mkdir -p "${DIST_DIR}"
  DMG_PATH="${DIST_DIR}/Gemini-Cooperation-${APP_VERSION}-${ARCH_TAG}.dmg"
  DMG_STAGE="$(mktemp -d)"
  cp -R "${OUT_APP}" "${DMG_STAGE}/Gemini Cooperation.app"
  ln -s /Applications "${DMG_STAGE}/Applications"
  rm -f "${DMG_PATH}"
  echo "→ 正在生成 macOS .dmg 安装镜像..."
  /usr/bin/hdiutil create \
    -volname "Gemini Cooperation" \
    -srcfolder "${DMG_STAGE}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}" >/dev/null
  rm -rf "${DMG_STAGE}"
  echo "✓ 已生成安装包: ${DMG_PATH} ($(du -sh "${DMG_PATH}" | awk '{print $1}'))"
fi
