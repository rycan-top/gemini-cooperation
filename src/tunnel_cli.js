import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { getTunnelStatus, switchTunnel } from "./tunnel.js";

function printStatus(st) {
  console.log("\n=== Mac MCP 隧道状态 ===");
  console.log(`当前活跃: ${st.active_provider}`);
  if (st.mcp_url) console.log(`MCP URL : ${st.mcp_url}`);
  for (const key of ["ngrok", "cloudflare", "tailscale"]) {
    const p = st.providers[key];
    const flag = p.running ? "🟢 运行中" : (p.installed ? "⚪ 已安装" : "✖ 未安装");
    console.log(`  - ${p.label.padEnd(18)} ${flag}${p.mcp_url ? `  (${p.mcp_url})` : ""}`);
  }
  console.log("");
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "status" || cmd === "--status") {
    const st = await getTunnelStatus();
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      printStatus(st);
    }
    return;
  }

  if (cmd === "switch" && arg) {
    console.log(`正在切换隧道至: ${arg} ...`);
    const st = await switchTunnel({ provider: arg, port: Number(process.env.MAC_MCP_PORT || 3847) });
    printStatus(st);
    return;
  }

  const st = await getTunnelStatus();
  printStatus(st);

  if (!input.isTTY) {
    console.log("用法: mac-mcp-tunnel [status | switch ngrok|cloudflare|tailscale|off]");
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log("请选择要切换的隧道:");
    console.log("  1) ngrok（固定域名推荐）");
    console.log("  2) Cloudflare Quick Tunnel（免账号）");
    console.log("  3) Tailscale Funnel（私有网零配置）");
    console.log("  4) 关闭所有公网隧道（仅本地模式）");
    console.log("  0) 取消");
    const ans = (await rl.question("\n输入序号 [0-4]: ")).trim();
    const map = { "1": "ngrok", "2": "cloudflare", "3": "tailscale", "4": "off" };
    if (!map[ans]) {
      console.log("已取消。");
      return;
    }
    console.log(`正在切换到 ${map[ans]} ...`);
    const next = await switchTunnel({ provider: map[ans], port: Number(process.env.MAC_MCP_PORT || 3847) });
    printStatus(next);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error("隧道操作失败:", err?.message || err);
  process.exit(1);
});
