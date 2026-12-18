import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { getTunnelStatus, switchTunnel } from "./tunnel.js";

function printStatus(st) {
  console.log("\n=== Mac MCP 隧道状态 ===");
  console.log(`当前活跃: ${st.active_provider}`);
  if (st.mcp_url) console.log(`MCP URL : ${st.mcp_url}`);
  if (st.ngrok_domain) console.log(`ngrok 域名: ${st.ngrok_domain}`);
  if (st.custom_public_url) console.log(`自定义域名: ${st.custom_public_url}`);
  for (const key of ["ngrok", "cloudflare", "tailscale", "custom"]) {
    const p = st.providers[key];
    if (!p) continue;
    const flag = p.running ? "🟢 运行中" : (p.installed ? "⚪ 已就绪" : "✖ 未安装");
    console.log(`  - ${p.label.padEnd(18)} ${flag}${p.mcp_url ? `  (${p.mcp_url})` : ""}`);
  }
  console.log("");
}

function readFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const [cmd, arg] = args;
  if (cmd === "status" || cmd === "--status") {
    const st = await getTunnelStatus();
    if (args.includes("--json")) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      printStatus(st);
    }
    return;
  }

  if (cmd === "switch" && arg) {
    const ngrokDomain = readFlag(args, "--domain");
    const customPublicUrl = readFlag(args, "--url");
    console.log(`正在切换隧道至: ${arg} ...`);
    const st = await switchTunnel({
      provider: arg,
      port: Number(process.env.MAC_MCP_PORT || 3847),
      ...(ngrokDomain !== undefined ? { ngrokDomain } : {}),
      ...(customPublicUrl !== undefined ? { customPublicUrl } : {}),
    });
    printStatus(st);
    return;
  }

  const st = await getTunnelStatus();
  printStatus(st);

  if (!input.isTTY) {
    console.log("用法: mac-mcp-tunnel [status | switch ngrok [--domain <域名>] | switch cloudflare | switch tailscale | switch custom --url <https://域名> | switch off]");
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log("请选择要切换的隧道:");
    console.log("  1) ngrok（可输入固定域名，留空则随机）");
    console.log("  2) Cloudflare Quick Tunnel（免账号）");
    console.log("  3) Tailscale Funnel（私有网零配置）");
    console.log("  4) 自定义公网域名（Nginx / Caddy / frp / Named Tunnel）");
    console.log("  5) 关闭所有公网隧道（仅本地模式）");
    console.log("  0) 取消");
    const ans = (await rl.question("\n输入序号 [0-5]: ")).trim();
    const map = { "1": "ngrok", "2": "cloudflare", "3": "tailscale", "4": "custom", "5": "off" };
    if (!map[ans]) {
      console.log("已取消。");
      return;
    }
    const provider = map[ans];
    let ngrokDomain;
    let customPublicUrl;
    if (provider === "ngrok") {
      const hint = st.ngrok_domain ? `（直接回车保留 ${st.ngrok_domain}，输入 - 清空为随机域名）` : "（留空则使用随机域名）";
      const entered = (await rl.question(`输入 ngrok 固定域名${hint}: `)).trim();
      if (entered === "-") ngrokDomain = "";
      else if (entered) ngrokDomain = entered;
    } else if (provider === "custom") {
      const hint = st.custom_public_url ? `（直接回车保留 ${st.custom_public_url}）` : "（例如 https://mcp.yourdomain.com）";
      const entered = (await rl.question(`输入自定义公网域名${hint}: `)).trim();
      customPublicUrl = entered || st.custom_public_url || "";
    }
    console.log(`正在切换到 ${provider} ...`);
    const next = await switchTunnel({
      provider,
      port: Number(process.env.MAC_MCP_PORT || 3847),
      ...(ngrokDomain !== undefined ? { ngrokDomain } : {}),
      ...(customPublicUrl !== undefined ? { customPublicUrl } : {}),
    });
    printStatus(next);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error("隧道操作失败:", err?.message || err);
  process.exit(1);
});
