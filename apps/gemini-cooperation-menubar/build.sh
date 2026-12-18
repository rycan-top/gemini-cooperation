#!/usr/bin/env bash
set -euo pipefail

APP_SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${APP_SRC_DIR}/../.." && pwd)"
OUT_APP="${APP_SRC_DIR}/Gemini Cooperation.app"
CONTENTS_DIR="${OUT_APP}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
FRAMEWORKS_DIR="${CONTENTS_DIR}/Frameworks"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"
SERVER_RES_DIR="${RESOURCES_DIR}/server"
APP_ENTITLEMENTS="${APP_SRC_DIR}/entitlements.plist"
NODE_ENTITLEMENTS="${APP_SRC_DIR}/entitlements-node.plist"

LITE_MODE=0
DO_BOTH=0
DO_INSTALL=0
DO_DMG=0
DO_NOTARIZE="${COOPERATION_NOTARIZE:-0}"
REQUIRE_DEV_ID="${COOPERATION_REQUIRE_DEV_ID:-0}"
DO_UNIVERSAL=0
VERSION_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lite) LITE_MODE=1; shift ;;
    --both) DO_BOTH=1; DO_DMG=1; shift ;;
    --install) DO_INSTALL=1; shift ;;
    --dmg) DO_DMG=1; shift ;;
    --notarize) DO_NOTARIZE=1; REQUIRE_DEV_ID=1; shift ;;
    --require-dev-id) REQUIRE_DEV_ID=1; shift ;;
    --universal) DO_UNIVERSAL=1; shift ;;
    --version) VERSION_OVERRIDE="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: bash apps/gemini-cooperation-menubar/build.sh [--lite | --both] [--install] [--dmg] [--notarize] [--universal] [--version X.Y.Z]"
      exit 0
      ;;
    *) shift ;;
  esac
done

if [[ "${DO_BOTH}" -eq 1 ]]; then
  COMMON_ARGS=(--dmg)
  [[ "${DO_UNIVERSAL}" -eq 1 ]] && COMMON_ARGS+=(--universal)
  [[ "${DO_NOTARIZE}" -eq 1 ]] && COMMON_ARGS+=(--notarize)
  [[ "${REQUIRE_DEV_ID}" -eq 1 ]] && COMMON_ARGS+=(--require-dev-id)
  [[ -n "${VERSION_OVERRIDE}" ]] && COMMON_ARGS+=(--version "${VERSION_OVERRIDE}")

  echo "============================================================"
  echo "  [1/2] 构建轻量版 Lite DMG（复用本机 Node 22+，约 4-6 MB）"
  echo "============================================================"
  bash "${BASH_SOURCE[0]}" --lite "${COMMON_ARGS[@]}"

  echo "============================================================"
  echo "  [2/2] 构建独立版 Standalone DMG（内置 Node 22+，LZMA 压缩）"
  echo "============================================================"
  bash "${BASH_SOURCE[0]}" "${COMMON_ARGS[@]}"

  DIST_DIR="${REPO_ROOT}/dist"
  (cd "${DIST_DIR}" && shasum -a 256 Gemini-Cooperation-*.dmg > SHA256SUMS.txt)
  echo "============================================================"
  echo "✓ 双包构建完成："
  ls -lh "${DIST_DIR}"/Gemini-Cooperation-*.dmg
  echo "✓ 校验文件已更新: ${DIST_DIR}/SHA256SUMS.txt"
  exit 0
fi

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
    APP_VERSION="$("${NODE22_BIN}" -p 'require(process.argv[1]).version || "1.5.1"' "${REPO_ROOT}/package.json" 2>/dev/null || echo "1.5.1")"
  else
    APP_VERSION="$(grep -E '"version"' "${REPO_ROOT}/package.json" 2>/dev/null | head -n 1 | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || echo "1.5.1")"
  fi
fi
APP_VERSION="${APP_VERSION#v}"
[[ -n "${APP_VERSION}" ]] || APP_VERSION="1.5.1"

REPO_SLUG="${COOPERATION_GITHUB_REPO:-rycan-top/gemini-cooperation}"
BUNDLE_ID="${COOPERATION_BUNDLE_ID:-local.macmcp.gemini-cooperation-menubar}"
SPARKLE_FEED_URL="${COOPERATION_SPARKLE_FEED_URL:-https://github.com/${REPO_SLUG}/releases/latest/download/appcast.xml}"
SPARKLE_PUBLIC_KEY="${SPARKLE_PUBLIC_ED_KEY:-}"
# Build stamp in the same YYYYMMDDHHMMSS-<commit> format as hot-update
# bundles, so the shell can tell whether an applied hot bundle is older
# than the UI bundled in this .app (same-version stale hot-server guard).
BUNDLED_BUILD="$(date -u +%Y%m%d%H%M%S)-$(git -C "${REPO_ROOT}" rev-parse --short=8 HEAD 2>/dev/null || echo local)"

SPARKLE_FW=""
if [[ -n "${SPARKLE_FRAMEWORK_PATH:-}" && -d "${SPARKLE_FRAMEWORK_PATH}" ]]; then
  SPARKLE_FW="${SPARKLE_FRAMEWORK_PATH}"
elif [[ -d "${APP_SRC_DIR}/vendor/Sparkle.framework" ]]; then
  SPARKLE_FW="${APP_SRC_DIR}/vendor/Sparkle.framework"
fi

rm -rf "${OUT_APP}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

# 1. Generate macOS AppIcon.icns cleanly from ink-wash source artwork
ICON_TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${ICON_TMP_DIR}"' EXIT
swift "${APP_SRC_DIR}/make-icon.swift" "${APP_SRC_DIR}/AppIcon-source.jpg" "${ICON_TMP_DIR}"
/usr/bin/iconutil -c icns "${ICON_TMP_DIR}/AppIcon.iconset" -o "${RESOURCES_DIR}/AppIcon.icns"
cp "${ICON_TMP_DIR}/AppIcon.iconset/icon_512x512.png" "${APP_SRC_DIR}/AppIcon-preview.png"

# 2. Write standard macOS Info.plist (including Sparkle 2 feed metadata)
SPARKLE_KEY_XML=""
if [[ -n "${SPARKLE_PUBLIC_KEY}" ]]; then
  SPARKLE_KEY_XML="  <key>SUPublicEDKey</key>
  <string>${SPARKLE_PUBLIC_KEY}</string>"
fi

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
  <string>${BUNDLE_ID}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>GCBundledBuild</key>
  <string>${BUNDLED_BUILD}</string>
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
  <key>SUFeedURL</key>
  <string>${SPARKLE_FEED_URL}</string>
  <key>SUEnableAutomaticChecks</key>
  <true/>
  <key>SUScheduledCheckInterval</key>
  <integer>86400</integer>
${SPARKLE_KEY_XML}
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

# 3. Compile native Swift host binary (links Sparkle 2 if Sparkle.framework is available)
SWIFTC_FLAGS=(
  -O
  -framework Cocoa
  -framework WebKit
  -framework Carbon
  -framework ServiceManagement
  -framework UserNotifications
)
if [[ -n "${SPARKLE_FW}" ]]; then
  echo "→ 检测到 Sparkle.framework，启用 Sparkle 2 原生自动更新支持..."
  mkdir -p "${FRAMEWORKS_DIR}"
  cp -R "${SPARKLE_FW}" "${FRAMEWORKS_DIR}/Sparkle.framework"
  SWIFTC_FLAGS+=(
    -DSPARKLE_ENABLED
    -F "${FRAMEWORKS_DIR}"
    -framework Sparkle
    -Xlinker -rpath -Xlinker @executable_path/../Frameworks
  )
else
  echo "→ 未检测到 Sparkle.framework，启用内置零依赖 Appcast / GitHub Releases 更新检查器"
fi

SWIFT_SOURCES=(
  "${APP_SRC_DIR}/main.swift"
  "${APP_SRC_DIR}/hot_update_verifier.swift"
  "${APP_SRC_DIR}/ui_shell.swift"
  "${APP_SRC_DIR}/web_delegates.swift"
)

if [[ "${DO_UNIVERSAL}" -eq 1 ]]; then
  echo "→ 正在编译 Universal Binary (arm64 + x86_64)..."
  swiftc "${SWIFTC_FLAGS[@]}" -target arm64-apple-macosx13.0 "${SWIFT_SOURCES[@]}" -o "${ICON_TMP_DIR}/bin_arm64"
  swiftc "${SWIFTC_FLAGS[@]}" -target x86_64-apple-macosx13.0 "${SWIFT_SOURCES[@]}" -o "${ICON_TMP_DIR}/bin_x86_64"
  /usr/bin/lipo -create -output "${MACOS_DIR}/GeminiCooperation" "${ICON_TMP_DIR}/bin_arm64" "${ICON_TMP_DIR}/bin_x86_64"
else
  swiftc "${SWIFTC_FLAGS[@]}" "${SWIFT_SOURCES[@]}" -o "${MACOS_DIR}/GeminiCooperation"
fi
chmod +x "${MACOS_DIR}/GeminiCooperation"

# 4. Bundle pruned server payload (always included so even --lite is double-click ready on Node 22+)
#    and optional embedded Node.js 22+ runtime (standalone mode)
if [[ ! -d "${REPO_ROOT}/node_modules" ]]; then
  if [[ -n "${NODE22_BIN}" ]]; then
    echo "→ 未检测到 node_modules，正在安装生产依赖..."
    (cd "${REPO_ROOT}" && PATH="$(dirname "${NODE22_BIN}"):${PATH}" npm install --omit=dev --no-fund --no-audit)
  fi
fi

mkdir -p "${SERVER_RES_DIR}"
cp "${REPO_ROOT}/package.json" "${SERVER_RES_DIR}/package.json"
[[ -f "${REPO_ROOT}/.env.example" ]] && cp "${REPO_ROOT}/.env.example" "${SERVER_RES_DIR}/.env.example"
rsync -a --exclude='.DS_Store' "${REPO_ROOT}/src/" "${SERVER_RES_DIR}/src/"
if [[ -d "${REPO_ROOT}/bin" ]]; then
  rsync -a --exclude='.DS_Store' "${REPO_ROOT}/bin/" "${SERVER_RES_DIR}/bin/"
  chmod +x "${SERVER_RES_DIR}/bin/"* 2>/dev/null || true
fi
if [[ -d "${REPO_ROOT}/extensions/gemini-web-bridge" ]]; then
  mkdir -p "${RESOURCES_DIR}/extensions"
  rsync -a --exclude='.DS_Store' "${REPO_ROOT}/extensions/gemini-web-bridge/" "${RESOURCES_DIR}/extensions/gemini-web-bridge/"
fi
if [[ -d "${REPO_ROOT}/node_modules" ]]; then
  rsync -a --exclude='.DS_Store' --exclude='.cache' "${REPO_ROOT}/node_modules/" "${SERVER_RES_DIR}/node_modules/"
  # Prune non-runtime bloat (.d.ts, source maps, docs, tests, unused CJS build of ESM-only SDK)
  find "${SERVER_RES_DIR}/node_modules" -type f \( \
    -name "*.d.ts" -o -name "*.d.mts" -o -name "*.d.cts" -o -name "*.map" -o -name "*.tsbuildinfo" \
    -o -name "*.md" -o -name "LICENSE*" -o -name "CHANGELOG*" \
  \) -delete 2>/dev/null || true
  rm -rf "${SERVER_RES_DIR}/node_modules/@modelcontextprotocol/sdk/dist/cjs" 2>/dev/null || true
  find "${SERVER_RES_DIR}/node_modules" -type d \( -name "test" -o -name "tests" -o -name "__tests__" -o -name "docs" -o -name "examples" \) -prune -exec rm -rf {} + 2>/dev/null || true
fi

if [[ "${LITE_MODE}" -eq 0 ]]; then
  if [[ -z "${NODE22_BIN}" ]]; then
    echo "❌ 未检测到 Node.js >= 22.5，无法打包独立自包含 App（如需仅打包轻量版，请加 --lite 参数）。" >&2
    exit 1
  fi
  NODE_VER="$("${NODE22_BIN}" -v)"
  NON_SYS_DEPS="$(otool -L "${NODE22_BIN}" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/System/Library/|/usr/lib/)' || true)"
  if [[ -n "${NON_SYS_DEPS}" ]]; then
    echo "❌ 检测到动态链接外部库的 Node.js 二进制（如 Homebrew @rpath/libnode.*.dylib），打包到其他 Mac 会因缺少动态库启动失败：" >&2
    echo "${NON_SYS_DEPS}" >&2
    echo "   请改用 nodejs.org 官方 darwin-arm64 预编译包或 nvm 安装的 Node 22，并通过 COOPERATION_NODE_BIN=/path/to/node 指定。" >&2
    exit 1
  fi
  echo "→ 正在内嵌独立 Node.js ${NODE_VER} 运行时与裁剪后的协作服务端..."
  cp -L "${NODE22_BIN}" "${MACOS_DIR}/node"
  chmod 755 "${MACOS_DIR}/node"
  "${MACOS_DIR}/node" -v >/dev/null
  echo "✓ 已内嵌裁剪服务端 + Node ${NODE_VER} 运行时（standalone）"
else
  echo "✓ 轻量模式 (--lite)：已内嵌裁剪服务端，运行时自动复用本机 Node 22+（不打包 107MB node 二进制）"
fi

# 5. Resolve code signing identity & Hardened Runtime settings
SIGN_IDENTITY="${COOPERATION_SIGN_IDENTITY:-}"
IS_DEV_ID=0

if [[ -z "${SIGN_IDENTITY}" ]]; then
  DEV_ID_FOUND="$(security find-identity -v -p codesigning 2>/dev/null | sed -nE 's/.*"(Developer ID Application: [^"]+)".*/\1/p' | head -n 1 || true)"
  if [[ -n "${DEV_ID_FOUND}" ]]; then
    SIGN_IDENTITY="${DEV_ID_FOUND}"
  else
    SIGN_IDENTITY="Gemini Cooperation Local Signer"
  fi
fi

if [[ "${SIGN_IDENTITY}" == Developer\ ID\ Application:* ]]; then
  IS_DEV_ID=1
fi

HAS_VALID_SIGN_IDENTITY=0
if [[ -n "${SIGN_IDENTITY}" ]] && security find-identity -p codesigning 2>/dev/null | grep -Fq "${SIGN_IDENTITY}"; then
  HAS_VALID_SIGN_IDENTITY=1
fi

if [[ "${REQUIRE_DEV_ID}" -eq 1 && ( "${IS_DEV_ID}" -eq 0 || "${HAS_VALID_SIGN_IDENTITY}" -eq 0 ) ]]; then
  echo "❌ 需要有效的 Apple Developer ID Application 证书才能执行公证签名。" >&2
  echo "   请先在钥匙串安装证书，并设置 COOPERATION_SIGN_IDENTITY=\"Developer ID Application: ...\"" >&2
  echo "   详见 docs/RELEASE_GUIDE.md" >&2
  exit 1
fi

sign_binary() {
  local target="$1"
  local entitlements="${2:-}"
  if [[ "${IS_DEV_ID}" -eq 1 ]]; then
    local args=(--force --options runtime --timestamp --sign "${SIGN_IDENTITY}")
    [[ -n "${entitlements}" && -f "${entitlements}" ]] && args+=(--entitlements "${entitlements}")
    codesign "${args[@]}" "${target}"
  elif [[ "${HAS_VALID_SIGN_IDENTITY}" -eq 1 ]]; then
    local args=(--force --sign "${SIGN_IDENTITY}")
    [[ -n "${entitlements}" && -f "${entitlements}" ]] && args+=(--entitlements "${entitlements}")
    codesign "${args[@]}" "${target}"
  else
    codesign --force --sign - "${target}" >/dev/null 2>&1 || true
  fi
}

# Inside-out signing for Sparkle.framework (required for Hardened Runtime & notarization)
if [[ -d "${FRAMEWORKS_DIR}/Sparkle.framework" ]]; then
  SPK="${FRAMEWORKS_DIR}/Sparkle.framework"
  echo "→ 正在由内向外签名 Sparkle.framework..."
  find "${SPK}" -type d \( -name "*.xpc" -o -name "*.app" \) | sort -r | while IFS= read -r nested; do
    sign_binary "${nested}"
  done
  if [[ -f "${SPK}/Versions/B/Autoupdate" ]]; then
    sign_binary "${SPK}/Versions/B/Autoupdate"
  elif [[ -f "${SPK}/Versions/Current/Autoupdate" ]]; then
    sign_binary "${SPK}/Versions/Current/Autoupdate"
  fi
  sign_binary "${SPK}"
fi

# Sign embedded Node.js runtime
if [[ -f "${MACOS_DIR}/node" ]]; then
  sign_binary "${MACOS_DIR}/node" "${NODE_ENTITLEMENTS}"
fi

# Sign outer .app bundle
if [[ "${IS_DEV_ID}" -eq 1 ]]; then
  codesign --force --options runtime --timestamp \
    --entitlements "${APP_ENTITLEMENTS}" \
    --sign "${SIGN_IDENTITY}" \
    "${OUT_APP}"
  echo "✓ Signed with Developer ID (Hardened Runtime + Timestamp): ${SIGN_IDENTITY}"
elif [[ "${HAS_VALID_SIGN_IDENTITY}" -eq 1 ]]; then
  codesign --force --sign "${SIGN_IDENTITY}" \
    --entitlements "${APP_ENTITLEMENTS}" \
    --requirements "=designated => identifier \"${BUNDLE_ID}\" and certificate leaf[subject.CN] = \"${SIGN_IDENTITY}\"" \
    "${OUT_APP}"
  echo "✓ Signed with local persistent identity: ${SIGN_IDENTITY}"
else
  codesign --force --sign - "${OUT_APP}" >/dev/null 2>&1 || true
  echo "✓ Signed ad-hoc (tip: use Developer ID + --notarize for public distribution; see docs/RELEASE_GUIDE.md)"
fi

codesign --verify --deep --strict "${OUT_APP}"
echo "✓ Built & verified: ${OUT_APP} (v${APP_VERSION})"

build_notary_auth_args() {
  if [[ -n "${NOTARY_PROFILE:-}" ]]; then
    NOTARY_AUTH_ARGS=(--keychain-profile "${NOTARY_PROFILE}")
  elif [[ -n "${ASC_KEY_PATH:-}" && -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" ]]; then
    NOTARY_AUTH_ARGS=(--key "${ASC_KEY_PATH}" --key-id "${ASC_KEY_ID}" --issuer "${ASC_ISSUER_ID}")
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_TEAM_ID:-}" && -n "${APPLE_APP_PASSWORD:-}" ]]; then
    NOTARY_AUTH_ARGS=(--apple-id "${APPLE_ID}" --team-id "${APPLE_TEAM_ID}" --password "${APPLE_APP_PASSWORD}")
  else
    echo "❌ 未检测到公证凭据。请设置以下任意一组环境变量：" >&2
    echo "   1) NOTARY_PROFILE=<keychain-profile>" >&2
    echo "   2) ASC_KEY_PATH + ASC_KEY_ID + ASC_ISSUER_ID" >&2
    echo "   3) APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD" >&2
    exit 1
  fi
}

if [[ "${DO_NOTARIZE}" -eq 1 ]]; then
  build_notary_auth_args
  APP_ZIP="${ICON_TMP_DIR}/GeminiCooperation-notary.zip"
  echo "→ 正在打包 .app 并提交 Apple 公证 (notarytool)..."
  /usr/bin/ditto -c -k --keepParent "${OUT_APP}" "${APP_ZIP}"
  xcrun notarytool submit "${APP_ZIP}" "${NOTARY_AUTH_ARGS[@]}" --wait
  xcrun stapler staple "${OUT_APP}"
  xcrun stapler validate "${OUT_APP}"
  spctl -a -t exec -vv "${OUT_APP}"
  echo "✓ .app 公证、装订与 Gatekeeper 校验通过"
fi

# 6. Optional: install into /Applications/Gemini Cooperation.app
if [[ "${DO_INSTALL}" -eq 1 ]]; then
  INSTALL_DST="/Applications/Gemini Cooperation.app"
  echo "→ 正在安装到 ${INSTALL_DST} ..."
  rm -rf "${INSTALL_DST}"
  cp -R "${OUT_APP}" "${INSTALL_DST}"
  touch "${INSTALL_DST}"
  echo "✓ 已安装: ${INSTALL_DST}"
fi

# 7. Optional: create distributable macOS .dmg disk image (+ optional signing, notarization & SHA256SUMS)
if [[ "${DO_DMG}" -eq 1 ]]; then
  if [[ "${DO_UNIVERSAL}" -eq 1 ]]; then
    ARCH_TAG="universal"
  else
    ARCH_TAG="$(uname -m)"
  fi
  DIST_DIR="${REPO_ROOT}/dist"
  mkdir -p "${DIST_DIR}"
  VARIANT_TAG="standalone"
  if [[ "${LITE_MODE}" -eq 1 ]]; then
    VARIANT_TAG="lite"
  fi
  DMG_PATH="${DIST_DIR}/Gemini-Cooperation-${APP_VERSION}-${ARCH_TAG}-${VARIANT_TAG}.dmg"
  DMG_STAGE="$(mktemp -d)"
  cp -R "${OUT_APP}" "${DMG_STAGE}/Gemini Cooperation.app"
  ln -s /Applications "${DMG_STAGE}/Applications"
  rm -f "${DMG_PATH}"
  echo "→ 正在生成 macOS .dmg 安装镜像（${VARIANT_TAG}，ULMO/LZMA 高压缩）..."
  /usr/bin/hdiutil create \
    -volname "Gemini Cooperation" \
    -srcfolder "${DMG_STAGE}" \
    -ov \
    -format ULMO \
    "${DMG_PATH}" >/dev/null
  rm -rf "${DMG_STAGE}"

  if [[ "${IS_DEV_ID}" -eq 1 ]]; then
    codesign --force --timestamp --sign "${SIGN_IDENTITY}" "${DMG_PATH}"
    echo "✓ Signed DMG with Developer ID: ${SIGN_IDENTITY}"
  fi

  if [[ "${DO_NOTARIZE}" -eq 1 ]]; then
    build_notary_auth_args
    echo "→ 正在提交 .dmg 至 Apple 公证服务..."
    xcrun notarytool submit "${DMG_PATH}" "${NOTARY_AUTH_ARGS[@]}" --wait
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"
    spctl -a -t open --context context:primary-signature -vv "${DMG_PATH}"
    echo "✓ .dmg 公证、装订与 Gatekeeper 校验通过"
  fi

  (cd "${DIST_DIR}" && shasum -a 256 "$(basename "${DMG_PATH}")" > SHA256SUMS.txt)
  echo "✓ 已生成安装包: ${DMG_PATH} ($(du -sh "${DMG_PATH}" | awk '{print $1}'))"
  echo "✓ 已生成校验文件: ${DIST_DIR}/SHA256SUMS.txt"
fi