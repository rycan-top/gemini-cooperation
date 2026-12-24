// Cooperation Panel HTML renderer (P1-2 split).
// Markup/style/client-script live in sibling modules; this file only
// assembles them. Output must stay byte-identical to the pre-split version.
import { COOPERATION_STYLE } from "./web_html_style.js";
import { renderCooperationBody } from "./web_html_body.js";
import { CLIENT_SCRIPT_PART as CLIENT_CORE } from "./web_client_core.js";
import { CLIENT_SCRIPT_PART as CLIENT_SEND } from "./web_client_send.js";
import { CLIENT_SCRIPT_PART as CLIENT_SETTINGS } from "./web_client_settings.js";
import { CLIENT_SCRIPT_PART as CLIENT_PROVIDERS } from "./web_client_providers.js";

export function renderCooperationHtml(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-style="song" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Gemini Cooperation · 本地协作面板</title>
<script>
(() => {
  try {
    const p = new URLSearchParams(location.search);
    const s = p.get("style") || localStorage.getItem("gemini_cooperation_style_v1") || "song";
    const t = p.get("theme") || localStorage.getItem("gemini_cooperation_theme_ink_v2") || "light";
    const l = p.get("lang") || localStorage.getItem("gemini_cooperation_lang_v1") || "zh";
    const normLang = String(l).toLowerCase().startsWith("en") ? "en" : "zh";
    document.documentElement.setAttribute("data-style", s === "ink" ? "ink" : "song");
    document.documentElement.setAttribute("data-theme", t === "dark" ? "dark" : "light");
    document.documentElement.setAttribute("data-lang", normLang);
    document.documentElement.lang = normLang === "en" ? "en" : "zh-CN";
  } catch {}
})();
</script>
<link rel="manifest" href="/cooperation/manifest.webmanifest" />
<link rel="stylesheet" href="/cooperation/vendor/katex.min.css" />
<link rel="stylesheet" href="/cooperation/hud/hud.css" />
<style>
${COOPERATION_STYLE}
</style>
</head>
${renderCooperationBody()}
<script>window.__COOPERATION_TOKEN__ = ${JSON.stringify(token)};</script>
<script src="/cooperation/vendor/marked.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script src="/cooperation/vendor/katex.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script src="/cooperation/vendor/html2canvas.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script>
${CLIENT_CORE}
${CLIENT_SEND}
${CLIENT_PROVIDERS}
${CLIENT_SETTINGS}
</script>
<script src="/cooperation/hud/hud.js"></script>
<script src="/cooperation/hud/news.js"></script>
<script src="/cooperation/hud/ops.js"></script>
<script src="/cooperation/hud/hosts.js"></script>
<script src="/cooperation/hud/i18n.js"></script>
</body>
</html>`;
}
