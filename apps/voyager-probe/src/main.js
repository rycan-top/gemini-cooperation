import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const $ = (id) => document.getElementById(id);
const log = (msg) => {
  const line = document.createElement("div");
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(line);
};

const DEMO_PROMPTS = [
  { title: "代码审查", text: "请对下面的代码做一次严格审查，列出 Bug、边界问题和可改进点：\n\n" },
  { title: "翻译润色", text: "请把下面这段话翻译成自然流畅的英文，并给出两个备选版本：\n\n" },
  { title: "总结会话", text: "请把我们这次对话总结成 Markdown：目标、结论、待办事项。" },
];

const app = new App({ name: "Voyager Probe", version: "0.1.0" }, {});

let lastResult = null;

const applyCtx = (ctx) => {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

const renderHost = () => {
  const host = app.getHostVersion();
  const caps = app.getHostCapabilities() || {};
  const ctx = app.getHostContext() || {};
  $("host").textContent = host ? `${host.name || "?"} ${host.version || ""}` : "未知";
  $("caps").textContent = Object.keys(caps).join(", ") || "(无)";
  $("ctx").textContent = [
    `platform=${ctx.platform ?? "-"}`,
    `theme=${ctx.theme ?? "-"}`,
    `displayMode=${ctx.displayMode ?? "-"}`,
    `locale=${ctx.locale ?? "-"}`,
  ].join(" · ");
  $("btn-send").disabled = !caps.message;
  $("btn-server").disabled = !caps.serverTools;
  $("status").textContent = "✅ 已连接宿主，MCP Apps 交互面板渲染成功";
  $("status").className = "ok";
  return { host, caps: Object.keys(caps), ctx: { platform: ctx.platform, theme: ctx.theme, displayMode: ctx.displayMode, locale: ctx.locale } };
};

const report = async (summary) => {
  const caps = app.getHostCapabilities() || {};
  if (!caps.serverTools) {
    log("宿主未开放 serverTools，跳过自动回传诊断");
    return;
  }
  try {
    await app.callServerTool({
      name: "voyager_probe_report",
      arguments: { report_json: JSON.stringify({ ...summary, user_agent: navigator.userAgent, at: new Date().toISOString() }) },
    });
    log("诊断结果已回传到本机 mac-mcp-server");
  } catch (err) {
    log(`回传诊断失败：${err?.message || err}`);
  }
};

app.ontoolinput = (params) => log(`收到工具入参：${JSON.stringify(params?.arguments || {})}`);
app.ontoolresult = (result) => {
  lastResult = result?.structuredContent || null;
  log(`收到工具结果：${JSON.stringify(lastResult || {}).slice(0, 160)}`);
};
app.onhostcontextchanged = (ctx) => applyCtx(ctx);

const renderPrompts = () => {
  const box = $("prompts");
  box.innerHTML = "";
  for (const p of DEMO_PROMPTS) {
    const row = document.createElement("div");
    row.className = "prompt";
    const name = document.createElement("span");
    name.textContent = p.title;
    const copy = document.createElement("button");
    copy.textContent = "复制";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(p.text);
        log(`已复制「${p.title}」到剪贴板`);
      } catch (err) {
        log(`剪贴板不可用（沙箱限制）：${err?.message || err}`);
      }
    };
    const send = document.createElement("button");
    send.textContent = "发送到对话";
    send.onclick = async () => {
      try {
        await app.sendMessage({ role: "user", content: [{ type: "text", text: p.text }] });
        log(`已把「${p.title}」发送到对话`);
      } catch (err) {
        log(`发送失败：${err?.message || err}`);
      }
    };
    row.append(name, copy, send);
    box.append(row);
  }
};

$("btn-send").onclick = async () => {
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: "Voyager Probe：这是一条由交互面板发送的测试消息。" }] });
    log("测试消息已发送到对话");
  } catch (err) {
    log(`发送失败：${err?.message || err}`);
  }
};

$("btn-server").onclick = async () => {
  try {
    const res = await app.callServerTool({ name: "voyager_probe_report", arguments: { report_json: JSON.stringify({ manual_ping: true, at: new Date().toISOString() }) } });
    log(`服务器工具返回：${res?.content?.[0]?.text || "(空)"}`);
  } catch (err) {
    log(`调用服务器工具失败：${err?.message || err}`);
  }
};

renderPrompts();

const timeout = setTimeout(() => {
  $("status").textContent = "⚠️ 页面已渲染，但未与宿主完成握手（宿主可能不支持 MCP Apps 交互协议）";
  $("status").className = "warn";
}, 6000);

app
  .connect()
  .then(() => {
    clearTimeout(timeout);
    applyCtx(app.getHostContext());
    const summary = renderHost();
    log("ui/initialize 握手完成");
    report({ connected: true, ...summary });
  })
  .catch((err) => {
    clearTimeout(timeout);
    $("status").textContent = `❌ 握手失败：${err?.message || err}`;
    $("status").className = "err";
  });
