#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gemini Cooperation 一键安装与配置向导（macOS）
# 支持交互模式，也支持无交互参数：
#   bash scripts/setup.sh --cooperation-only --build-app --launchagent --yes
#   bash scripts/setup.sh --with-mcp --build-app --launchagent --yes
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE=""
BUILD_APP=""
INSTALL_AGENT=""
AUTO_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cooperation-only) MODE="cooperation"; shift ;;
    --with-mcp) MODE="mcp"; shift ;;
    --build-app) BUILD_APP="yes"; shift ;;
    --no-app) BUILD_APP="no"; shift ;;
    --launchagent) INSTALL_AGENT="yes"; shift ;;
    --no-launchagent) INSTALL_AGENT="no"; shift ;;
    -y|--yes) AUTO_YES=1; shift ;;
    -h|--help)
      echo "用法: bash scripts/setup.sh [--cooperation-only|--with-mcp] [--build-app|--no-app] [--launchagent|--no-launchagent] [-y]"
      exit 0
      ;;
    *) shift ;;
  esac
done

echo ""
echo "=================================================="
echo "  Gemini 协作（Gemini Cooperation）一键安装向导"
echo "=================================================="
echo ""

# 1. 自动查找 Node.js >= 22.5（内置 node:sqlite）
find_node22() {
  local candidates=()
  if [[ -n "${MAC_MCP_NODE_BIN:-}" && -x "${MAC_MCP_NODE_BIN}" ]]; then
    candidates+=("${MAC_MCP_NODE_BIN}")
  fi
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    while IFS= read -r p; do
      candidates+=("$p")
    done < <(ls -1d "${HOME}/.nvm/versions/node"/v2[2-9]*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  candidates+=("/opt/homebrew/opt/node@22/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node")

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

NODE_BIN="$(find_node22 || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "❌ 未检测到 Node.js >= 22.5（本项目使用 Node 内置 node:sqlite，零 C++ 编译依赖）。"
  echo "请先安装 Node 22 后重试："
  echo "  • Homebrew: brew install node@22"
  echo "  • nvm:      nvm install 22 && nvm use 22"
  exit 1
fi
NODE_VER="$("${NODE_BIN}" -v)"
NPM_BIN="$(dirname "${NODE_BIN}")/npm"
[[ -x "${NPM_BIN}" ]] || NPM_BIN="$(command -v npm)"
echo "✓ 已检测到 Node.js ${NODE_VER}: ${NODE_BIN}"

# 2. 安装依赖
echo "→ 正在安装依赖..."
(cd "${ROOT_DIR}" && PATH="$(dirname "${NODE_BIN}"):${PATH}" "${NPM_BIN}" install --no-fund --no-audit)
echo "✓ 依赖安装完成"

# 3. 初始化本地数据目录与 .env
mkdir -p "${HOME}/.gemini-cooperation"
chmod 700 "${HOME}/.gemini-cooperation" 2>/dev/null || true
if [[ ! -f "${ROOT_DIR}/.env" && -f "${ROOT_DIR}/.env.example" ]]; then
  cp "${ROOT_DIR}/.env.example" "${ROOT_DIR}/.env"
  echo "✓ 已生成默认配置文件 ${ROOT_DIR}/.env（按需填写即可，不改也能直接用）"
fi

# 4. 选择运行模式
if [[ -z "${MODE}" ]]; then
  if [[ "${AUTO_YES}" -eq 1 ]]; then
    MODE="cooperation"
  else
    echo ""
    echo "请选择运行模式："
    echo "  1) 纯协作模式（推荐新手）：仅本机 127.0.0.1:3848，零公网暴露，开箱用额度/热点/提示词/会话/队列"
    echo "  2) 完整协作 + MCP 模式：双端口隔离（:3847 MCP/OAuth + :3848 本地协作），支持 Gemini.app 操控本机与变更 Diff"
    read -r -p "请输入选项 [1/2，默认 1]: " choice
    if [[ "${choice}" == "2" ]]; then
      MODE="mcp"
    else
      MODE="cooperation"
    fi
  fi
fi

# 5. 可选编译 macOS 菜单栏原生 App
if [[ -z "${BUILD_APP}" ]]; then
  if [[ "${AUTO_YES}" -eq 1 ]]; then
    BUILD_APP="$(command -v swiftc >/dev/null 2>&1 && echo yes || echo no)"
  else
    echo ""
    read -r -p "是否编译并安装 macOS 菜单栏浮窗 App（Gemini Cooperation.app）到 /Applications？[Y/n]: " ans
    [[ "${ans}" =~ ^[Nn]$ ]] && BUILD_APP="no" || BUILD_APP="yes"
  fi
fi

if [[ "${BUILD_APP}" == "yes" ]]; then
  if command -v swiftc >/dev/null 2>&1; then
    echo "→ 正在编译 Gemini Cooperation.app（约 10 秒）..."
    bash "${ROOT_DIR}/apps/gemini-cooperation-menubar/build.sh"
    rm -rf "/Applications/Gemini Cooperation.app"
    cp -R "${ROOT_DIR}/apps/gemini-cooperation-menubar/.build.noindex/Gemini Cooperation.app" "/Applications/Gemini Cooperation.app"
    echo "✓ 已安装 /Applications/Gemini Cooperation.app"
  else
    echo "⚠️  未检测到 swiftc（Xcode Command Line Tools），跳过原生浮窗编译。"
    echo "   你依然可以直接在浏览器打开 http://127.0.0.1:3848/cooperation 使用完整功能；"
    echo "   如需原生菜单栏浮窗，可执行 xcode-select --install 后再运行 npm run build:app。"
  fi
fi

# 6. 可选配置开机自启 LaunchAgent（完全动态生成，不硬编码个人路径）
if [[ -z "${INSTALL_AGENT}" ]]; then
  if [[ "${AUTO_YES}" -eq 1 ]]; then
    INSTALL_AGENT="no"
  else
    echo ""
    read -r -p "是否注册 macOS 开机自启后台服务（LaunchAgent）？[Y/n]: " ans
    [[ "${ans}" =~ ^[Nn]$ ]] && INSTALL_AGENT="no" || INSTALL_AGENT="yes"
  fi
fi

if [[ "${INSTALL_AGENT}" == "yes" ]]; then
  LABEL="local.gemini-cooperation.server"
  PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
  LOG_DIR="${HOME}/.gemini-cooperation/logs"
  mkdir -p "${HOME}/Library/LaunchAgents" "${LOG_DIR}"

  if [[ "${MODE}" == "mcp" ]]; then
    ARGS_XML="    <string>${ROOT_DIR}/src/index.js</string>
    <string>--oauth</string>
    <string>--port</string>
    <string>3847</string>
    <string>--local-port</string>
    <string>3848</string>"
  else
    ARGS_XML="    <string>${ROOT_DIR}/src/index.js</string>
    <string>--cooperation-only</string>
    <string>--port</string>
    <string>3848</string>"
  fi

  cat > "${PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
${ARGS_XML}
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/server.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/server.err.log</string>
</dict>
</plist>
PLIST

  UID_NUM="$(id -u)"
  launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${UID_NUM}" "${PLIST}"
  launchctl kickstart -k "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
  echo "✓ 已注册并启动后台服务: ${LABEL}"
fi

echo ""
echo "=================================================="
echo "  安装完成！"
echo "=================================================="
if [[ "${INSTALL_AGENT}" != "yes" ]]; then
  if [[ "${MODE}" == "mcp" ]]; then
    echo "手动启动服务：${NODE_BIN} ${ROOT_DIR}/src/index.js --oauth --port 3847 --local-port 3848"
  else
    echo "手动启动服务：${NODE_BIN} ${ROOT_DIR}/src/index.js --cooperation-only --port 3848"
  fi
fi
echo "打开协作面板：http://127.0.0.1:3848/cooperation"
if [[ -d "/Applications/Gemini Cooperation.app" ]]; then
  echo "启动原生浮窗：open -a 'Gemini Cooperation'（全局快捷键 ⌘⇧G）"
fi
echo ""
