/**
 * B9: Side-by-Side Networking Options (5 parallel options + AI install prompts + switch confirmation + auto-failover setting).
 * Pure, plain-language helpers with zero raw jargon leaks and zero secret exposure.
 */
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

export const NETWORKING_OPTION_IDS = Object.freeze([
  "tailscale_serve",
  "ngrok",
  "cloudflare_named",
  "tailscale_funnel",
  "cloudflare_quick",
]);

function getNetworkingPrefsPath() {
  const runDir = process.env.MAC_MCP_RUN_DIR?.trim() || path.join(homeDir(), ".gemini", "mac-mcp-run");
  return path.join(runDir, "networking-prefs.json");
}

export function loadNetworkingPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(getNetworkingPrefsPath(), "utf8"));
    return {
      auto_failover: raw?.auto_failover === true,
      secondary_option: NETWORKING_OPTION_IDS.includes(raw?.secondary_option) ? raw.secondary_option : "",
      tailscale_mode: raw?.tailscale_mode === "funnel" ? "funnel" : "serve",
      cloudflare_named_url: String(raw?.cloudflare_named_url || "").trim(),
      updated_at: raw?.updated_at || null,
    };
  } catch {
    return {
      auto_failover: false,
      secondary_option: "",
      tailscale_mode: "serve",
      cloudflare_named_url: "",
      updated_at: null,
    };
  }
}

export function saveNetworkingPrefs(patch = {}) {
  const cur = loadNetworkingPrefs();
  const next = {
    auto_failover: patch.auto_failover !== undefined ? Boolean(patch.auto_failover) : cur.auto_failover,
    secondary_option: patch.secondary_option !== undefined
      ? (NETWORKING_OPTION_IDS.includes(patch.secondary_option) ? patch.secondary_option : "")
      : cur.secondary_option,
    tailscale_mode: patch.tailscale_mode === "funnel" ? "funnel" : (patch.tailscale_mode === "serve" ? "serve" : cur.tailscale_mode),
    cloudflare_named_url: patch.cloudflare_named_url !== undefined
      ? String(patch.cloudflare_named_url || "").trim()
      : cur.cloudflare_named_url,
    updated_at: new Date().toISOString(),
  };
  const target = getNetworkingPrefsPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
  return next;
}

/**
 * Inspect Tailscale edition, machine-name privacy, and key-expiry reminder (<=30 days).
 */
export function inspectTailscaleSafety({
  edition = "unknown", // "standalone" | "appstore" | "oss" | "unknown"
  machineName = "",
  keyExpiryIso = "",
  relayed = false,
  nowMs = Date.now(),
} = {}) {
  const warnings = [];
  const funnelSupported = edition === "oss" || edition === "unknown";
  if (edition === "standalone" || edition === "appstore") {
    warnings.push("当前为 macOS 图形版 Tailscale，不支持公网直连（Funnel）；建议改用「Tailscale 私有组网」或 Cloudflare / ngrok，或改装开源命令行版。");
  }
  const cleanName = String(machineName || "").trim();
  if (cleanName && /(company|corp|work|admin|@|\d{6,}|macbook-pro-of)/i.test(cleanName)) {
    warnings.push("机器名会进入公开 HTTPS 证书日志，建议改为简单中性名称（如 home-mac）。");
  }
  let keyDaysLeft = null;
  let keyExpiringSoon = false;
  if (keyExpiryIso) {
    const expMs = Date.parse(keyExpiryIso);
    if (Number.isFinite(expMs)) {
      keyDaysLeft = Math.ceil((expMs - nowMs) / 86400_000);
      if (keyDaysLeft <= 30) {
        keyExpiringSoon = true;
        warnings.push(`节点密钥还有 ${Math.max(0, keyDaysLeft)} 天过期，建议在 Tailscale 后台关闭密钥过期（Disable Key Expiry）防止无声断开。`);
      }
    }
  }
  return {
    edition,
    funnel_supported: funnelSupported,
    relayed: Boolean(relayed),
    relay_note: relayed ? "当前经中继转发，稍慢但不影响派活。" : "",
    key_days_left: keyDaysLeft,
    key_expiring_soon: keyExpiringSoon,
    warnings,
  };
}

/**
 * Build self-contained, plain-language "让 AI 帮我装" prompt for each of the 5 networking options.
 * Never embeds tokens, passwords, or secrets.
 */
export function buildNetworkingInstallPrompt(optionId, { port = 3847, currentUrl = "" } = {}) {
  const safePort = Number(port) || 3847;
  const safeUrl = String(currentUrl || "").trim();
  const safetyBlock = [
    "【安全边界（必须遵守）】",
    "1. 不要索要或记录我的账号密码、API Key、authtoken 等凭据，也不要把凭据上传或写入日志。",
    "2. 公司电脑全程不安装任何软件，所有操作只在我本机 Mac 完成。",
    "3. 每条终端命令执行前先用大白话说明作用，等我确认再跑。",
    "4. 如果同一步连续失败 2 次，立刻停下并把报错原文和当前状态汇报给我，不要擅自换成其他公网方案。",
  ].join("\n");

  const reportBlock = [
    "【完成后汇报格式】",
    "- 当前使用的连接方式与完整地址（含 /mcp）",
    "- 本机 /health 与远程地址验证结果",
    "- 下一步需要在智能体侧粘贴的地址与重新授权说明",
  ].join("\n");

  switch (optionId) {
    case "tailscale_serve":
      return [
        "请帮我配置 Gemini Cooperation 的「Tailscale 私有组网（推荐）」远程连接。",
        `目标：把本机 127.0.0.1:${safePort} 通过私有加密网络暴露为固定 https://<机器名>.<网络名>.ts.net/mcp，仅限我的设备和已批准的 AI 访问。`,
        safeUrl ? `当前已知地址：${safeUrl}` : "",
        "",
        safetyBlock,
        "",
        "【步骤】",
        "1. 检查本机是否已安装 Tailscale 独立版（Standalone）并完成登录；未装则引导我安装并登录。",
        "2. 引导我在 Tailscale 管理后台打开域内解析与 HTTPS 证书开关，并关闭节点密钥过期（Disable Key Expiry）防止无声断开。",
        `3. 执行 tailscale serve --bg ${safePort}，读取生成的 https://<机器名>.<网络名>.ts.net 地址。`,
        `4. 逐步验证本机 http://127.0.0.1:${safePort}/health 与私网 /health 均返回 200。`,
        "5. 给我一步步提示，让我把带 /mcp 的完整 HTTPS 地址粘贴到 Muse / AI 侧完成一次登录授权。",
        "",
        reportBlock,
      ].filter(Boolean).join("\n");

    case "ngrok":
      return [
        "请帮我配置 Gemini Cooperation 的「ngrok 固定地址」远程连接。",
        `目标：把本机 127.0.0.1:${safePort} 映射到我的 ngrok 固定域名（https://<domain>.ngrok-free.dev/mcp）。`,
        "注意：此地址公网可见、靠登录授权把关；免费版每月 20,000 次请求 + 1GB 出站，超了会中断到下月 1 日（Cooperation 已改本机探活，正常派活不易用完）。",
        "",
        safetyBlock,
        "",
        "【步骤】",
        "1. 检查本机是否已安装 ngrok；未装则提示用 Homebrew 安装。",
        "2. 让我自己在终端或 Cooperation 钥匙串配置 authtoken（你不要查看或打印 token）。",
        `3. 启动 ngrok 指向 127.0.0.1:${safePort} 并绑定固定域名，读取完整 HTTPS 地址。`,
        `4. 验证 http://127.0.0.1:${safePort}/health 与公网 /health 均返回 200。`,
        "",
        reportBlock,
      ].join("\n");

    case "cloudflare_named":
      return [
        "请帮我配置 Gemini Cooperation 的「Cloudflare 自有域名隧道（Named Tunnel）」远程连接。",
        `目标：把本机 127.0.0.1:${safePort} 绑定到我接入 Cloudflare 的自有域名（https://<子域名>/mcp）。`,
        "注意：公网可见、靠登录授权把关；无月请求上限，单次请求上限 100MB / 125 秒；不要在前面叠加 Cloudflare Access 登录墙以免挡住 AI 客户端。",
        "",
        safetyBlock,
        "",
        "【步骤】",
        "1. 检查本机是否已安装 cloudflared；未装则提示安装。",
        "2. 引导我执行 cloudflared tunnel login 授权一次，创建命名隧道并配置 DNS 指向我的子域名。",
        `3. 将隧道流量指向 http://127.0.0.1:${safePort}，默认启用 --protocol http2 避开 QUIC 超时。`,
        `4. 验证 http://127.0.0.1:${safePort}/health 与自有域名 /health 均返回 200。`,
        "",
        reportBlock,
      ].join("\n");

    case "tailscale_funnel":
      return [
        "请帮我配置 Gemini Cooperation 的「Tailscale 公网直连（Funnel）」远程连接。",
        `目标：把本机 127.0.0.1:${safePort} 通过 Tailscale Funnel 暴露为固定公网 https://<机器名>.<网络名>.ts.net/mcp。`,
        "注意：公网入口任何人拿到地址都能尝试连接，靠登录授权把关；仅支持 443/8443/10000 端口；macOS 图形版无法跑 Funnel，需开源命令行版（否则请改选私有组网 / Cloudflare / ngrok）。",
        "",
        safetyBlock,
        "",
        "【步骤】",
        "1. 检查本机 Tailscale 版本，若为 macOS 图形版直接提醒并让我选择是否改用私有组网或 Cloudflare/ngrok。",
        `2. 确认已开启 HTTPS 与 Funnel 权限后，执行 tailscale funnel --bg ${safePort}。`,
        `3. 验证本机 http://127.0.0.1:${safePort}/health 与公网 ts.net /health 均返回 200。`,
        "",
        reportBlock,
      ].join("\n");

    case "cloudflare_quick":
    default:
      return [
        "请帮我开启 Gemini Cooperation 的「Cloudflare 临时连接（Quick Tunnel）」用于快速试用或救急。",
        `目标：把本机 127.0.0.1:${safePort} 临时映射到 *.trycloudflare.com/mcp。`,
        "注意：地址每次重启都会变化，需要到 AI 侧重新粘贴并授权，且不支持 SSE 流式，仅适合临时试用。",
        "",
        safetyBlock,
        "",
        "【步骤】",
        "1. 检查本机是否已安装 cloudflared；未装则提示安装。",
        `2. 使用 --protocol http2 启动临时隧道指向 http://127.0.0.1:${safePort}。`,
        "3. 提取生成的 https://*.trycloudflare.com/mcp 地址并验证 /health 返回 200。",
        "",
        reportBlock,
      ].join("\n");
  }
}

/**
 * Build the 5 side-by-side networking option cards from live tunnel status + user prefs.
 */
export function buildNetworkingOptionsView(tunnelStatus = {}, prefs = loadNetworkingPrefs(), tsSafety = {}) {
  const activeProv = String(tunnelStatus?.active_provider || "off");
  const providers = tunnelStatus?.providers || {};
  const port = Number(tunnelStatus?.local_mcp?.port || process.env.MAC_MCP_PORT || 3847);
  const tsInfo = providers.tailscale || {};
  const ngrokInfo = providers.ngrok || {};
  const cfInfo = providers.cloudflare || {};
  const safety = inspectTailscaleSafety(tsSafety);

  const isTsServeActive = activeProv === "tailscale" && prefs.tailscale_mode !== "funnel";
  const isTsFunnelActive = activeProv === "tailscale" && prefs.tailscale_mode === "funnel";
  const isNgrokActive = activeProv === "ngrok";
  const isCfNamedActive = activeProv === "custom" && Boolean(prefs.cloudflare_named_url);
  const isCfQuickActive = activeProv === "cloudflare";

  const layerState = String(tunnelStatus?.tunnel_layer?.state || "off");
  const activeUrl = String(tunnelStatus?.mcp_url || "").trim();
  const errReason = String(tunnelStatus?.tunnel_layer?.probe_error || tunnelStatus?.last_error || "").trim();

  const statusFor = (isActive, isSecondary) => {
    if (isActive) {
      if (tunnelStatus?.starting) return { state: "connecting", label: "连接中…" };
      if (layerState === "connected") return { state: "connected", label: "已连接" };
      if (layerState === "disconnected") return { state: "disconnected", label: errReason ? `已断开：${errReason}` : "已断开" };
      return { state: "connected", label: "已开启" };
    }
    if (isSecondary) return { state: "connected", label: "第二通道已开启" };
    return { state: "off", label: "未开启" };
  };

  const options = [
    {
      id: "tailscale_serve",
      switch_provider: "tailscale",
      tailscale_mode: "serve",
      title: "Tailscale 私有组网",
      recommended: true,
      public_exposure: false,
      audience: "适合固定长期用、注重隐私的用户（公司电脑无需装软件）",
      cost_and_limits: "免费 · 无月请求上限 · 仅你的设备和已批准的 AI 能访问",
      ready: Boolean(tsInfo.installed),
      ready_badge: tsInfo.installed ? "已就绪，点开即可" : "未安装",
      active: isTsServeActive,
      secondary: prefs.secondary_option === "tailscale_serve",
      status: statusFor(isTsServeActive, prefs.secondary_option === "tailscale_serve"),
      address: isTsServeActive ? activeUrl : "",
      privacy_note: "只有你的设备和已批准的 AI 能访问",
      mutually_exclusive_with: ["tailscale_funnel"],
      warnings: safety.warnings.filter((w) => !w.includes("Funnel")),
      ai_prompt: buildNetworkingInstallPrompt("tailscale_serve", { port, currentUrl: isTsServeActive ? activeUrl : "" }),
    },
    {
      id: "ngrok",
      switch_provider: "ngrok",
      title: "ngrok 固定地址",
      recommended: false,
      public_exposure: true,
      audience: "适合已有 ngrok 账号、需要固定公网地址给多端 AI 调用",
      cost_and_limits: "免费版每月 20,000 次请求 + 1GB 出站（超了中断到下月 1 日，已改本机探活）",
      ready: Boolean(ngrokInfo.installed && tunnelStatus?.ngrok_domain),
      ready_badge: ngrokInfo.installed ? (tunnelStatus?.ngrok_domain ? "已就绪，点开即可" : "已安装，待填域名") : "未安装",
      active: isNgrokActive,
      secondary: prefs.secondary_option === "ngrok",
      status: statusFor(isNgrokActive, prefs.secondary_option === "ngrok"),
      address: isNgrokActive ? activeUrl : (tunnelStatus?.ngrok_domain ? `https://${tunnelStatus.ngrok_domain}/mcp` : ""),
      public_warning: "公网可见，靠登录授权把关",
      usage: tunnelStatus?.ngrok_usage || null,
      warnings: tunnelStatus?.ngrok_usage?.quota_exhausted ? ["ngrok 本月额度已用完，下月 1 日恢复，请确认后切换到另一套方式。"] : [],
      ai_prompt: buildNetworkingInstallPrompt("ngrok", { port, currentUrl: isNgrokActive ? activeUrl : "" }),
    },
    {
      id: "cloudflare_named",
      switch_provider: "custom",
      title: "Cloudflare 自有域名隧道",
      recommended: false,
      public_exposure: true,
      audience: "适合自有域名用户，追求无月请求上限的长期固定公网地址",
      cost_and_limits: "免费 · 无月请求上限 · 单请求 100MB / 125 秒超时 · 勿叠 Access 登录墙",
      ready: Boolean(cfInfo.installed && prefs.cloudflare_named_url),
      ready_badge: cfInfo.installed ? (prefs.cloudflare_named_url ? "已就绪，点开即可" : "已安装，待填自有域名") : "未安装",
      active: isCfNamedActive,
      secondary: prefs.secondary_option === "cloudflare_named",
      status: statusFor(isCfNamedActive, prefs.secondary_option === "cloudflare_named"),
      address: prefs.cloudflare_named_url || (isCfNamedActive ? activeUrl : ""),
      public_warning: "公网可见，靠登录授权把关",
      warnings: [],
      ai_prompt: buildNetworkingInstallPrompt("cloudflare_named", { port, currentUrl: prefs.cloudflare_named_url || "" }),
    },
    {
      id: "tailscale_funnel",
      switch_provider: "tailscale",
      tailscale_mode: "funnel",
      title: "Tailscale 公网直连 (Funnel)",
      recommended: false,
      public_exposure: true,
      audience: "适合已装开源版 Tailscale 且需要固定公网 ts.net 地址的用户",
      cost_and_limits: "免费 beta · 仅支持 443/8443/10000 端口 · macOS 图形版不可用",
      ready: Boolean(tsInfo.installed && safety.funnel_supported),
      ready_badge: !tsInfo.installed ? "未安装" : (safety.funnel_supported ? "已就绪，点开即可" : "需开源版 CLI"),
      active: isTsFunnelActive,
      secondary: prefs.secondary_option === "tailscale_funnel",
      status: statusFor(isTsFunnelActive, prefs.secondary_option === "tailscale_funnel"),
      address: isTsFunnelActive ? activeUrl : "",
      public_warning: "任何人拿到地址都能尝试连接，靠登录授权把关",
      mutually_exclusive_with: ["tailscale_serve"],
      warnings: safety.funnel_supported ? [] : ["macOS 图形版 Tailscale 无法跑 Funnel，建议改用「Tailscale 私有组网」、Cloudflare 自有域名或 ngrok。"],
      ai_prompt: buildNetworkingInstallPrompt("tailscale_funnel", { port, currentUrl: isTsFunnelActive ? activeUrl : "" }),
    },
    {
      id: "cloudflare_quick",
      switch_provider: "cloudflare",
      title: "Cloudflare 临时连接",
      recommended: false,
      public_exposure: true,
      audience: "适合零注册临时试用或救急（不建议常驻）",
      cost_and_limits: "免费 · 重启后地址会变需重新授权 · 不支持 SSE 流式 · 默认 HTTP/2",
      ready: Boolean(cfInfo.installed),
      ready_badge: cfInfo.installed ? "已就绪，点开即可" : "未安装",
      active: isCfQuickActive,
      secondary: prefs.secondary_option === "cloudflare_quick",
      status: statusFor(isCfQuickActive, prefs.secondary_option === "cloudflare_quick"),
      address: isCfQuickActive ? activeUrl : "",
      public_warning: "临时公网地址，重启会变，切换后需到智能体侧重新授权",
      warnings: [],
      ai_prompt: buildNetworkingInstallPrompt("cloudflare_quick", { port, currentUrl: isCfQuickActive ? activeUrl : "" }),
    },
  ];

  return {
    ok: true,
    port,
    auto_failover: prefs.auto_failover,
    secondary_option: prefs.secondary_option,
    active_provider: activeProv,
    active_url: activeUrl,
    oauth_reauth_hint: "切换连接方式后地址会改变，旧地址令牌将被拒绝，请复制新完整 HTTPS 地址（含 /mcp）到智能体侧重新授权。",
    advanced_hint: "高级设置支持 Headscale / frp / 自定义反向代理地址。",
    options,
  };
}
