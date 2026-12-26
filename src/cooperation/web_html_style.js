// Cooperation Panel inline stylesheet (extracted from web_html.js, P1-2).
export const COOPERATION_STYLE = `  :root {
    color-scheme: dark light;
    /* ===== 极简纯色深色 ===== */
    --bg: #121316;
    --panel: #1A1B1F;
    --panel-solid: #1A1B1F;
    --panel-2: #22242A;
    --panel-hover: #2A2D35;
    --seg-track: transparent;
    --seg-active: #272930;
    --border: rgba(255, 255, 255, 0.09);
    --border-strong: rgba(255, 255, 255, 0.16);
    --inner-glow: none;
    --card-glaze: none;
    --text: #F3F4F6;
    --muted: #A1A7B3;
    --tertiary: #7B8290;
    --ink-solid: #F3F4F6;
    --ink-on: #121316;
    --seal: #EF4444;
    --seal-soft: rgba(239, 68, 68, 0.14);
    --seal-border: rgba(239, 68, 68, 0.42);
    --accent: #60A5FA;
    --accent-soft: rgba(96, 165, 250, 0.12);
    --accent-border: rgba(96, 165, 250, 0.34);
    --accent-2: #A78BFA;
    --ok: #4ADE80;
    --ok-soft: rgba(74, 222, 128, 0.12);
    --ok-border: rgba(74, 222, 128, 0.30);
    --warn: #FBBF24;
    --warn-soft: rgba(251, 191, 36, 0.12);
    --warn-border: rgba(251, 191, 36, 0.30);
    --danger: #F87171;
    --danger-soft: rgba(248, 113, 113, 0.14);
    --danger-border: rgba(248, 113, 113, 0.42);
    /* 额度专用浅色冰晶语义色（水墨暗色：浅蓝 / 浅紫 / 浅绿 / 柔橙 / 柔红） */
    --q-track: rgba(240, 237, 230, 0.11);
    --q-ok: #A6CCF0;
    --q-ok-grad: linear-gradient(90deg, #8AB8E4, #B6D7F5);
    --q-ok-glow: 0 0 8px rgba(166, 204, 240, 0.22);
    --q-purple: #CBB8F2;
    --q-purple-grad: linear-gradient(90deg, #B29AE4, #D8C9F6);
    --q-purple-glow: 0 0 8px rgba(203, 184, 242, 0.22);
    --q-green: #B4DBA0;
    --q-green-grad: linear-gradient(90deg, #98C782, #C5E4B4);
    --q-green-glow: 0 0 8px rgba(180, 219, 160, 0.22);
    --q-warn: #EEB27E;
    --q-warn-grad: linear-gradient(90deg, #DDA06A, #F3C498);
    --q-warn-glow: 0 0 8px rgba(238, 178, 126, 0.24);
    --q-danger: #E89494;
    --q-danger-grad: linear-gradient(90deg, #D47A7A, #EEA9A9);
    --q-danger-glow: 0 0 8px rgba(232, 148, 148, 0.26);
    --q-danger-track: rgba(200, 40, 43, 0.22);
    --q-danger-border: rgba(240, 82, 85, 0.48);
    --src-official: #F0EDE6;
    --src-github: #C6C4BD;
    --src-paper: #D8D5CD;
    --src-forum: #A8A69E;
    --src-media: #C8282B;
    --font-body: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", sans-serif;
    --font-title: "Songti SC", "STSong", "Noto Serif SC", serif;
    --font-brand: "Kaiti SC", "STKaiti", "Songti SC", serif;
    --r-sm: 2px;
    --r-md: 6px;
    --r-lg: 10px;
    --radius: 10px;
    --fs-xs: 11px;
    --fs-sm: 12px;
    --fs-md: 13px;
    --fs-lg: 15px;
    --fs-xl: 18px;
    --header-bg: rgba(18, 19, 22, 0.92);
    --code-bg: #16181D;
    --preview-sub: rgba(243, 244, 246, 0.86);
    --shadow: 0 2px 10px rgba(0, 0, 0, 0.36);
    --shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.56);
    --focus-ring: 0 0 0 2.5px rgba(96, 165, 250, 0.34);
    --ink-painting: url("/cooperation/hud/assets/ink-bg-dark.jpg");
    --ink-art-op: 0.44;
    --ink-veil: linear-gradient(90deg, rgba(18, 19, 22, 0.22) 0%, rgba(18, 19, 22, 0.66) 18%, rgba(18, 19, 22, 0.84) 34%, rgba(18, 19, 22, 0.84) 66%, rgba(18, 19, 22, 0.66) 82%, rgba(18, 19, 22, 0.22) 100%);
    --feibai-h: linear-gradient(90deg, transparent, rgba(240, 237, 230, 0.28) 16%, rgba(240, 237, 230, 0.75) 50%, rgba(240, 237, 230, 0.24) 84%, transparent);
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
    /* Aliases (resolve per-theme at use site). These were referenced but
       never defined, leaving popovers transparent over the background art. */
    --bg-elevated: var(--panel-solid);
    --bg-card: var(--panel-2);
    --text-dim: var(--muted);
  }
  :root[data-theme="light"] {
    /* ===== 极简纯白浅色 ===== */
    --bg: #FFFFFF;
    --panel: rgba(255, 255, 255, 0.90);
    --panel-solid: #FFFFFF;
    --panel-2: #F5F6F8;
    --panel-hover: #ECEEF2;
    --seg-track: transparent;
    --seg-active: #FFFFFF;
    --border: rgba(15, 23, 42, 0.10);
    --border-strong: rgba(15, 23, 42, 0.18);
    --inner-glow: none;
    --card-glaze: none;
    --text: #111827;
    --muted: #4B5563;
    --tertiary: #6B7280;
    --ink-solid: #111827;
    --ink-on: #FFFFFF;
    --seal: #C81E1E;
    --seal-soft: rgba(200, 30, 30, 0.08);
    --seal-border: rgba(200, 30, 30, 0.34);
    --accent: #111827;
    --accent-soft: rgba(17, 24, 39, 0.06);
    --accent-border: rgba(17, 24, 39, 0.22);
    --accent-2: #374151;
    --ok: #15803D;
    --ok-soft: rgba(21, 128, 61, 0.08);
    --ok-border: rgba(21, 128, 61, 0.28);
    --warn: #B45309;
    --warn-soft: rgba(180, 83, 9, 0.08);
    --warn-border: rgba(180, 83, 9, 0.28);
    --danger: #DC2626;
    --danger-soft: rgba(220, 38, 38, 0.08);
    --danger-border: rgba(220, 38, 38, 0.34);
    /* 额度语义色（加深饱和：蓝 / 紫 / 绿 / 橙 / 红） */
    --q-track: rgba(15, 23, 42, 0.08);
    --q-ok: #2563EB;
    --q-ok-grad: linear-gradient(90deg, #2563EB, #3B82F6);
    --q-ok-glow: none;
    --q-purple: #7C3AED;
    --q-purple-grad: linear-gradient(90deg, #6D28D9, #8B5CF6);
    --q-purple-glow: none;
    --q-green: #16A34A;
    --q-green-grad: linear-gradient(90deg, #15803D, #22C55E);
    --q-green-glow: none;
    --q-warn: #D97706;
    --q-warn-grad: linear-gradient(90deg, #D97706, #F59E0B);
    --q-warn-glow: none;
    --q-danger: #DC2626;
    --q-danger-grad: linear-gradient(90deg, #DC2626, #EF4444);
    --q-danger-glow: none;
    --q-danger-track: rgba(220, 38, 38, 0.14);
    --q-danger-border: rgba(220, 38, 38, 0.40);
    --src-official: #111827;
    --src-github: #374151;
    --src-paper: #1F2937;
    --src-forum: #4B5563;
    --src-media: #DC2626;
    --header-bg: rgba(255, 255, 255, 0.96);
    --code-bg: #F3F4F6;
    --preview-sub: rgba(17, 24, 39, 0.86);
    --shadow: 0 1px 4px rgba(15, 23, 42, 0.05);
    --shadow-lg: 0 12px 32px rgba(15, 23, 42, 0.12);
    --focus-ring: 0 0 0 2.5px rgba(37, 99, 235, 0.25);
    --ink-painting: url("/cooperation/hud/assets/ink-bg-light.jpg");
    --ink-art-op: 0.42;
    --ink-veil: linear-gradient(90deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.56) 16%, rgba(255, 255, 255, 0.80) 32%, rgba(255, 255, 255, 0.80) 68%, rgba(255, 255, 255, 0.56) 84%, rgba(255, 255, 255, 0.12) 100%);
    --feibai-h: linear-gradient(90deg, transparent, rgba(15, 23, 42, 0.14) 20%, rgba(15, 23, 42, 0.24) 50%, rgba(15, 23, 42, 0.14) 80%, transparent);
  }
  :root[data-style="song"] {
    /* ===== 极简纯色深色（去黄棕底色与纹理） ===== */
    --bg: #121316;
    --panel: #1A1B1F;
    --panel-solid: #1A1B1F;
    --panel-2: #22242A;
    --panel-hover: #2A2D35;
    --seg-active: #272930;
    --border: rgba(255, 255, 255, 0.09);
    --border-strong: rgba(255, 255, 255, 0.16);
    --card-glaze: none;
    --text: #F3F4F6;
    --muted: #A1A7B3;
    --tertiary: #7B8290;
    --ink-solid: #F3F4F6;
    --ink-on: #121316;
    --seal: #EF4444;
    --seal-soft: rgba(239, 68, 68, 0.14);
    --seal-border: rgba(239, 68, 68, 0.42);
    --accent: #60A5FA;
    --accent-soft: rgba(96, 165, 250, 0.12);
    --accent-border: rgba(96, 165, 250, 0.34);
    --accent-2: #A78BFA;
    --ok: #4ADE80;
    --ok-soft: rgba(74, 222, 128, 0.12);
    --ok-border: rgba(74, 222, 128, 0.30);
    --warn: #FBBF24;
    --warn-soft: rgba(251, 191, 36, 0.12);
    --warn-border: rgba(251, 191, 36, 0.30);
    --danger: #F87171;
    --danger-soft: rgba(248, 113, 113, 0.14);
    --danger-border: rgba(248, 113, 113, 0.42);
    /* 额度专用浅色冰晶语义色（宋韵暗色：浅蓝 / 浅紫 / 浅绿 / 柔橙 / 柔红） */
    --q-track: rgba(212, 176, 98, 0.12);
    --q-ok: #A6CCF0;
    --q-ok-grad: linear-gradient(90deg, #8AB8E4, #B6D7F5);
    --q-ok-glow: 0 0 8px rgba(166, 204, 240, 0.22);
    --q-purple: #CBB8F2;
    --q-purple-grad: linear-gradient(90deg, #B29AE4, #D8C9F6);
    --q-purple-glow: 0 0 8px rgba(203, 184, 242, 0.22);
    --q-green: #B4DBA0;
    --q-green-grad: linear-gradient(90deg, #98C782, #C5E4B4);
    --q-green-glow: 0 0 8px rgba(180, 219, 160, 0.22);
    --q-warn: #EEB27E;
    --q-warn-grad: linear-gradient(90deg, #DDA06A, #F3C498);
    --q-warn-glow: 0 0 8px rgba(238, 178, 126, 0.24);
    --q-danger: #E89494;
    --q-danger-grad: linear-gradient(90deg, #D47A7A, #EEA9A9);
    --q-danger-glow: 0 0 8px rgba(232, 148, 148, 0.26);
    --q-danger-track: rgba(217, 99, 91, 0.22);
    --q-danger-border: rgba(238, 106, 98, 0.46);
    --src-official: #7CA4B8;
    --src-github: #D4B062;
    --src-paper: #C4B49A;
    --src-forum: #C79642;
    --src-media: #D9635B;
    --r-sm: 4px;
    --r-md: 8px;
    --r-lg: 12px;
    --radius: 12px;
    --header-bg: rgba(18, 19, 22, 0.92);
    --code-bg: #16181D;
    --preview-sub: rgba(243, 244, 246, 0.86);
    --shadow: 0 3px 14px rgba(0, 0, 0, 0.30);
    --shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.50);
    --focus-ring: 0 0 0 2.5px rgba(96, 165, 250, 0.32);
    --song-painting: url("/cooperation/hud/assets/song-bg-dark.jpg");
    --song-art-op: 0.42;
    --song-veil: radial-gradient(ellipse 68% 68% at 50% 50%, rgba(18, 19, 22, 0.76), rgba(18, 19, 22, 0.28) 88%);
  }
  :root[data-style="song"][data-theme="light"] {
    /* ===== 浅色纯白（去宣纸底纹 · 高对比度语义色） ===== */
    --bg: #FFFFFF;
    --panel: rgba(255, 255, 255, 0.90);
    --panel-solid: #FFFFFF;
    --panel-2: #F5F6F8;
    --panel-hover: #ECEEF2;
    --seg-active: #FFFFFF;
    --border: rgba(15, 23, 42, 0.10);
    --border-strong: rgba(15, 23, 42, 0.18);
    --card-glaze: none;
    --text: #111827;
    --muted: #4B5563;
    --tertiary: #6B7280;
    --ink-solid: #1E3A5F;
    --ink-on: #FFFFFF;
    --seal: #C81E1E;
    --seal-soft: rgba(200, 30, 30, 0.08);
    --seal-border: rgba(200, 30, 30, 0.34);
    --accent: #1E3A5F;
    --accent-soft: rgba(30, 58, 95, 0.08);
    --accent-border: rgba(30, 58, 95, 0.30);
    --accent-2: #374151;
    --ok: #15803D;
    --ok-soft: rgba(21, 128, 61, 0.08);
    --ok-border: rgba(21, 128, 61, 0.28);
    --warn: #B45309;
    --warn-soft: rgba(180, 83, 9, 0.08);
    --warn-border: rgba(180, 83, 9, 0.28);
    --danger: #DC2626;
    --danger-soft: rgba(220, 38, 38, 0.08);
    --danger-border: rgba(220, 38, 38, 0.34);
    /* 额度语义色（加深饱和：蓝 / 紫 / 绿 / 橙 / 红） */
    --q-track: rgba(15, 23, 42, 0.08);
    --q-ok: #2563EB;
    --q-ok-grad: linear-gradient(90deg, #2563EB, #3B82F6);
    --q-ok-glow: none;
    --q-purple: #7C3AED;
    --q-purple-grad: linear-gradient(90deg, #6D28D9, #8B5CF6);
    --q-purple-glow: none;
    --q-green: #16A34A;
    --q-green-grad: linear-gradient(90deg, #15803D, #22C55E);
    --q-green-glow: none;
    --q-warn: #D97706;
    --q-warn-grad: linear-gradient(90deg, #D97706, #F59E0B);
    --q-warn-glow: none;
    --q-danger: #DC2626;
    --q-danger-grad: linear-gradient(90deg, #DC2626, #EF4444);
    --q-danger-glow: none;
    --q-danger-track: rgba(220, 38, 38, 0.14);
    --q-danger-border: rgba(220, 38, 38, 0.40);
    --src-official: #1E3A5F;
    --src-github: #374151;
    --src-paper: #1F2937;
    --src-forum: #4B5563;
    --src-media: #DC2626;
    --header-bg: rgba(255, 255, 255, 0.96);
    --code-bg: #F3F4F6;
    --preview-sub: rgba(17, 24, 39, 0.86);
    --shadow: 0 1px 4px rgba(15, 23, 42, 0.05);
    --shadow-lg: 0 12px 32px rgba(15, 23, 42, 0.12);
    --focus-ring: 0 0 0 2.5px rgba(37, 99, 235, 0.25);
    --song-painting: url("/cooperation/hud/assets/song-bg-light.jpg");
    --song-art-op: 0.45;
    --song-veil: radial-gradient(ellipse 68% 68% at 50% 50%, rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0.20) 88%);
  }
  ::selection { background: var(--accent-soft); color: var(--text); }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    position: relative;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-body);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    caret-color: var(--accent);
    font-size: var(--fs-md);
    letter-spacing: 0.01em;
    line-height: 1.6;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  /* ===== 水墨风背景（双态水墨画卷 + 中轴护眼留白雾层） ===== */
  body::before {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background-image: var(--ink-painting);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    opacity: var(--ink-art-op);
  }
  body::after {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background: var(--ink-veil);
  }
  body.no-mountain::before { opacity: 0; }
  body.no-mountain::after { display: none; }
  /* ===== 宋韵背景（新中式青绿勾金工笔 + 宋式留白：四角梅兰竹菊画卷 + 中央净宣柔雾） ===== */
  :root[data-style="song"] body::before {
    background-image: var(--song-painting);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    opacity: var(--song-art-op);
  }
  :root:not([data-theme="light"]) body::before {
    filter: saturate(0.20) brightness(0.84);
  }
  :root[data-style="song"] body::after {
    inset: 0;
    width: auto;
    height: auto;
    opacity: 1;
    background: var(--song-veil);
    -webkit-mask: none;
            mask: none;
  }
  :root[data-style="song"] body.no-mountain::before { opacity: 0; }
  :root[data-style="song"] body.no-mountain::after { display: none; }
  /* ===== 宋韵专属 UI 气质覆写（暖米白宣纸 · 复古描金 · 矿物质石青） ===== */
  :root[data-style="song"] header {
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  :root[data-style="song"] .brand {
    font-family: var(--font-title);
    font-weight: 600;
    letter-spacing: 0.12em;
  }
  :root[data-style="song"] .brand-badge {
    border-radius: 50%;
    background: var(--accent);
    color: var(--ink-on);
    font-family: var(--font-title);
    font-size: 12px;
    font-weight: 600;
    box-shadow: inset 0 0 0 1.5px rgba(212, 176, 98, 0.65);
  }
  :root[data-style="song"] .tab-btn.active {
    color: var(--accent);
  }
  :root[data-style="song"] .tab-btn.active::after {
    left: 10px;
    right: 10px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--accent-2) 18%, var(--accent) 50%, var(--accent-2) 82%, transparent);
    border-radius: 2px;
  }
  :root[data-style="song"] .card,
  :root[data-style="song"] .folder-sidebar,
  :root[data-style="song"] .preview-box,
  :root[data-style="song"] .section-box:not(.queue-composer-card) {
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    box-shadow: var(--card-glaze);
  }
  :root[data-style="song"] button.btn:not(.primary):not(.ok):not(.danger),
  :root[data-style="song"] label.btn:not(.primary):not(.ok):not(.danger) {
    background: var(--panel);
  }
  :root[data-style="song"] button.btn:not(.primary):not(.ok):not(.danger):hover,
  :root[data-style="song"] label.btn:not(.primary):not(.ok):not(.danger):hover {
    background: var(--panel-hover);
  }
  :root[data-style="song"] input[type="search"],
  :root[data-style="song"] .toolbar > input.grow[type="text"] {
    background: var(--panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 7px 11px;
  }
  :root[data-style="song"] input[type="search"]:focus,
  :root[data-style="song"] .toolbar > input.grow[type="text"]:focus {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  :root[data-style="song"] .quota-bar-fill:not(.warn):not(.danger):not(.purple):not(.green) {
    background: var(--q-ok-grad);
    box-shadow: var(--q-ok-glow);
    opacity: 1;
  }
  :root[data-style="song"] .tag {
    color: var(--accent-2);
    border-color: color-mix(in srgb, var(--accent-2) 42%, transparent);
    background: color-mix(in srgb, var(--accent-2) 8%, transparent);
  }
  /* 顶栏一键风格切换胶囊（宋韵 / 水墨） */
  .style-quick-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 9px;
    margin-bottom: 9px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel);
    color: var(--muted);
    font-family: var(--font-title);
    font-size: var(--fs-xs);
    font-weight: 600;
    letter-spacing: 0.08em;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 200ms ease, border-color 200ms ease, background-color 200ms ease;
  }
  .style-quick-btn:hover {
    color: var(--text);
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .style-quick-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--seal);
    flex-shrink: 0;
  }
  :root[data-style="song"] .style-quick-dot {
    background: var(--accent);
  }
  /* 顶栏右侧操作胶囊（如额度页「立即刷新」） */
  .header-action-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 10px;
    margin-bottom: 9px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel);
    color: var(--text);
    font-family: inherit;
    font-size: var(--fs-xs);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 180ms ease, border-color 180ms ease, background-color 180ms ease, transform 120ms ease;
  }
  .header-action-btn:hover {
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .header-action-btn:active {
    transform: scale(0.97);
  }
  .header-action-btn:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }
  .header-action-btn:disabled {
    opacity: 0.62;
    cursor: default;
  }
  .header-action-btn .refresh-ico,
  .header-action-btn .update-ico {
    flex-shrink: 0;
    transition: transform 200ms ease;
  }
  .header-update-btn {
    position: relative;
  }
  .header-update-btn.has-update {
    border-color: color-mix(in srgb, #007AFF 45%, var(--border-strong));
    background: color-mix(in srgb, #007AFF 10%, var(--panel));
    color: #0066D6;
  }
  :root[data-theme="dark"] .header-update-btn.has-update {
    border-color: color-mix(in srgb, #0A84FF 48%, var(--border-strong));
    background: color-mix(in srgb, #0A84FF 16%, var(--panel));
    color: #64B5FF;
  }
  .header-update-btn .header-upd-dot {
    width: 6px;
    height: 6px;
    margin-left: 1px;
  }
  @keyframes headerUpdatePulse {
    0%, 100% { transform: translateY(0); opacity: 1; }
    50% { transform: translateY(1.5px); opacity: 0.55; }
  }
  .header-update-btn.is-checking .update-ico {
    animation: headerUpdatePulse 0.9s ease-in-out infinite;
  }
  @keyframes headerRefreshSpin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .header-action-btn.is-spinning .refresh-ico,
  .quota-float-refresh.is-spinning .refresh-ico {
    animation: headerRefreshSpin 0.85s linear infinite;
  }
  /* 额度页下滑后右下角轻悬浮刷新胶囊（与顶栏「立即刷新」状态实时同步） */
  .quota-float-refresh {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 60;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 13px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: color-mix(in srgb, var(--panel-solid) 86%, transparent);
    backdrop-filter: saturate(180%) blur(18px);
    -webkit-backdrop-filter: saturate(180%) blur(18px);
    color: var(--text);
    font-family: inherit;
    font-size: var(--fs-xs);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.02em;
    box-shadow: var(--shadow-lg), inset 0 0.5px 0 rgba(255, 255, 255, 0.1);
    cursor: pointer;
    opacity: 0;
    transform: translateY(10px) scale(0.96);
    pointer-events: none;
    transition: opacity 200ms ease, transform 200ms ease, border-color 180ms ease, background-color 180ms ease;
  }
  .quota-float-refresh.visible {
    opacity: 1;
    transform: translateY(0) scale(1);
    pointer-events: auto;
  }
  .quota-float-refresh:hover {
    border-color: var(--accent-border);
    background: var(--panel-solid);
  }
  .quota-float-refresh:active {
    transform: translateY(0) scale(0.97);
  }
  .quota-float-refresh:focus-visible {
    outline: none;
    box-shadow: var(--shadow-lg), var(--focus-ring);
  }
  .quota-float-refresh:disabled {
    opacity: 0.72;
    cursor: default;
  }
  .quota-float-refresh .refresh-ico {
    flex-shrink: 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .header-action-btn.is-spinning .refresh-ico,
    .header-update-btn.is-checking .update-ico,
    .quota-float-refresh.is-spinning .refresh-ico { animation: none; }
    .quota-float-refresh { transition: opacity 120ms ease; transform: none; }
    .quota-float-refresh.visible { transform: none; }
  }
  .style-seg {
    display: inline-flex;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    overflow: hidden;
    background: var(--panel);
  }
  .style-seg-btn {
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 5px 12px;
    font-size: var(--fs-sm);
    font-family: inherit;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 180ms ease, color 180ms ease;
  }
  .style-seg-btn + .style-seg-btn {
    border-left: 1px solid var(--border);
  }
  .style-seg-btn.active {
    background: var(--ink-solid);
    color: var(--ink-on);
    font-weight: 600;
  }
  .app-sticky-chrome {
    position: sticky;
    top: 0;
    z-index: 200;
    backdrop-filter: saturate(140%) blur(18px);
    -webkit-backdrop-filter: saturate(140%) blur(18px);
  }
  main { position: relative; z-index: 1; }
  header, .ax-warning-banner, .home-update-banner, .pin-approval-banner { position: relative; z-index: 1; }
  header {
    background: var(--header-bg);
    border-bottom: 1px solid var(--border);
    padding: 10px 20px 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: nowrap;
    overflow: visible;
  }
  header::-webkit-scrollbar { display: none; }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding-bottom: 10px;
    font-family: var(--font-brand);
    font-weight: 500;
    font-size: 16px;
    letter-spacing: 0.08em;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .brand-badge {
    width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
    background: var(--seal);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #F8F1E4;
    font-family: var(--font-brand);
    font-size: 13.5px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0;
    flex-shrink: 0;
  }
  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--warn);
    flex-shrink: 0;
  }
  .dot.live { background: var(--ok); }
  .ink-dot {
    display: inline-block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--tertiary);
    vertical-align: middle;
    flex-shrink: 0;
  }
  .ink-dot.ok { background: var(--ok); }
  .ink-dot.warn { background: var(--warn); }
  .ink-dot.danger { background: var(--seal); }
  .ink-dot.accent { background: var(--accent); }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: nowrap;
    flex-shrink: 0;
  }
  .tabs {
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    background: transparent;
    padding: 0;
    border-radius: 0;
    border: none;
    flex-wrap: nowrap;
  }
  .tab-sep {
    color: var(--border-strong);
    padding: 0 3px 11px;
    font-size: var(--fs-xs);
    user-select: none;
    flex-shrink: 0;
  }
  .tab-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 6px 8px 11px;
    border-radius: 0;
    cursor: pointer;
    font-size: var(--fs-sm);
    font-weight: 500;
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.06em;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 200ms ease;
  }
  .tab-btn:hover { color: var(--text); }
  .tab-btn:focus-visible { outline: none; box-shadow: var(--focus-ring); border-radius: var(--r-sm); }
  .tab-btn.active {
    background: transparent;
    color: var(--text);
    font-weight: 600;
    box-shadow: none;
  }
  /* 笔触下划线：两端收锋 */
  .tab-btn.active::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    bottom: -1px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--text) 18%, var(--text) 82%, transparent);
    border-radius: var(--r-sm);
  }
  /* 次级「更多」导航：与一级 Tab 同款，当前页在次级时高亮 */
  .tab-more-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 6px 8px 11px;
    border-radius: 0;
    cursor: pointer;
    font-size: var(--fs-sm);
    font-weight: 500;
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.06em;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 200ms ease;
  }
  .tab-more-btn:hover { color: var(--text); }
  .tab-more-btn.active { color: var(--text); font-weight: 600; }
  .tab-more-btn.active::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    bottom: -1px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--text) 18%, var(--text) 82%, transparent);
    border-radius: var(--r-sm);
  }
  /* 「更多」展开：文字隐藏变分隔线「|」，点击分隔线收起；基线与 Tab 一致 */
  .tab-more-btn.expanded {
    color: var(--border-strong);
    padding: 6px 2px 11px;
    letter-spacing: 0;
  }
  .tab-more-btn.expanded:hover { color: var(--text); }
  .tab-more-btn.expanded.active::after { content: none; }
  .nav-secondary-tabs { display: inline-flex; align-items: flex-end; gap: inherit; }
  .nav-secondary-tabs[hidden] { display: none; }
  /* 设置弹窗两段：常用设置 / 高级与更新 */
  .settings-section-title {
    font-size: 15px;
    font-weight: 700;
    color: var(--text);
    margin: 18px 2px 2px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border);
  }
  .settings-section-title:first-of-type { margin-top: 4px; }
  header #btnOpenSync {
    margin-bottom: 9px;
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }
  header #btnOpenSync:hover {
    color: var(--text);
    background: var(--panel-2);
    border-color: var(--border);
  }
  main {
    flex: 1;
    padding: 20px 22px 40px;
    max-width: 1180px;
    width: 100%;
    margin: 0 auto;
  }
  @media (max-width: 660px) {
    header { padding: 8px 12px 0; gap: 6px; }
    main { padding: 14px 14px 28px; }
    .brand { font-size: 14px; gap: 6px; }
    .tab-btn, .tab-more-btn { padding: 5px 6px 9px; font-size: var(--fs-xs); }
    .tab-more-btn.expanded { padding: 5px 2px 9px; }
    .tab-sep { padding: 0 2px 9px; }
  }
  .toolbar {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
    margin-bottom: 14px;
  }
  input[type="text"], input[type="search"], input[type="url"], textarea, select {
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 7px 11px;
    font-size: var(--fs-md);
    font-family: inherit;
    outline: none;
    transition: border-color 200ms ease, box-shadow 200ms ease, background-color 200ms ease;
  }
  input[type="search"],
  .toolbar > input.grow[type="text"] {
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--border-strong);
    border-radius: 0;
    padding: 7px 4px;
  }
  input[type="search"]:focus,
  .toolbar > input.grow[type="text"]:focus {
    border-bottom-color: var(--accent);
    box-shadow: none;
  }
  input::placeholder, textarea::placeholder { color: var(--tertiary); }
  input:focus, textarea:focus, select:focus {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  .grow { flex: 1; min-width: 150px; }
  button.btn, label.btn {
    background: transparent;
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 5px 12px;
    font-size: var(--fs-sm);
    font-weight: 500;
    font-family: inherit;
    letter-spacing: 0.03em;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 200ms ease, border-color 200ms ease, color 200ms ease, opacity 200ms ease;
  }
  button.btn:hover, label.btn:hover { background: var(--panel-hover); border-color: var(--border-strong); }
  button.btn:active, label.btn:active { opacity: 0.85; }
  button.btn:focus-visible, label.btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  button.btn.primary, label.btn.primary,
  button.btn.ok {
    background: var(--ink-solid);
    border-color: transparent;
    color: var(--ink-on);
    font-weight: 600;
    box-shadow: none;
  }
  button.btn.primary:hover, label.btn.primary:hover,
  button.btn.ok:hover { background: var(--ink-solid); opacity: 0.88; }
  button.btn.danger {
    color: var(--danger);
    border-color: var(--danger-border);
    background: transparent;
  }
  button.btn.danger:hover { border-color: var(--danger); background: var(--danger-soft); }
  button.btn.xs { padding: 3px 8px; font-size: var(--fs-xs); border-radius: var(--r-md); }
  .icon-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 28px;
    height: 28px;
    padding: 0 8px;
  }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  .pill {
    padding: 3px 10px;
    border-radius: var(--r-sm);
    background: transparent;
    border: 1px solid var(--border);
    color: var(--muted);
    font-size: var(--fs-sm);
    font-weight: 500;
    letter-spacing: 0.03em;
    cursor: pointer;
    transition: background-color 200ms ease, border-color 200ms ease, color 200ms ease;
  }
  .pill:hover { color: var(--text); border-color: var(--border-strong); background: var(--panel-2); }
  .pill:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  .pill.active { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); font-weight: 600; }
  .preset-chips { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 4px; }
  .preset-chip {
    background: transparent;
    border: 1px solid var(--accent-border);
    color: var(--accent);
    border-radius: var(--r-sm);
    padding: 2px 8px;
    font-size: var(--fs-xs);
    font-weight: 500;
    cursor: pointer;
    transition: background-color 200ms ease, color 200ms ease;
  }
  .preset-chip:hover { background: var(--accent); color: var(--ink-on); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
  .conv-shell { display: grid; grid-template-columns: 225px 1fr; gap: 14px; align-items: start; }
  @media (max-width: 660px) {
    .conv-shell { grid-template-columns: 1fr; gap: 10px; }
    .folder-sidebar { max-height: 184px; overflow-y: auto; }
    .conv-shell .grid { grid-template-columns: 1fr; }
    #view-conversations .card-head { flex-wrap: wrap; }
    #view-conversations .card-footer { flex-wrap: wrap; }
  }
  .folder-sidebar {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .sidebar-hint {
    font-size: var(--fs-xs);
    color: var(--muted);
    padding: 4px 6px 6px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .tree-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--r-md);
    cursor: pointer;
    color: var(--muted);
    border: 1px solid transparent;
    user-select: none;
    transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease;
  }
  .tree-item:hover { background: var(--panel-2); color: var(--text); }
  .tree-item.active { background: var(--accent-soft); border-color: var(--accent-border); color: var(--text); font-weight: 600; }
  .tree-item.drag-over { background: var(--accent-soft); border-color: var(--accent); color: var(--text); }
  .tree-label {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-sm);
  }
  .tree-actions { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
  .count-badge {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    background: var(--panel-2);
    padding: 0 6px;
    border-radius: var(--r-sm);
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 9px;
    transition: border-color 200ms ease, background-color 200ms ease;
  }
  .card:hover { border-color: var(--border-strong); }
  .card[draggable="true"] { cursor: grab; }
  .card.dragging { opacity: 0.45; border-style: dashed; border-color: var(--accent); }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .card-title { font-family: var(--font-title); font-weight: 600; font-size: var(--fs-md); letter-spacing: 0.04em; word-break: break-word; }
  .card-meta { color: var(--muted); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .tag {
    background: transparent;
    border: 1px solid var(--accent-border);
    border-radius: var(--r-sm);
    padding: 1px 6px;
    font-size: var(--fs-xs);
    color: var(--accent);
  }
  .var-badge {
    background: var(--warn-soft);
    border: 1px solid var(--warn-border);
    color: var(--warn);
    border-radius: var(--r-sm);
    padding: 1px 6px;
    font-size: var(--fs-xs);
    font-weight: 500;
  }
  .snippet-box {
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    padding: 6px 9px;
    border-radius: var(--r-md);
    font-size: var(--fs-xs);
    color: var(--preview-sub);
  }
  .snippet-box mark {
    background: var(--warn-soft);
    color: var(--text);
    padding: 0 3px;
    border-radius: var(--r-sm);
  }
  .prompt-preview {
    color: var(--preview-sub);
    font-size: var(--fs-sm);
    line-height: 1.55;
    white-space: pre-wrap;
    max-height: 88px;
    overflow: hidden;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: 8px 10px;
    cursor: pointer;
    transition: border-color 200ms ease;
  }
  .prompt-preview:hover { border-color: var(--border-strong); }
  .card-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto; }
  .queue-item {
    background: var(--panel-solid);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 12px 14px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 8px;
    transition: border-color 200ms ease, background-color 200ms ease;
  }
  .queue-item.sent, .queue-item.done { opacity: 0.82; }
  .queue-item.sent .queue-text, .queue-item.done .queue-text { text-decoration: line-through; }
  .queue-item.in_progress {
    border-color: var(--accent-border);
    background: var(--accent-soft);
  }
  .queue-item.failed {
    border-color: var(--danger-border);
    background: var(--danger-soft);
  }
  .queue-item.is-paused {
    border-style: dashed;
    border-color: var(--warn, #b56700);
    background: color-mix(in srgb, var(--warn, #b56700) 7%, var(--panel-solid));
  }
  .queue-item.is-pause-blocked {
    opacity: 0.72;
  }
  .queue-pause-hint {
    color: var(--warn, #b56700);
    margin-top: 3px;
  }
  .queue-pause-hint.muted {
    color: var(--muted);
  }
  .queue-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .queue-result {
    font-size: var(--fs-xs);
    color: var(--preview-sub);
    background: var(--panel-2);
    border: 1px solid var(--ok-border);
    padding: 5px 9px;
    border-radius: var(--r-md);
    white-space: pre-wrap;
  }
  .queue-item.failed .queue-result { border-color: var(--danger-border); }
  .q-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--fs-xs);
    font-weight: 500;
    padding: 2px 8px;
    border-radius: var(--r-sm);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .q-badge.in_progress { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
  .q-badge.done { color: var(--ok); border-color: var(--ok-border); background: var(--ok-soft); }
  .q-badge.failed { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
  .queue-session-group {
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--panel-solid);
    box-shadow: none;
    padding: 12px 14px 8px;
    margin-bottom: 12px;
    transition: border-color 200ms ease;
  }
  .queue-session-group.active-session {
    border-color: var(--ok-border);
  }
  .queue-session-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--font-title);
    font-size: var(--fs-md);
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--text);
    margin-bottom: 8px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--border);
  }
  .queue-session-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sess-marker {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--tertiary);
    flex-shrink: 0;
  }
  .sess-marker.live { background: var(--ok); }
  .sess-marker.open { background: var(--accent); }
  .queue-subtabs-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .queue-subtabs {
    flex: 1;
    min-width: 0;
    display: flex;
    gap: 4px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--panel-2);
  }
  .queue-subtab {
    flex: 1;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 6px 12px;
    border: 0;
    border-radius: var(--r-md);
    background: transparent;
    color: var(--muted);
    font-size: var(--fs-sm);
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 160ms ease, color 160ms ease;
  }
  .queue-subtab:hover { color: var(--text); }
  .queue-subtab.active {
    background: var(--panel-solid);
    color: var(--text);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  }
  .queue-subtab-count {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    border-radius: 999px;
    padding: 0 6px;
    line-height: 1.5;
  }
  .queue-subtab-count:empty { display: none; }
  .queue-session-toggle {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    text-align: left;
  }
  .queue-session-chevron {
    flex-shrink: 0;
    font-size: var(--fs-xs);
    color: var(--muted);
    transition: transform 160ms ease;
  }
  .queue-session-chevron.collapsed { transform: rotate(-90deg); }
  .queue-session-group.collapsed { padding-bottom: 12px; }
  .queue-session-group.collapsed .queue-session-header {
    margin-bottom: 0;
    padding-bottom: 0;
    border-bottom: 0;
  }
  .queue-file-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    align-items: center;
  }
  .queue-file-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    padding: 2px 4px 2px 8px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--panel-2);
    font-size: var(--fs-xs);
    color: var(--text);
  }
  .queue-file-chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 180px;
  }
  .queue-file-chip-rm {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    line-height: 1;
  }
  .queue-file-chip-rm:hover { color: var(--danger); }
  .queue-session-id {
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    padding: 1px 6px;
  }
  .queue-text { white-space: pre-wrap; flex: 1; font-size: var(--fs-md); line-height: 1.55; color: var(--text); word-break: break-word; }
  .queue-edit-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
  }
  .queue-edit-textarea {
    width: 100%;
    min-height: 68px;
    resize: vertical;
    font-size: var(--fs-md);
    line-height: 1.5;
  }
  .queue-edit-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .queue-num {
    min-width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
    background: var(--accent-soft);
    color: var(--accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: var(--fs-xs);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .empty {
    text-align: center;
    padding: 40px 16px;
    color: var(--tertiary);
    font-family: var(--font-title);
    letter-spacing: 0.08em;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-lg);
  }
  @keyframes inkFadeIn {
    from { opacity: 0; transform: translateY(2px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes inkBreathe {
    0%, 100% { opacity: 0.3; }
    50% { opacity: 0.85; }
  }
  .ink-pulse {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text);
    vertical-align: middle;
    margin-right: 6px;
    animation: inkBreathe 1.8s ease-in-out infinite;
  }
  .view { display: none; }
  .view.active { display: block; animation: inkFadeIn 180ms ease; }
  body.preview-tab-active {
    height: 100vh;
    overflow: hidden;
  }
  body.preview-tab-active main {
    max-width: none;
    width: 100%;
    padding: 10px 14px 12px;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  #view-preview.active {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    height: 100%;
  }
  #view-preview .toolbar {
    flex-shrink: 0;
    margin-bottom: 10px;
  }
  #view-preview .research-panel {
    flex-shrink: 0;
  }
  .preview-file-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .preview-file-select {
    width: clamp(140px, 22vw, 210px);
    max-width: 210px;
    min-width: 120px;
    flex: 0 1 210px;
    padding: 5px 8px !important;
    font-size: var(--fs-xs) !important;
    text-overflow: ellipsis;
  }
  .preview-empty-hint {
    font-size: var(--fs-xs);
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 4px;
    max-width: 220px;
  }
  .preview-toolbar-spacer {
    flex: 1 1 auto;
    min-width: 6px;
  }
  .preview-split.is-drop-target #mdInput,
  .preview-split.is-drop-target .preview-box {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  .preview-layout {
    flex: 1;
    min-height: 0;
    height: 100%;
    display: flex;
    align-items: stretch;
    gap: 10px;
    width: 100%;
  }
  .preview-split {
    --split-pct: 48%;
    flex: 1;
    min-width: 0;
    min-height: 0;
    height: 100%;
    display: flex;
    align-items: stretch;
    gap: 0;
    position: relative;
  }
  .preview-pane {
    min-width: 0;
    min-height: 0;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .preview-pane-left {
    flex: 0 0 calc(var(--split-pct, 48%) - 9px);
  }
  .preview-pane-right {
    flex: 1 1 0%;
  }
  .preview-split[data-pane-mode="right-only"] .preview-pane-left {
    display: none;
  }
  .preview-split[data-pane-mode="right-only"] .preview-pane-right {
    flex: 1 1 100%;
  }
  .preview-split[data-pane-mode="left-only"] .preview-pane-right {
    display: none;
  }
  .preview-split[data-pane-mode="left-only"] .preview-pane-left {
    flex: 1 1 100%;
  }
  .preview-split.is-dragging {
    user-select: none;
    cursor: col-resize;
  }
  .preview-split.is-dragging * {
    user-select: none;
  }
  .preview-split.is-drop-target #mdInput,
  .preview-split.is-drop-target #mdOutput {
    border-color: var(--accent) !important;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 28%, transparent);
  }
  .preview-splitter {
    flex: 0 0 18px;
    width: 18px;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: col-resize;
    user-select: none;
    touch-action: none;
    z-index: 4;
  }
  .preview-splitter::before {
    content: "";
    position: absolute;
    top: 8px;
    bottom: 8px;
    left: 50%;
    width: 2px;
    transform: translateX(-50%);
    border-radius: 2px;
    background: var(--border);
    transition: background-color 150ms ease, width 150ms ease;
  }
  .preview-splitter:hover::before,
  .preview-split.is-dragging .preview-splitter::before {
    background: var(--accent);
    width: 3px;
  }
  .preview-split[data-pane-mode="right-only"] .preview-splitter,
  .preview-split[data-pane-mode="left-only"] .preview-splitter {
    cursor: default;
    flex: 0 0 22px;
    width: 22px;
  }
  .preview-split[data-pane-mode="right-only"] .preview-splitter::before,
  .preview-split[data-pane-mode="left-only"] .preview-splitter::before {
    display: none;
  }
  .preview-split[data-pane-mode="right-only"] #btnHidePreviewLeft {
    display: none;
  }
  .preview-split[data-pane-mode="left-only"] #btnHidePreviewRight {
    display: none;
  }
  .preview-split-arrow {
    position: relative;
    z-index: 2;
    width: 18px;
    height: 28px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel-solid);
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: var(--shadow);
    transition: color 150ms ease, border-color 150ms ease, background-color 150ms ease, transform 120ms ease;
  }
  .preview-split-arrow:hover {
    color: var(--text);
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .preview-split-arrow:active {
    transform: scale(0.93);
  }
  .preview-split-arrow:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }
  #mdInput {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    resize: none;
    overflow: auto;
    border-radius: var(--radius);
    padding: 16px 18px;
    line-height: 1.68;
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    font-size: 13px;
  }
  .preview-outline.is-collapsed {
    display: none;
  }
  .preview-box {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    max-height: none;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px 20px;
    overflow: auto;
    line-height: 1.72;
    font-size: 13.5px;
    word-break: break-word;
  }
  .preview-box h1, .preview-box h2, .preview-box h3, .preview-box h4 {
    margin: 1.1em 0 0.5em;
    line-height: 1.35;
    font-weight: 600;
  }
  .preview-box h1 { font-size: 1.45em; border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }
  .preview-box h2 { font-size: 1.24em; border-bottom: 1px dashed var(--border); padding-bottom: 0.25em; }
  .preview-box h3 { font-size: 1.08em; }
  .preview-box p { margin: 0.55em 0; }
  .preview-box ul, .preview-box ol { margin: 0.5em 0 0.7em; padding-left: 1.55em; }
  .preview-box li { margin: 0.25em 0; }
  .preview-box blockquote {
    margin: 0.75em 0;
    padding: 6px 12px;
    border-left: 3px solid var(--accent);
    background: var(--accent-soft);
    border-radius: 0 6px 6px 0;
    color: var(--text);
  }
  .preview-box pre {
    margin: 0.75em 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    overflow-x: auto;
    line-height: 1.5;
    font-size: 12px;
  }
  .preview-box code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--bg-card);
  }
  .preview-box pre code { padding: 0; background: transparent; }
  .preview-box table {
    width: 100%;
    border-collapse: collapse;
    margin: 0.8em 0;
    font-size: 12.5px;
  }
  .preview-box th, .preview-box td {
    border: 1px solid var(--border);
    padding: 6px 9px;
    text-align: left;
  }
  .preview-box th { background: var(--bg-card); font-weight: 600; }
  .preview-box hr { border: none; border-top: 1px solid var(--border); margin: 1em 0; }
  .preview-box img { max-width: 100%; border-radius: 8px; }
  .preview-outline {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 11px;
    flex: 0 0 196px;
    width: 196px;
    height: 100%;
    max-height: none;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .outline-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.01em;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--border);
  }
  .outline-head-title {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .outline-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    position: relative;
    padding-left: 10px;
  }
  .outline-list::before {
    content: "";
    position: absolute;
    left: 4px;
    top: 8px;
    bottom: 8px;
    width: 1.5px;
    background: var(--border-strong);
    border-radius: 2px;
  }
  .outline-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 7px;
    font-size: 11.5px;
    color: var(--preview-sub);
    cursor: pointer;
    transition: background-color 150ms var(--ease-out), color 150ms var(--ease-out);
    position: relative;
  }
  .outline-item:hover { background: var(--panel-2); color: var(--text); }
  .outline-item.lv-2 { padding-left: 12px; }
  .outline-item.lv-3 { padding-left: 18px; font-size: 11px; color: var(--muted); }
  .outline-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
    margin-left: -9px;
    box-shadow: 0 0 0 2px var(--panel);
  }
  .outline-item.starred .outline-dot { background: var(--warn); }
  .outline-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .outline-star {
    background: transparent;
    border: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 11px;
    padding: 0 2px;
    line-height: 1;
    opacity: 0.65;
  }
  .outline-item.starred .outline-star,
  .outline-star:hover { color: var(--warn); opacity: 1; }
  .outline-sources {
    margin-top: 4px;
    padding-top: 7px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .outline-source-link {
    font-size: 11px;
    color: var(--accent-2);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: block;
  }
  .outline-source-link:hover { text-decoration: underline; }
  .card.pinned {
    border-color: var(--warn-border);
  }
  body.compact-mode .grid {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  body.compact-mode .card {
    padding: 8px 12px;
    gap: 6px;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    border-radius: var(--r-md);
  }
  body.compact-mode .card-head {
    flex: 1;
    min-width: 180px;
    align-items: center;
  }
  body.compact-mode .prompt-preview,
  body.compact-mode .card-summary {
    display: none;
  }
  body.compact-mode .card-actions {
    margin-top: 0;
    gap: 4px;
  }
  body.compact-mode .card-actions .btn {
    padding: 3px 8px;
    font-size: var(--fs-xs);
  }
  .preview-box pre { background: var(--code-bg); border: 1px solid var(--border); padding: 12px; border-radius: var(--r-md); overflow-x: auto; font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace; font-size: var(--fs-sm); }
  .preview-box .mermaid { background: var(--code-bg); border: 1px solid var(--border); padding: 12px; border-radius: var(--r-lg); text-align: center; }
  dialog {
    background: var(--panel-solid);
    color: var(--text);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    border-radius: var(--r-lg);
    padding: 20px 22px;
    width: min(560px, 94vw);
    max-height: 90vh;
    overflow-y: auto;
    margin: auto;
  }
  dialog h3 {
    font-family: var(--font-title);
    font-size: var(--fs-lg);
    font-weight: 600;
    letter-spacing: 0.08em;
  }
  dialog::backdrop {
    background: rgba(27, 25, 21, 0.48);
  }
  dialog.sheet-dialog {
    padding: 0;
    overflow: hidden;
  }
  dialog.sheet-dialog[open] {
    display: flex;
    flex-direction: column;
    height: min(84vh, 760px);
    max-height: 88vh;
  }
  .dialog-sticky-head {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 15px 22px 13px;
    border-bottom: 1px solid var(--border);
    background: var(--panel-solid);
  }
  .dialog-scroll-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 22px 20px;
    overscroll-behavior: contain;
  }
  .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 11px; }
  .field label { font-size: var(--fs-sm); font-weight: 500; color: var(--muted); }
  .section-box {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 14px 16px;
    margin-bottom: 12px;
  }
  dialog .section-box {
    background: var(--panel-2);
    box-shadow: none;
    border-radius: var(--r-lg);
  }
  .section-box h4 { margin: 0 0 8px; font-family: var(--font-title); font-size: var(--fs-md); font-weight: 600; letter-spacing: 0.08em; }
  #toast {
    position: fixed;
    inset: auto;
    top: 18px;
    left: 50%;
    bottom: auto;
    right: auto;
    margin: 0;
    width: max-content;
    max-width: min(520px, calc(100vw - 32px));
    background: var(--ink-solid);
    color: var(--ink-on);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    padding: 8px 16px;
    border-radius: var(--r-md);
    font-size: var(--fs-sm);
    font-weight: 500;
    letter-spacing: 0.03em;
    text-align: center;
    opacity: 0;
    transform: translate(-50%, -8px);
    pointer-events: none;
    transition: opacity 200ms ease, transform 200ms ease;
    z-index: 9999;
  }
  #toast.show { opacity: 1; transform: translate(-50%, 0); }
  a.link-muted {
    color: var(--muted);
    text-decoration: none;
    font-size: var(--fs-sm);
    font-weight: 500;
    padding: 2px 6px;
    border-radius: var(--r-md);
    transition: color 200ms ease, background-color 200ms ease;
  }
  a.link-muted:hover { color: var(--text); background: var(--panel-2); }
  .sync-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    border-radius: var(--r-sm);
    background: transparent;
    border: 1px solid var(--border);
    font-family: var(--font-body);
    font-size: var(--fs-xs);
    font-weight: 500;
    letter-spacing: 0.02em;
    color: var(--muted);
    cursor: pointer;
    transition: border-color 200ms ease, color 200ms ease;
  }
  .sync-pill:hover { color: var(--text); border-color: var(--border-strong); }
  .quota-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .quota-pill {
    display: none;
    align-items: center;
    gap: 7px;
    padding: 3px 9px;
    border-radius: var(--r-sm);
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    font-size: var(--fs-xs);
    font-weight: 500;
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    color: var(--accent);
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 200ms ease, border-color 200ms ease;
  }
  .quota-pill:hover { background: var(--accent-soft); border-color: var(--accent); }
  .quota-bar-track {
    width: 44px;
    height: 5px;
    border-radius: 999px;
    background: var(--q-track);
    overflow: hidden;
    display: inline-block;
    flex-shrink: 0;
  }
  .quota-bar-fill {
    display: block;
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: var(--q-ok-grad);
    box-shadow: var(--q-ok-glow);
    opacity: 1;
    transition: width 240ms ease, background-color 200ms ease;
  }
  .quota-bar-fill.purple { background: var(--q-purple-grad); box-shadow: var(--q-purple-glow); opacity: 1; }
  .quota-bar-fill.green { background: var(--q-green-grad); box-shadow: var(--q-green-glow); opacity: 1; }
  .quota-bar-fill.warn { background: var(--q-warn-grad); box-shadow: var(--q-warn-glow); opacity: 1; }
  .quota-bar-fill.danger { background: var(--q-danger-grad); box-shadow: var(--q-danger-glow); opacity: 1; }
  .quota-popover {
    display: none;
    position: absolute;
    top: calc(100% + 8px);
    left: 0;
    width: min(330px, 86vw);
    background: var(--panel-solid);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-lg);
    padding: 12px;
    z-index: 60;
    flex-direction: column;
    gap: 9px;
  }
  .quota-popover.open { display: flex; }
  .quota-pop-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--font-title);
    font-size: var(--fs-sm);
    font-weight: 600;
    letter-spacing: 0.06em;
    color: var(--text);
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border);
  }
  .quota-pool-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 8px;
    border-radius: var(--r-md);
    background: var(--panel-2);
    border: 1px solid var(--border);
  }
  .quota-pool-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--text);
  }
  .quota-pool-sub {
    font-size: var(--fs-xs);
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .quota-win-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-xs);
    color: var(--preview-sub);
    font-variant-numeric: tabular-nums;
  }
  .quota-win-row .quota-bar-track { flex: 1; width: auto; height: 4px; }
  .research-panel {
    margin-bottom: 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .research-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 8px;
  }
  .research-box {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-height: 170px;
    overflow-y: auto;
  }
  .research-box-title {
    font-family: var(--font-title);
    font-size: var(--fs-sm);
    font-weight: 600;
    letter-spacing: 0.05em;
    color: var(--text);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .research-box-heading {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .outline-item.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
  }
  .outline-item.active .outline-dot {
    transform: scale(1.25);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }
  .outline-item.is-turn .outline-dot {
    background: var(--ok);
  }
  .outline-turn-tag {
    font-size: var(--fs-xs);
    font-weight: 600;
    padding: 0 4px;
    border-radius: var(--r-sm);
    background: var(--ok-soft);
    color: var(--ok);
    flex-shrink: 0;
  }
  .outline-filter-btn {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    color: var(--muted);
    font-size: var(--fs-xs);
    padding: 1px 6px;
    cursor: pointer;
    font-family: inherit;
  }
  .outline-filter-btn.active {
    background: var(--warn-soft);
    border-color: var(--warn-border);
    color: var(--warn);
  }
  .queue-thumb {
    width: 48px;
    height: 48px;
    object-fit: cover;
    border-radius: var(--r-md);
    border: 1px solid var(--border);
    margin-top: 4px;
    display: block;
  }
  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: auto;
    padding-top: 4px;
  }
  .card-primary-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .tag-quiet {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--fs-xs);
    color: var(--muted);
    background: var(--panel-2);
    padding: 1px 7px;
    border-radius: var(--r-sm);
  }
  .tag-quiet.var {
    color: var(--warn);
    background: var(--warn-soft);
    font-weight: 500;
  }
  .more-menu { position: relative; display: inline-block; }
  .more-menu > summary { list-style: none; }
  .more-menu > summary::-webkit-details-marker { display: none; }
  .more-btn {
    width: 28px;
    height: 28px;
    border-radius: var(--r-md);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 1px solid transparent;
    color: var(--muted);
    cursor: pointer;
    transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease;
  }
  .more-btn:hover, .more-menu[open] .more-btn {
    background: var(--panel-2);
    border-color: var(--border);
    color: var(--text);
  }
  .more-popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + 6px);
    min-width: 148px;
    background: var(--panel-solid);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-lg);
    padding: 4px;
    z-index: 40;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .more-item {
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: var(--r-md);
    padding: 6px 10px;
    font-size: var(--fs-sm);
    font-family: inherit;
    color: var(--text);
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 7px;
    transition: background-color 200ms ease;
  }
  .more-item:hover { background: var(--panel-hover); }
  .more-item.danger { color: var(--danger); }
  .more-item.danger:hover { background: var(--danger-soft); }
  .more-sep { height: 1px; background: var(--border); margin: 3px 6px; }
  .star-btn {
    background: transparent;
    border: none;
    padding: 0 2px;
    font-size: var(--fs-md);
    line-height: 1;
    color: var(--tertiary);
    cursor: pointer;
    transition: color 200ms ease;
  }
  .star-btn:hover { color: var(--warn); }
  .star-btn.active { color: var(--warn); }
  .card.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .conv-check {
    width: 15px;
    height: 15px;
    accent-color: var(--accent);
    cursor: pointer;
    flex-shrink: 0;
  }
  .batch-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    background: var(--panel);
    border: 1px solid var(--accent-border);
    border-radius: var(--r-lg);
    padding: 8px 12px;
    margin-bottom: 12px;
  }
  .batch-bar.show { display: flex; }
  .sidebar-footer {
    margin-top: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .sidebar-footer .btn { flex: 1; text-align: center; }
  .status-banner {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-bottom: 14px;
  }
  @media (max-width: 520px) { .status-banner { grid-template-columns: 1fr; } }
  .status-card {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .status-card-title { font-size: var(--fs-xs); font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: 6px; }
  .status-card-val { font-size: var(--fs-md); font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; }
  .status-card-sub { font-size: var(--fs-xs); color: var(--muted); }
  .settings-group {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    overflow: hidden;
    margin-bottom: 12px;
  }
  .settings-group-title {
    font-family: var(--font-title);
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.10em;
    margin: 0 0 6px 4px;
  }
  .settings-advanced-details {
    margin-top: 8px;
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--panel-2);
    overflow: hidden;
  }
  .settings-advanced-summary {
    list-style: none;
    cursor: pointer;
    padding: 10px 13px;
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }
  .settings-advanced-summary::-webkit-details-marker { display: none; }
  .settings-advanced-summary::before {
    content: "▸";
    display: inline-block;
    font-size: var(--fs-xs);
    transition: transform 200ms ease;
  }
  .settings-advanced-details[open] > .settings-advanced-summary::before {
    transform: rotate(90deg);
  }
  .settings-advanced-details[open] > .settings-advanced-summary {
    color: var(--text);
    border-bottom: 1px solid var(--border);
  }
  .settings-advanced-body {
    padding: 10px 10px 2px;
  }
  .settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 13px;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .settings-row:last-child { border-bottom: none; }
  .settings-row.has-visible-sub { border-bottom: none; padding-bottom: 8px; }
  .settings-sub-row {
    position: relative;
    padding: 8px 13px 10px 36px;
    background: color-mix(in srgb, var(--text) 2.8%, transparent);
  }
  .settings-sub-row::before {
    content: "";
    position: absolute;
    left: 19px;
    top: 0;
    width: 10px;
    height: 17px;
    border-left: 1.5px solid var(--border-strong);
    border-bottom: 1.5px solid var(--border-strong);
    border-bottom-left-radius: 5px;
    pointer-events: none;
  }
  .settings-sub-row::after {
    content: "";
    position: absolute;
    top: 0;
    left: 36px;
    right: 13px;
    height: 1px;
    background: color-mix(in srgb, var(--border) 75%, transparent);
    pointer-events: none;
  }
  .settings-sub-row .settings-row-label { font-size: var(--fs-sm); opacity: 0.92; }
  .settings-sub-row .settings-row-desc { opacity: 0.88; }
  .settings-sub-row .hig-switch { transform: scale(0.88); transform-origin: right center; }
  .settings-row-info { flex: 1; min-width: 180px; }
  .settings-row-label { font-size: var(--fs-md); font-weight: 500; color: var(--text); }
  .settings-row-desc { font-size: var(--fs-xs); color: var(--muted); margin-top: 1px; }
  .settings-row-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .profile-dropdown { position: relative; }
  .profile-dropdown-btn { display: inline-flex; align-items: center; gap: 6px; min-width: 190px; justify-content: space-between; }
  .profile-dropdown-caret { color: var(--muted); font-size: var(--fs-xs); }
  .profile-dropdown-menu {
    /* fixed + JS positioning: escapes overflow:hidden ancestors (.settings-group /
       .settings-advanced-details) that clipped the menu; flips up near viewport bottom */
    position: fixed; z-index: 9999;
    width: 280px; max-height: 264px; overflow-y: auto;
    background: var(--panel-solid); border: 1px solid var(--border-strong);
    border-radius: var(--r-lg); box-shadow: var(--shadow-lg); padding: 4px;
    display: flex; flex-direction: column; gap: 1px;
  }
  .profile-dropdown-menu[hidden] { display: none; }
  .profile-dropdown-item {
    width: 100%; text-align: left; background: transparent; border: none;
    border-radius: var(--r-md); padding: 7px 10px; font-family: inherit;
    color: var(--text); cursor: pointer; display: flex; flex-direction: column; gap: 1px;
  }
  .profile-dropdown-item:hover { background: var(--panel-hover); }
  .profile-dropdown-item.active { background: var(--accent-soft); }
  .profile-dropdown-item .pd-label { font-size: var(--fs-sm); font-weight: 500; color: var(--text); }
  .profile-dropdown-item .pd-desc { font-size: var(--fs-xs); color: var(--muted); }
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
  ::-webkit-scrollbar-thumb:hover { background: var(--tertiary); border: 2px solid transparent; background-clip: content-box; }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }

  @media print {
    body { background: #fff !important; color: #111 !important; }
    body::before, body::after { display: none !important; }
    header, .toolbar, #mdInput, .preview-pane-left, .preview-splitter, .preview-outline, #view-prompts, #view-conversations, #view-queue, #toast, dialog { display: none !important; }
    body.preview-tab-active, body.preview-tab-active main, #view-preview, .preview-layout, .preview-split, .preview-pane-right, .preview-box { height: auto !important; max-height: none !important; overflow: visible !important; }
    #view-preview { display: block !important; }
    main { padding: 0 !important; max-width: 100% !important; }
    .preview-layout { display: block !important; }
    .preview-box {
      background: #fff !important;
      color: #111 !important;
      border: none !important;
      padding: 0 !important;
      min-height: auto !important;
      overflow: visible !important;
    }
    .preview-box pre, .preview-box .mermaid {
      background: #f5f7fa !important;
      color: #111 !important;
      border: 1px solid #d0d7de !important;
    }
  }
  .queue-composer-card { overflow: visible !important; position: relative; z-index: 30; background: var(--panel-solid); backdrop-filter: none; -webkit-backdrop-filter: none; }
  .unified-input-box { position: relative; overflow: visible !important; }
  .composer-cmd-popover {
    display: none;
    position: absolute;
    left: 0;
    right: 0;
    top: calc(100% + 6px);
    max-height: 300px;
    overflow-y: auto;
    background: var(--panel-solid);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    box-shadow: var(--shadow-lg);
    z-index: 120;
    padding: 5px;
  }
  .composer-cmd-popover.open { display: block; }
  .composer-cmd-head {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    padding: 5px 9px 7px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .composer-cmd-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 9px;
    border-radius: 7px;
    cursor: pointer;
    font-size: 13px;
    line-height: 1.45;
    color: var(--text);
  }
  .composer-cmd-item strong { font-weight: 600; }
  .composer-cmd-item:hover,
  .composer-cmd-item.active {
    background: var(--accent-soft);
    box-shadow: inset 0 0 0 1px var(--accent-border);
  }
  .composer-cmd-item-main {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .composer-cmd-item-sub {
    font-size: 12px;
    color: var(--muted);
    margin-left: 7px;
  }
  .composer-cmd-tag {
    font-size: 11px;
    font-weight: 500;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--panel-2);
    border: 1px solid var(--border-strong);
    color: var(--muted);
    flex-shrink: 0;
  }
  .queue-item.pending[draggable="true"] .queue-num { cursor: grab; }
  .queue-item.pending[draggable="true"] .queue-num:active { cursor: grabbing; }
  .queue-item.dragging { opacity: 0.42; }
  .queue-item.drop-before { box-shadow: inset 0 2.5px 0 var(--accent); }
  .queue-item.drop-after { box-shadow: inset 0 -2.5px 0 var(--accent); }
  .more-item:disabled { opacity: 0.38; cursor: not-allowed; pointer-events: none; }`;
