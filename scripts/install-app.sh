#!/usr/bin/env bash
# Gemini Cooperation 一键安装脚本（自动清除浏览器隔离属性，免进系统设置即可直接打开）
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/rycan-top/gemini-cooperation/main/scripts/install-app.sh | bash
# 可选参数：
#   --lite        强制下载轻量版（~9.9 MB，复用本机 Node.js >= 22.5）
#   --standalone  强制下载独立版（~36 MB，内置 Node.js 22 运行时，零依赖）
set -euo pipefail

REPO="${COOPERATION_GITHUB_REPO:-rycan-top/gemini-cooperation}"
VARIANT="${COOPERATION_VARIANT:-auto}"
INSTALL_DIR="/Applications"
APP_NAME="Gemini Cooperation.app"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lite) VARIANT="lite"; shift ;;
    --standalone) VARIANT="standalone"; shift ;;
    -h|--help)
      echo "Usage: install-app.sh [--lite | --standalone]"
      exit 0
      ;;
    *) shift ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "❌ Gemini Cooperation 仅支持 macOS。" >&2
  exit 1
fi

has_node22() {
  local candidates=()
  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    while IFS= read -r p; do candidates+=("$p"); done < <(ls -1d "${HOME}/.nvm/versions/node"/v2[2-9]*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  candidates+=("/opt/homebrew/opt/node@22/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node")
  command -v node >/dev/null 2>&1 && candidates+=("$(command -v node)")
  for bin in "${candidates[@]}"; do
    [[ -x "$bin" ]] || continue
    local ver major minor
    ver="$("$bin" -p 'process.versions.node' 2>/dev/null || true)"
    [[ -n "$ver" ]] || continue
    major="${ver%%.*}"
    minor="$(echo "$ver" | cut -d. -f2)"
    if [[ "$major" -gt 22 ]] || [[ "$major" -eq 22 && "$minor" -ge 5 ]]; then
      return 0
    fi
  done
  return 1
}

if [[ "${VARIANT}" == "auto" ]]; then
  if has_node22; then
    VARIANT="lite"
    echo "→ 检测到本机已安装 Node.js >= 22.5，自动选择轻量版（lite，约 9.9 MB）"
  else
    VARIANT="standalone"
    echo "→ 未检测到 Node.js >= 22.5，自动选择独立版（standalone，内置 Node 运行时）"
  fi
fi

# Query GitHub Latest Release API for the exact matching DMG asset URL
HOST_ARCH="$(uname -m)"
[[ "${HOST_ARCH}" == "aarch64" ]] && HOST_ARCH="arm64"
echo "→ 正在获取最新版本下载链接（${REPO} · ${VARIANT} · ${HOST_ARCH}）..."
API_JSON="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest")"
DMG_URL=""
if [[ "${VARIANT}" == "standalone" ]]; then
  DMG_URL="$(echo "${API_JSON}" | grep -Eo "https://github\.com/${REPO}/releases/download/[^\"]+${HOST_ARCH}-standalone\.dmg" | head -n 1 || true)"
fi
if [[ -z "${DMG_URL}" ]]; then
  DMG_URL="$(echo "${API_JSON}" | grep -Eo "https://github\.com/${REPO}/releases/download/[^\"]+${VARIANT}\.dmg" | head -n 1 || true)"
fi
if [[ -z "${DMG_URL}" ]]; then
  # Fallback to any matching arch dmg if variant-specific asset isn't present
  DMG_URL="$(echo "${API_JSON}" | grep -Eo "https://github\.com/${REPO}/releases/download/[^\"]+\.dmg" | head -n 1 || true)"
fi
if [[ -z "${DMG_URL}" ]]; then
  echo "❌ 未在最新 Release 中找到 .dmg 安装包，请前往 https://github.com/${REPO}/releases 查看。" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
MOUNT_POINT="${TMP_DIR}/mnt"
DMG_FILE="${TMP_DIR}/Gemini-Cooperation.dmg"
mkdir -p "${MOUNT_POINT}"

cleanup() {
  /usr/bin/hdiutil detach "${MOUNT_POINT}" -quiet 2>/dev/null || true
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

echo "→ 正在下载: $(basename "${DMG_URL}")"
curl -fL --progress-bar "${DMG_URL}" -o "${DMG_FILE}"

echo "→ 正在挂载镜像并安装到 ${INSTALL_DIR}/${APP_NAME} ..."
/usr/bin/hdiutil attach "${DMG_FILE}" -mountpoint "${MOUNT_POINT}" -nobrowse -quiet

if [[ ! -d "${MOUNT_POINT}/${APP_NAME}" ]]; then
  echo "❌ 镜像中未找到 ${APP_NAME}。" >&2
  exit 1
fi

# Quit running instance cleanly if present
killall GeminiCooperation 2>/dev/null || true
sleep 0.4

rm -rf "${INSTALL_DIR}/${APP_NAME}"
cp -R "${MOUNT_POINT}/${APP_NAME}" "${INSTALL_DIR}/${APP_NAME}"

# Remove macOS quarantine attribute so the app opens directly without Gatekeeper Settings prompts
xattr -dr com.apple.quarantine "${INSTALL_DIR}/${APP_NAME}" 2>/dev/null || true
touch "${INSTALL_DIR}/${APP_NAME}"

echo "✓ 安装完成：${INSTALL_DIR}/${APP_NAME}"
echo "→ 正在启动 Gemini Cooperation..."
open "${INSTALL_DIR}/${APP_NAME}"
