// Cooperation Panel body markup (extracted from web_html.js, P1-2).
import { getCurrentAppVersion, getHotUpdateRuntimeInfo } from "./updater.js";

export function renderCooperationBody() {
  return `<body class="no-mountain">
<div class="app-sticky-chrome">
<header>
  <div class="header-left">
    <div class="tabs" role="tablist" aria-label="功能分区">
      <button class="tab-btn active" data-tab="quota" role="tab">额度</button>
      <button class="tab-btn" data-tab="queue" role="tab">队列<span id="queuePendingBadge" class="tab-count-badge"></span></button>
      <button class="tab-btn" data-tab="news" role="tab">热点<span id="newsResetDot" class="news-tab-dot" style="display:none;"></span></button>
      <button class="tab-btn" data-tab="mcp" role="tab" style="display:none;">MCP<span id="mcpPendingBadge" class="tab-count-badge"></span></button>
      <button class="tab-btn" data-tab="changes" role="tab">变更<span id="changesCountBadge" class="tab-count-badge"></span></button>
      <button id="navMoreBtn" class="tab-more-btn" type="button" aria-expanded="false" title="展开会话、提示词、预览与服务器">更多 ▸</button>
      <span id="navSecondaryTabs" class="nav-secondary-tabs" hidden>
        <button class="tab-btn" data-tab="conversations" role="tab">会话</button>
        <button class="tab-btn" data-tab="prompts" role="tab">提示词</button>
        <button class="tab-btn" data-tab="preview" role="tab">预览</button>
        <button class="tab-btn" data-tab="hosts" role="tab">服务器<span id="hostsStatusDot" class="hosts-tab-dot" style="display:none;"></span></button>
      </span>
    </div>
  </div>
  <div class="header-right">
    <span id="btnSyncPill" class="sync-pill" style="display:none;margin-bottom:9px;" title="实时同步状态 · 点击查看同步与设置">
      <span id="sseDot" class="dot"></span>
      <span id="sseStatusText">重连中</span>
    </span>
    <button id="btnRefreshAllQuota" class="header-action-btn" type="button" title="立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" aria-label="立即刷新全部额度">
      <svg class="refresh-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
      <span class="btn-label">立即刷新</span>
    </button>
    <button id="btnQuickStyle" class="style-quick-btn" type="button" title="切换美学风格：宋代美学 / 水墨风" aria-label="切换美学风格">
      <span class="style-quick-dot" aria-hidden="true"></span>
      <span id="quickStyleLabel">宋韵</span>
    </button>
    <button id="btnOpenSync" class="btn icon-btn" aria-label="设置与同步">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      <span id="gearUpdateDot" class="update-blue-dot gear-dot" style="display:none;" aria-hidden="true"></span>
    </button>
  </div>
</header>

<div id="axWarningBanner" class="ax-warning-banner" style="display:none;" role="alert">
  <span>辅助功能权限未生效，无法自动同步 Gemini 会话或自动发送</span>
  <button id="btnOpenAxSettings" class="btn xs primary" type="button">去系统设置开启</button>
</div>
<div id="homeUpdateBanner" class="home-update-banner" style="display:none;" role="status">
  <div class="home-update-left">
    <span class="update-blue-dot" aria-hidden="true"></span>
    <span id="homeUpdateBannerText">发现新版本</span>
  </div>
  <div class="home-update-actions">
    <button id="btnHomeApplyUpdate" class="btn xs primary" type="button">立即更新</button>
    <button id="btnDismissHomeUpdate" class="btn xs ghost home-update-dismiss" type="button" title="本次暂不提醒" aria-label="关闭更新提醒">×</button>
  </div>
</div>
<div id="longSessionBanner" class="long-session-banner" style="display:none;" role="status">
  <div class="long-session-left">
    <span class="long-session-dot" aria-hidden="true"></span>
    <span id="longSessionBannerText">当前会话较长，建议切换新会话以节省 Token</span>
  </div>
  <div class="long-session-actions">
    <button id="btnLongSessionHandoff" class="btn xs primary" type="button" title="让当前 Gemini 浓缩总结后自动切到新会话续接">压缩交接并新开</button>
    <button id="btnLongSessionNewChat" class="btn xs" type="button" title="直接切换到空白新会话">直接新开</button>
    <button id="btnLongSessionSnooze" class="btn xs ghost" type="button" title="当前会话延后 5 轮再提醒">再聊 5 轮</button>
    <button id="btnLongSessionMute" class="btn xs ghost home-update-dismiss" type="button" title="本会话不再提醒" aria-label="本会话不再提醒">×</button>
  </div>
</div>
<div id="mcpSchemaBanner" class="home-update-banner" style="display:none;" role="status">
  <div class="home-update-left">
    <span class="update-blue-dot" aria-hidden="true"></span>
    <span id="mcpSchemaBannerText">MCP 工具定义已更新，请在 Gemini.app 重新同步</span>
  </div>
  <div class="home-update-actions">
    <button id="btnAckMcpSchema" class="btn xs primary" type="button">我已重连</button>
  </div>
</div>
<div id="pinApprovalBanner" class="pin-approval-banner" style="display:none;" role="alert"></div>
</div>

<main>
  <!-- TAB 0 (DEFAULT): QUOTA & GOOGLE ECOSYSTEM ENTITLEMENTS -->
  <section id="view-quota" class="view active">
    <div id="quotaDashboardRoot" class="quota-dashboard">
      <div class="empty">正在加载额度总览…</div>
    </div>
    <div id="providersRoot" style="margin-top:14px;display:none;"></div>
  </section>

  <!-- TAB 0.5: AI HOT NEWS, OFFICIAL GOOGLE RELEASES & HOT METRICS -->
  <section id="view-news" class="view">
    <div id="newsHubRoot" class="news-hub">
      <div class="empty">点击「热点」加载 AIHOT 热点、谷歌官方更新与全球热点数据…</div>
    </div>
  </section>

  <!-- TAB HOSTS: REMOTE SSH SERVER MONITOR -->
  <section id="view-hosts" class="view">
    <div id="hostsDashboardRoot" class="hosts-dashboard">
      <div class="empty">正在加载远程服务器列表…</div>
    </div>
  </section>

  <!-- TAB 1: PROMPTS -->
  <section id="view-prompts" class="view">
    <div class="toolbar">
      <input id="promptSearch" class="grow" type="search" placeholder="搜索提示词标题、标签或内容（按 / 快速聚焦）…" />
      <button id="btnNewPrompt" class="btn primary">+ 新建提示词</button>
    </div>
    <div id="promptCategories" class="pills"></div>
    <div id="promptList" class="grid"></div>
  </section>

  <!-- TAB 2: CONVERSATIONS (VERTICAL FOLDER-GROUPED VIEW) -->
  <section id="view-conversations" class="view">
    <div class="toolbar">
      <input id="convSearch" class="grow" type="search" placeholder="搜索会话…" />
      <button id="btnSyncGeminiConvs" class="btn" type="button" title="从 Gemini.app 与本地存储同步最新会话">同步会话</button>
      <details class="more-menu" style="position:relative;">
        <summary class="btn" type="button" title="筛选与管理">⋯</summary>
        <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:176px; padding:8px; display:flex; flex-direction:column; gap:6px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;padding:2px 4px;">
            <input id="convFtsToggle" type="checkbox" style="margin:0;" /> 全文检索（搜会话内容）
          </label>
          <select id="convSort" aria-label="排序" style="font-size:12px;padding:4px 6px;">
            <option value="recent">按最近回答（时间倒序）</option>
            <option value="starred">按星标优先</option>
            <option value="title">按标题 A-Z</option>
          </select>
          <div class="more-sep"></div>
          <button id="btnNewConv" class="more-item" type="button">+ 新建会话</button>
          <button id="btnToggleAllConvFolds" class="more-item" type="button" title="一键折叠或展开全部会话分组">全部折叠</button>
          <button id="btnToggleConvSelect" class="more-item" type="button">多选批量操作</button>
          <button id="btnNewFolder" class="more-item" type="button">+ 新建目录</button>
          <button id="btnCopyArchiveGuide" class="more-item" type="button">复制归档指令</button>
        </div>
      </details>
    </div>
    <div id="convBatchBar" class="batch-bar">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong id="convBatchCount" style="font-size:12.5px;">已选 0 项</strong>
        <button id="btnConvSelectAll" class="btn xs" type="button">全选当前</button>
        <select id="convBatchMoveSelect" style="padding:4px 8px;font-size:12px;"></select>
        <button id="btnConvBatchMove" class="btn xs primary" type="button">移动</button>
        <button id="btnConvBatchTag" class="btn xs" type="button">批量加标签</button>
        <button id="btnConvBatchStar" class="btn xs" type="button">批量星标</button>
        <button id="btnConvBatchDelete" class="btn xs danger" type="button">批量删除</button>
      </div>
      <button id="btnConvExitSelect" class="btn xs" type="button">完成</button>
    </div>
    <div id="convTagPills" class="pills" style="display:none;"></div>
    <aside id="folderTree" style="display:none;"></aside>
    <div id="convList" class="conv-grouped-list"></div>
  </section>

  <!-- TAB 3: STREAMLINED GEMINI UNIFIED MULTI-IMAGE COMPOSER + SESSION-MAPPED QUEUE -->
  <section id="view-queue" class="view">
    <div class="section-box queue-composer-card" style="margin-bottom:10px;">
      <div class="queue-target-bar">
        <div class="queue-target-left">
          <label for="queueTargetSelect" class="card-meta" style="flex-shrink:0;">目标会话</label>
          <input id="queueTargetSelect" class="queue-target-select" autocomplete="off" spellcheck="false" placeholder="选择或输入会话名搜索…" aria-label="选择或输入搜索目标 Gemini 会话" title="可下拉选择，也可直接输入文字模糊匹配会话，回车选中" />
          <div id="queueTargetMenu" class="queue-target-menu" role="listbox" aria-label="匹配的 Gemini 会话" hidden></div>
        </div>
        <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
          <button id="btnQueueNewChat" class="btn xs" type="button" aria-pressed="false" title="一键切换到新建独立会话（点击后自动填入目标会话）">+ 新会话</button>
        </div>
      </div>
      <div id="composerChipsBar" class="composer-chips-bar"></div>
      <div id="chipPreviewBox" class="chip-preview-box" style="display:none;" role="region" aria-label="已挂载上下文预览"></div>
      <div id="unifiedComposerBox" class="unified-input-box">
        <div id="composerCmdPopover" class="composer-cmd-popover" role="listbox" aria-label="快捷指令、& 续接历史会话与 @ 提及补全"></div>
        <div class="unified-textarea-wrap">
          <textarea id="queueInput" rows="3" placeholder="输入消息，输入 & 续接历史会话，@ 提及扩展/MCP，/ 调用模板或 /handoff，⌘V 粘贴图片…（↵ 发送，⇧↵ 换行）"></textarea>
          <button id="btnExpandQueueInput" class="composer-expand-btn" type="button" aria-pressed="false" title="放大输入框" aria-label="放大输入框">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
          </button>
        </div>
        <div id="queueImagePreviewBar" class="unified-img-strip" style="display:none;"></div>
        <div class="unified-composer-footer">
          <div style="display:flex; align-items:center; gap:8px;">
            <details class="more-menu" style="position:relative;">
              <summary class="btn xs" title="更多输入选项" aria-label="更多输入选项">⋯</summary>
              <div class="more-popover" style="left:0; right:auto; min-width:190px;">
                <button id="btnAddQueueImages" class="more-item" type="button" title="选择或追加附件：图片直接发送；文本类文件（txt/md/json/csv/代码等，单文件 ≤512 KB）随消息附上；PDF/Office/压缩包暂不支持">+ 附件（图片 / 文件）</button>
              </div>
            </details>
            <input id="queueImageFileInput" type="file" multiple style="display:none;" />
            <span id="queueImageCountHint" class="card-meta" style="display:none;"></span>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <div id="queueChannelSwitch" class="queue-channel-seg" role="group" aria-label="发送通道">
              <button type="button" class="queue-ch-btn active" data-queue-channel="app" title="发送到桌面端 Gemini.app"><span id="qchDotApp" class="qch-dot" aria-hidden="true"></span>Gemini.app</button>
              <button type="button" class="queue-ch-btn" data-queue-channel="web" title="通过 Chrome 扩展直接发往 gemini.google.com（不唤起 Gemini.app）"><span id="qchDotWeb" class="qch-dot" aria-hidden="true"></span>网页版</button>
            </div>
            <button id="btnAddQueueSingle" class="btn ok sm" style="display:inline-flex; align-items:center; justify-content:center; gap:6px; padding:6px 14px;" type="button">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
              <span id="btnAddQueueLabel">发送到 Gemini · ↵</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    <div id="researchJobsQueueSlot"></div>
    <div class="queue-subtabs-row">
      <div class="queue-subtabs" role="tablist" aria-label="队列分类">
        <button id="queueTabPending" class="queue-subtab active" type="button" role="tab" aria-selected="true">待发送<span id="queueTabPendingCount" class="queue-subtab-count"></span></button>
        <button id="queueTabDone" class="queue-subtab" type="button" role="tab" aria-selected="false">已完成<span id="queueTabDoneCount" class="queue-subtab-count"></span></button>
      </div>
      <button id="btnClearSentQueue" class="btn xs" type="button" style="display:none;flex-shrink:0;" title="清掉已完成列表里的记录">清理已完成</button>
    </div>
    <div id="queueList"></div>
  </section>

  <!-- TAB 3.5: CHANGES, INLINE DIFF & SNAPSHOTS -->
  <section id="view-changes" class="view">
    <div class="ws-bar ws-bar-inline" aria-label="工作区与外部同步状态">
      <div class="ws-bar-left">
        <div class="ws-switch-wrap">
          <button id="btnWsSwitch" class="ws-btn" type="button" title="点击切换本地活跃工作区">
            <span id="wsCurrentName">未绑定工作区 ▾</span>
          </button>
          <div id="wsPopover" class="ws-popover" role="dialog" aria-label="切换本地工作区"></div>
        </div>
        <span id="wsBranchLabel" class="ws-branch"></span>
        <button id="wsDirtyBadge" class="ws-dirty-pill clean" type="button" title="还没提交的改动文件数 · 点击查看">±0</button>
      </div>
    </div>
    <div id="changesHeaderBar" class="changes-header-bar">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span id="changesSummaryText" class="card-meta" style="font-size:12.5px;">改了 0 个文件</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button id="btnReviewDiffGemini" class="btn xs primary" type="button" title="把这次改动发给 Gemini，让它帮你检查有没有问题">让 AI 检查改动</button>
        <button id="btnCommitChanges" class="btn xs ok" type="button" title="把改动提交成一个版本并自动推送到远程仓库">提交并推送</button>
        <details class="more-menu" style="position:relative;">
          <summary class="btn xs" title="回滚、存档点与交给其他 AI">回滚 / 存档 ▾</summary>
          <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:250px; padding:10px; gap:8px;">
            <label class="card-meta" for="checkpointSelect">本轮修改前快照</label>
            <select id="checkpointSelect" style="font-size:12px;width:100%;" aria-label="选择本轮修改前快照"></select>
            <button id="btnRollbackTurn" class="more-item danger" type="button" title="把这一轮改过的文件恢复到修改前的样子">回滚本轮改动</button>
            <div class="more-sep"></div>
            <button id="btnCreateWsCheckpoint" class="more-item" type="button" title="把当前代码存成一个存档点，之后可随时恢复到现在">打存档点</button>
            <label class="card-meta" for="wsCheckpointSelect">已有存档点</label>
            <select id="wsCheckpointSelect" style="font-size:12px;width:100%;" aria-label="选择存档点"></select>
            <button id="btnRollbackWsCheckpoint" class="more-item danger" type="button" title="恢复到该存档点（恢复前会自动先存一个安全存档），并新开会话接着做">回滚到存档点并新开会话</button>
            <div class="more-sep"></div>
            <button id="btnOpenHandoff" class="more-item" type="button" title="把当前进度写成交接文件，交给 agy / Claude Code / Codex 接着做。场景：Gemini 干到一半想换工具继续">交给其他 AI 继续</button>
            <button id="btnRefreshChanges" class="more-item" type="button">刷新改动列表</button>
          </div>
        </details>
      </div>
    </div>
    <div id="changesFileList" class="changes-file-list"></div>
  </section>

  <!-- TAB 4: MERMAID / LATEX PREVIEW + CLIPBOARD + PDF / PNG / SVG EXPORT -->
  <section id="view-preview" class="view">
    <div class="toolbar">
      <button id="btnOpenPreviewFile" class="btn preview-file-btn" type="button" title="打开本地文件（Markdown / 文本 / 代码等）立即预览">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        <span>打开文件</span>
      </button>
      <input id="previewFileInput" type="file" multiple style="display:none;" />
      <span id="previewEmptyHint" class="preview-empty-hint">或直接拖入文档预览</span>
      <select id="exportSelect" class="preview-file-select" style="display:none;" aria-label="切换当前预览文件">
        <option value="">切换文件…</option>
      </select>
      <span class="preview-toolbar-spacer" aria-hidden="true"></span>
      <button id="btnReadClipboard" class="btn ok" type="button" title="读取剪贴板内容并预览">读剪贴板</button>
      <details class="more-menu" style="position:relative;">
        <summary class="btn" type="button">导出 ▾</summary>
        <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:168px;">
          <button id="btnExportPdf" class="more-item" type="button">导出 PDF</button>
          <button id="btnExportPng" class="more-item" type="button">导出长图</button>
          <button id="btnExportSvg" class="more-item" type="button">导出 SVG</button>
          <button id="btnExportBundle" class="more-item" type="button">导出归档包</button>
          <div class="more-sep"></div>
          <button id="btnCopyMd" class="more-item" type="button">复制 MD</button>
        </div>
      </details>
      <details class="more-menu" style="position:relative;">
        <summary class="btn" type="button">更多</summary>
        <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:168px;">
          <button id="btnTogglePreviewOutline" class="more-item" type="button" title="展开或隐藏右侧大纲导航">大纲</button>
          <button id="btnSaveResearchNote" class="more-item" type="button" title="把调研结论（预览区或剪贴板）存成工作区的调研笔记，并复制给其他 AI 直读的指令">存调研笔记</button>
          <button id="btnAppendResearchNote" class="more-item" type="button">追加到调研笔记</button>
          <div class="more-sep"></div>
          <button id="btnCleanMd" class="more-item" type="button">清洗格式</button>
          <button id="btnCopyWordMath" class="more-item" type="button">复制 Word 公式</button>
          <button id="btnDeepResearch" class="more-item" type="button">提取研究摘要</button>
        </div>
      </details>
    </div>
    <div id="deepResearchPanel" class="research-panel" style="display:none;"></div>
    <div class="preview-layout">
      <div id="previewSplit" class="preview-split" data-pane-mode="split">
        <div class="preview-pane preview-pane-left">
          <textarea id="mdInput" placeholder="输入或粘贴包含 Mermaid 图表、LaTeX 公式（$...$ / $$...$$）的 Markdown，右侧将自动实时渲染…"># 示例预览

公式测试：$$E = mc^2, \\quad \\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$

\`\`\`mermaid
flowchart LR
  A[Gemini.app] -->|MCP Tools| B[(本地数据库)]
  B -->|实时同步| C[本地协作面板 / 菜单栏浮窗]
  C -->|googlegemini://| A
\`\`\`
</textarea>
        </div>
        <div id="previewSplitter" class="preview-splitter" role="separator" aria-orientation="vertical" title="拖动调整左右比例（双击恢复 50/50）">
          <button id="btnHidePreviewLeft" class="preview-split-arrow" type="button" title="隐藏左侧输入框" aria-label="隐藏左侧输入框">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <button id="btnHidePreviewRight" class="preview-split-arrow" type="button" title="隐藏右侧展示框" aria-label="隐藏右侧展示框">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
        <div class="preview-pane preview-pane-right">
          <div id="mdOutput" class="preview-box"></div>
        </div>
      </div>
      <aside id="previewOutline" class="preview-outline is-collapsed" aria-label="时间轴与大纲导航"></aside>
    </div>
  </section>

  <!-- TAB: MCP SERVICE, STATUS, TOOLS, TUNNEL, PIN GATE & REVERSE RESEARCH BRIDGE -->
  <section id="view-mcp" class="view">
    <div class="mcp-top-bar">
      <div class="mcp-top-bar-left" style="display:flex; flex-direction:row; flex-wrap:wrap; gap:10px; align-items:center; min-width:0;">
        <div id="mcpPlainStatus" style="font-size:13px; font-weight:600; white-space:nowrap;">○ 检测中…</div>
        <div id="mcpInlineLayers" class="mcp-inline-layers" aria-label="本地 MCP 与公网隧道状态">
          <span class="mcp-layer-chip is-off"><span class="mcp-layer-dot"></span><span>本地 MCP 服务 · 检测中</span></span><span class="mcp-layer-chip is-off"><span class="mcp-layer-dot"></span><span>公网隧道 · 检测中</span></span>
        </div>
      </div>
      <div class="mcp-status-strip-actions">
        <button id="btnRefreshMcpTab" class="btn xs mcp-icon-btn" type="button" aria-label="刷新状态" title="刷新本地 MCP 服务、公网隧道与工具目录状态">↻</button>
        <button id="btnHudEstop" class="estop-btn" type="button" title="冻结所有写入与命令工具，并向运行中的 shell 发送 SIGINT">急停</button>
      </div>
    </div>

    <!-- 1. 协同与扩展 -->
    <div class="mcp-section-eyebrow" style="margin-top:12px;">协同与扩展</div>
    <div class="mcp-group">
      <details class="settings-advanced-details mcp-fold" id="mcpFoldLocalAgents" open>
        <summary class="settings-advanced-summary"><span class="mcp-row-title">多智能体协同</span><span id="localAgentsSummaryMeta" class="card-meta mcp-row-meta">派单 &amp; 省额度查资料</span></summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="agent-list-bar">
            <span class="agent-list-eyebrow">派单给本机 AI（任意端 Agent → 本机干活 AI）</span>
            <div class="mcp-subcard-actions">
              <button id="btnLocalAgentsProbe" class="btn xs" type="button" title="仅手动点击触发：对已开启的命令行 AI 跑一条无害的「只回复 OK」连通性测试">一键探活</button>
              <button id="btnLocalAgentsRefresh" class="btn xs primary" type="button" title="重新扫描本机已安装的 Top 18 CLI 与 Top 20 桌面端（与额度页共用同一套扫描）">↻ 重新检测</button>
            </div>
          </div>
          <div id="localAgentsScanStatus" class="agent-scan-status"></div>
          <div class="agent-link-note">手机 / 平板 / 网页 / 桌面端 / CLI 等任意接入本 MCP 的 Agent 均可指挥派单（指挥端本身无需 CLI/CDP）；下方列表是这台电脑上负责干活的本机 AI（需具备 CLI 或桌面 CDP 可控通道），开关仅控制其能否被派活（查看额度请在「额度 → 管理模型」勾选）。</div>
          <div id="localAgentsRoot"><div class="card-meta">展开后自动检测本机已安装的 AI 工具…</div></div>

          <div class="agent-list-bar" style="margin-top:10px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
              <span class="agent-list-eyebrow">省额度 · 交给 Gemini 查资料（其他 AI → Gemini）</span>
              <span id="researchScanStatus" class="card-meta"></span>
            </div>
            <div class="mcp-subcard-actions">
              <button id="btnRefreshResearchBridge" class="btn xs ghost" type="button" title="刷新调研状态">↻ 刷新</button>
            </div>
          </div>
          <div id="researchBridgeRoot"><div class="card-meta">读取调研状态…</div></div>
        </div>
      </details>

      <details class="settings-advanced-details mcp-fold" id="mcpFoldExternalHub">
        <summary class="settings-advanced-summary"><span class="mcp-row-title">外部 MCP 代理</span><span id="mcpHubSummaryMeta" class="card-meta mcp-row-meta">未配置</span></summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="mcp-flat-card">
            <div class="mcp-flat-head">
              <strong class="mcp-subcard-title">已接入服务</strong>
              <div class="mcp-subcard-actions">
                <button id="btnOpenMcpHubAddModal" class="btn xs primary" type="button">＋ 添加外部 MCP</button>
                <button id="btnMcpHubScanImport" class="btn xs" type="button" title="扫描并导入 Antigravity、Claude Desktop、Cursor、Codex 本机已配置的 MCP">导入本机 IDE</button>
                <button id="btnMcpHubRefresh" class="btn xs ghost" type="button" title="刷新配置（保存于 ~/.gemini-cooperation/mcp-hub.json，热生效免重连）">↻</button>
              </div>
            </div>
            <div class="mcp-flat-hint">导入本机来源：Antigravity / Claude Desktop / Cursor / Codex 配置。添加后无需重连，在 Gemini 对话中直接提服务名或相关能力即可自动按需调用。</div>
            <div id="mcpHubServersList" class="mcp-flat-list">
              <div class="mcp-flat-empty">展开后读取已配置的外部服务…</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <!-- 2. 执行过程（独立分组） -->
    <div class="mcp-section-eyebrow" style="margin-top:12px;">执行过程</div>
    <div class="mcp-group">
      <details class="settings-advanced-details mcp-fold mcp-run-card" id="mcpFoldTools">
        <summary class="settings-advanced-summary mcp-run-head">
          <div class="mcp-status-strip-main">
            <span class="mcp-exec-label">运行状态 · MCP 执行过程</span>
            <span id="hudStatusDot" class="hud-dot"></span>
            <span id="hudTickerText" class="hud-ticker-text">MCP 工具空闲</span>
          </div>
          <span style="display:flex; align-items:center; gap:8px; margin-left:auto; flex-shrink:0;">
            <span id="mcpToolsCountMeta" class="card-meta" style="white-space:nowrap;font-variant-numeric:tabular-nums;">近 5 分钟 · 0 条</span>
            <button id="btnOpenAuditModal" class="btn xs" type="button" title="查看 AI 调用工具的完整记录">审计台</button>
          </span>
        </summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="card-meta" style="margin-bottom:4px;">什么时候看：想知道 AI 刚刚在这台 Mac 上做了什么、是谁调用的，看这里的实时记录。</div>
          <div id="hudDrawerTools" class="mcp-tools-list"></div>
        </div>
      </details>
    </div>

    <!-- 3. 服务与安全配置（工具与能力 + 网络连接 + 写入安全锁） -->
    <div class="mcp-section-eyebrow" style="margin-top:14px;">服务与安全配置</div>
    <div class="mcp-group">
      <details class="settings-advanced-details mcp-fold" id="mcpFoldToolsAbility">
        <summary class="settings-advanced-summary"><span class="mcp-row-title">工具与能力</span><span id="toolProfileSummaryMeta" class="card-meta mcp-row-meta">模型按需选组 · 工具加载中</span><span id="mcpCatalogCountMeta" class="card-meta mcp-row-meta"></span></summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="mcp-subcard">
            <div class="mcp-groups-overview">
              <div class="card-meta" style="margin-bottom:8px;">远程模式默认冻结 15 核心门面工具以省 Token 并锁死授权；其余工具与外部 MCP 均通过 <code>do_all_process</code> / <code>invoke_tool</code> 按需调用。点击下方分组卡片可仅展示对应工具。</div>
              <div id="mcpScenarioGroupsRoot" class="mcp-scenario-groups"></div>
            </div>
            <div class="mcp-subsection-title">全部工具目录</div>
            <div id="mcpToolCatalogRoot"><div class="card-meta">正在读取已注册 MCP 工具分类…</div></div>
          </div>
        </div>
      </details>
      <details class="settings-advanced-details mcp-fold" id="mcpFoldTunnel">
        <summary class="settings-advanced-summary"><span class="mcp-row-title">网络连接</span><span id="mcpTunnelSummaryMeta" class="card-meta mcp-row-meta">检测中…</span></summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="mcp-subcard">
            <div class="card-meta" style="margin-bottom:8px;">第一次接入或换域名时选隧道；状态条「公网隧道」连通后通常无需再改。</div>
            <div id="tunnelSelectorRoot"><div class="card-meta">切换到 MCP 标签时自动检测隧道状态…</div></div>
          </div>
        </div>
      </details>
      <details class="settings-advanced-details mcp-fold" id="mcpFoldPin">
        <summary class="settings-advanced-summary"><span class="mcp-row-title">写入安全锁</span><span id="mcpPinSummaryMeta" class="card-meta mcp-row-meta">首次写入需 PIN</span></summary>
        <div class="settings-advanced-body mcp-fold-inner">
          <div class="mcp-subcard">
            <div class="card-meta" style="margin-bottom:8px;">AI 首次修改文件或执行命令时需在本机输入 PIN 确认，防误操作。</div>
            <div id="pinGateSettingsRoot"><div class="card-meta">读取 PIN 门禁配置…</div></div>
          </div>
        </div>
      </details>
    </div>
  </section>
</main>

<!-- PROMPT DIALOG -->
<dialog id="promptDialog">
  <form id="promptForm" method="dialog">
    <h3 id="promptDialogTitle" style="margin:0 0 12px;">新建提示词</h3>
    <input type="hidden" id="pfId" />
    <div class="field"><label>标题 *</label><input id="pfTitle" type="text" required /></div>
    <div class="field"><label>分类</label><input id="pfCategory" type="text" value="通用" /></div>
    <div class="field"><label>标签（逗号分隔）</label><input id="pfTags" type="text" placeholder="代码审查, 架构" /></div>
    <div class="field">
      <label>提示词内容 *（可用 <code>{{变量名}}</code> 或 <code>{{变量名:默认值}}</code> 定义填空变量）</label>
      <textarea id="pfContent" rows="6" required></textarea>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('promptDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>
</dialog>

<!-- PROMPT VARIABLE FILL DIALOG -->
<dialog id="varDialog">
  <form id="varForm" method="dialog">
    <h3 id="varDialogTitle" style="margin:0 0 10px;">填充模板变量</h3>
    <div id="varFields"></div>
    <details style="margin-bottom:10px;">
      <summary class="card-meta" style="cursor:pointer; user-select:none; margin-bottom:6px;">预览</summary>
      <textarea id="varPreview" rows="5" readonly style="opacity:0.92; width:100%;"></textarea>
    </details>
    <div style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap;">
      <button type="button" class="btn" onclick="document.getElementById('varDialog').close()">取消</button>
      <button type="button" id="btnVarFillClip" class="btn" title="读取 macOS 剪贴板填入第一个变量">从剪贴板填入</button>
      <button type="button" id="btnCopyRawTemplate" class="btn">直接复制原模板</button>
      <button type="button" id="btnVarPushQueue" class="btn ok">填充并推入队列</button>
      <button type="submit" class="btn primary">填充并复制</button>
    </div>
  </form>
</dialog>

<!-- FOLDER DIALOG -->
<dialog id="folderDialog">
  <form id="folderForm" method="dialog">
    <h3 id="folderDialogTitle" style="margin:0 0 12px;">新建文件夹</h3>
    <input type="hidden" id="ffId" />
    <div class="field"><label>文件夹名称 *</label><input id="ffName" type="text" required /></div>
    <div class="field">
      <label>上级文件夹（留空为顶级文件夹）</label>
      <select id="ffParent"></select>
    </div>
    <div class="field">
      <label>绑定本地工作区路径（Folder-as-Project，可选）</label>
      <div style="display:flex;gap:6px;">
        <input id="ffWorkspacePath" type="text" list="wsRecentDatalist" placeholder="~/Projects/my-app" style="flex:1;" />
        <button id="btnPickFolderWorkspace" type="button" class="btn xs">选择…</button>
      </div>
      <datalist id="wsRecentDatalist"></datalist>
    </div>
    <details style="margin-bottom:10px;">
      <summary class="card-meta" style="cursor:pointer;user-select:none;margin-bottom:6px;">项目规则与系统指令（展开编辑）</summary>
      <textarea id="ffProjectRules" rows="4" style="width:100%;" placeholder="技术栈、代码规范、禁用项等…"></textarea>
    </details>
    <div class="field" style="margin-bottom:12px;">
      <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
        <input id="ffAutoHandoff" type="checkbox" checked /> 激活项目时自动注入项目规则与 HANDOFF.md 摘要
      </label>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('folderDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>
</dialog>

<!-- CONVERSATION DIALOG -->
<dialog id="convDialog">
  <form id="convForm" method="dialog">
    <h3 id="convDialogTitle" style="margin:0 0 12px;">记录 / 编辑会话</h3>
    <input type="hidden" id="cfId" />
    <div class="field"><label>会话标题 *</label><input id="cfTitle" type="text" required /></div>
    <div class="field">
      <label>Gemini 会话链接或 ID（直接粘贴完整网页链接或 googlegemini:// 将自动提取 ID）</label>
      <input id="cfGeminiId" type="text" placeholder="粘贴完整链接或纯 ID..." />
    </div>
    <div class="field">
      <label>所属文件夹</label>
      <input id="cfFolder" type="text" list="folderDatalist" placeholder="选择已有文件夹或输入新名称" />
      <datalist id="folderDatalist"></datalist>
    </div>
    <div class="field"><label>标签（逗号分隔）</label><input id="cfTags" type="text" placeholder="工作, 方案设计" /></div>
    <div class="field"><label>备注 / 摘要</label><textarea id="cfSummary" rows="3"></textarea></div>
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <label style="font-size:12px;"><input id="cfStarred" type="checkbox" /> 标星置顶</label>
      <div style="display:flex; gap:8px;">
        <button type="button" class="btn" onclick="document.getElementById('convDialog').close()">取消</button>
        <button type="submit" class="btn primary">保存</button>
      </div>
    </div>
  </form>
</dialog>

<!-- MULTI-ACCOUNT QUOTA MANAGER DIALOG -->
<dialog id="quotaAccountDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">多账号管理</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('quotaAccountDialog').close()">完成</button>
  </div>
  <div class="card-meta" style="margin-bottom:8px;">此处可添加或切换 Google 账号档案以查看各自额度快照；切换实时登录账号请在 Antigravity / Gemini.app 内操作。</div>
  <div id="quotaMgrList" class="quota-mgr-list"></div>
  <form id="quotaAccountForm" method="dialog" style="border-top:1px solid var(--border); padding-top:10px;">
    <div style="font-size:12px; font-weight:600; margin-bottom:8px;">添加 / 更新账号档案</div>
    <div class="field">
      <label>Google 邮箱 *</label>
      <input id="qafEmail" type="email" placeholder="如 alt@gmail.com" required />
    </div>
    <div class="field">
      <label>备注别名（可选）</label>
      <input id="qafLabel" type="text" placeholder="如 主号 / Ultra 副号 / 公司号" />
    </div>
    <div class="field">
      <label>订阅方案</label>
      <select id="qafTier">
        <option value="auto">自动识别</option>
        <option value="pro">Google AI Pro</option>
        <option value="ultra">Google AI Ultra</option>
        <option value="free">Google AI Free</option>
      </select>
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qafSwitch" type="checkbox" checked /> 保存后立即切换查看</label>
      <button type="submit" class="btn primary">保存账号</button>
    </div>
  </form>
</dialog>

<!-- DEEPSEEK API KEY CONFIG DIALOG (DECOUPLED) -->
<dialog id="deepseekKeyDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">配置 DeepSeek 官方 API Key</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('deepseekKeyDialog').close()">完成</button>
  </div>
  <form id="deepseekKeyForm" method="dialog">
    <div class="card-meta" style="margin-bottom:10px;">仅写入本地 secrets.env（权限 0600），用于同步 DeepSeek 官方余额与花费账本。</div>
    <div class="field">
      <label>DEEPSEEK_API_KEY</label>
      <input id="qcfDeepseekKey" type="password" autocomplete="off" placeholder="sk-..." />
    </div>
    <div class="field">
      <label>DEEPSEEK_BASE_URL</label>
      <input id="qcfDeepseekUrl" type="text" placeholder="https://api.deepseek.com" />
    </div>
    <div class="field" style="margin-bottom:12px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qcfClearDeepseekKey" type="checkbox" /> 清除已保存的 DEEPSEEK_API_KEY</label>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('deepseekKeyDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存 Key</button>
    </div>
  </form>
</dialog>

<!-- GCP / GEMINI CREDITS BUDGET DIALOG (DECOUPLED) -->
<dialog id="gcpBudgetDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">Google Cloud / Gemini 赠金校准</h3>
    <a class="btn xs" href="https://aistudio.google.com/billing" target="_blank" rel="noopener" style="text-decoration:none;">去账单页 ↗</a>
  </div>
  <form id="gcpBudgetForm" method="dialog">
    <div class="card-meta" style="margin-bottom:10px;">Google 赠金余量不支持纯 API Key 直接读取；支持已登录 gcloud 同步结算账户，或手动录入赠金总额与已用金额（USD）。</div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
      <div class="field">
        <label>赠金 / 预算总额 ($)</label>
        <input id="qcfGcpBudget" type="number" min="0" step="0.01" placeholder="如 10 / 40 / 300" />
      </div>
      <div class="field">
        <label>已用金额 ($)</label>
        <input id="qcfGcpUsed" type="number" min="0" step="0.01" placeholder="0" />
      </div>
    </div>
    <div class="field" style="margin-bottom:12px;">
      <label>结算账户 ID（可选，配合 gcloud 同步）</label>
      <input id="qcfGcpBillingId" type="text" autocomplete="off" placeholder="如 01ABCD-234567-89EFGH（留空自动识别）" />
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
      <button id="btnDialogSyncGcp" type="button" class="btn">同步结算账户</button>
      <span style="display:flex; gap:8px;">
        <button type="button" class="btn" onclick="document.getElementById('gcpBudgetDialog').close()">取消</button>
        <button type="submit" class="btn primary">保存校准</button>
      </span>
    </div>
  </form>
</dialog>

<!-- AI STUDIO API KEY & SPEND DIALOG -->
<dialog id="aiStudioConfigDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">Google AI Studio 用量与 Key</h3>
    <a class="btn xs" href="https://aistudio.google.com/usage" target="_blank" rel="noopener" style="text-decoration:none;">去用量页 ↗</a>
  </div>
  <form id="aiStudioConfigForm" method="dialog">
    <div id="aiStudioKeyStatusHint" class="card-meta" style="margin-bottom:10px;"></div>
    <div class="field">
      <label>Gemini / AI Studio API Key（留空自动复用本机 gemini-api 钥匙串）</label>
      <input id="qcfAiStudioKey" type="password" autocomplete="off" placeholder="AQ.... 或 AIza..." />
    </div>
    <div class="field">
      <label>GCP Project ID（可选 · 配合已登录 gcloud 拉取真实请求次数）</label>
      <input id="qcfGcpProjectId" type="text" autocomplete="off" placeholder="如 my-gemini-project" />
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
      <div class="field">
        <label>月度支出预算 ($，可选)</label>
        <input id="qcfAiStudioMonthlyUsd" type="number" min="0" step="0.01" placeholder="如 20 / 50" />
      </div>
      <div class="field">
        <label>本月已用支出 ($，可选)</label>
        <input id="qcfAiStudioUsedUsd" type="number" min="0" step="0.01" placeholder="0" />
      </div>
    </div>
    <div class="field" style="margin-bottom:12px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qcfClearAiStudioKey" type="checkbox" /> 清除本软件独立保存的 Gemini API Key</label>
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
      <button id="btnDialogProbeAiStudio" type="button" class="btn">0-Token 探测</button>
      <span style="display:flex; gap:8px;">
        <button type="button" class="btn" onclick="document.getElementById('aiStudioConfigDialog').close()">取消</button>
        <button type="submit" class="btn primary">保存</button>
      </span>
    </div>
  </form>
</dialog>

<!-- ENTITLEMENT MANUAL CALIBRATION DIALOG -->
<dialog id="entitlementCalibrateDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px;">
    <h3 id="entCalTitle" style="margin:0;">手动校准余量</h3>
    <a id="entCalUrl" class="btn xs" href="#" target="_blank" rel="noopener" style="text-decoration:none;display:none;">去官网查看 ↗</a>
  </div>
  <form id="entitlementCalibrateForm" method="dialog">
    <input id="entCalKey" type="hidden" />
    <input id="entCalPeriod" type="hidden" />
    <input id="entCalAccountId" type="hidden" />
    <div id="entCalDesc" class="card-meta" style="margin-bottom:10px;"></div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
      <div class="field">
        <label id="entCalRemLabel">当前剩余</label>
        <input id="entCalRemaining" type="number" min="0" step="0.01" placeholder="直接填官网显示的剩余值" />
      </div>
      <div class="field">
        <label id="entCalUsedLabel">已用</label>
        <input id="entCalUsed" type="number" min="0" step="0.01" placeholder="或填已用值（自动换算）" />
      </div>
    </div>
    <div class="field" style="margin-bottom:8px;">
      <label id="entCalCapLabel">周期总额 / 上限</label>
      <input id="entCalCap" type="number" min="0" step="0.01" />
    </div>
    <div id="entCalResetRow" class="field" style="margin-bottom:12px;">
      <label for="entCalResetText">重置时间（可选，填官网显示的账单日重置时间）</label>
      <input id="entCalResetText" type="text" maxlength="80" placeholder="例如：重置时间：12月27日 00:16" />
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
      <button id="btnEntCalClear" type="button" class="btn danger">清除校准</button>
      <span style="display:flex; gap:8px;">
        <button type="button" class="btn" onclick="document.getElementById('entitlementCalibrateDialog').close()">取消</button>
        <button type="submit" class="btn primary">保存校准</button>
      </span>
    </div>
  </form>
</dialog>

<!-- FEEDBACK / PROBLEM REPORT DIALOG -->
<dialog id="feedbackDialog" aria-labelledby="feedbackDialogTitle">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 id="feedbackDialogTitle" style="margin:0;">反馈 / 报告问题</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('feedbackDialog').close()">关闭</button>
  </div>
  <div class="field">
    <label for="feedbackDescInput">问题描述（发生了什么、期望是什么、如何复现）</label>
    <textarea id="feedbackDescInput" rows="4" maxlength="4000" placeholder="例如：队列页输入 @ 后列表文字发糊，看不清会话名…" style="width:100%; resize:vertical; line-height:1.55;"></textarea>
  </div>
  <div class="field">
    <label for="feedbackPreviewInput">报告预览（已脱敏，可直接编辑；含版本 / 系统 / 最近事件）</label>
    <textarea id="feedbackPreviewInput" rows="12" spellcheck="false" style="width:100%; resize:vertical; line-height:1.5; font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px;"></textarea>
  </div>
  <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
    <span id="feedbackPreviewHint" class="card-meta">填写描述后预览会自动更新；手动改过预览则以预览为准。</span>
    <span style="display:flex; gap:8px; flex-wrap:wrap;">
      <button id="btnFeedbackRegen" type="button" class="btn">重新生成预览</button>
      <button id="btnFeedbackCopy" type="button" class="btn">复制报告</button>
      <button id="btnFeedbackOpenGithub" type="button" class="btn primary">前往 GitHub 提交工单 ↗</button>
    </span>
  </div>
</dialog>

<!-- SYNC / IMPORT / SETTINGS DIALOG (LEFT SIDEBAR + RIGHT PANE) -->
<dialog id="syncDialog" class="sheet-dialog settings-split-dialog">
  <div class="dialog-sticky-head">
    <h3 style="margin:0;">设置与同步</h3>
    <button type="button" class="btn xs primary" onclick="document.getElementById('syncDialog').close()">完成</button>
  </div>
  <div class="settings-split-shell">
    <nav class="settings-sidebar" role="tablist" aria-label="设置分类">
      <button type="button" class="settings-nav-item active" data-settings-tab="general" role="tab" aria-selected="true">通用与外观</button>
      <button type="button" class="settings-nav-item" data-settings-tab="notify" role="tab" aria-selected="false">通知与提醒</button>
      <button type="button" class="settings-nav-item" data-settings-tab="features" role="tab" aria-selected="false">功能与自动化</button>
      <button type="button" class="settings-nav-item" data-settings-tab="backup" role="tab" aria-selected="false">备份与数据</button>
      <button type="button" class="settings-nav-item" data-settings-tab="about" role="tab" aria-selected="false">关于与更新</button>
    </nav>
    <div class="settings-pane-scroll">
      <div id="syncStatusLine" class="card-meta" style="display:none;padding:2px 4px 10px;">
        <span id="syncLiveAlert" style="display:none;"><span id="syncLiveDot" class="dot"></span> <span id="syncLiveStatusVal">连接中断，正在重连…</span></span>
        <span id="syncCloudLine" style="display:none;"><span id="syncCloudStatusVal"></span> · <span id="syncStatusText"></span></span>
      </div>

      <!-- TAB 1: GENERAL & APPEARANCE -->
      <section class="settings-pane active" data-settings-pane="general" role="tabpanel">
        <div id="settingsNativeDesktopSection" style="display:none;">
          <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
            <span>窗口与系统</span>
            <span id="settingsNativeServerBadge" class="tag-quiet">协作 + Mac MCP</span>
          </div>
          <div class="settings-group">
            <div class="settings-row">
              <div class="settings-row-info">
                <div class="settings-row-label">窗口始终置顶</div>
                <div class="settings-row-desc">让协作浮窗保持在其他应用窗口上方，方便边写边发。</div>
              </div>
              <div class="settings-row-actions">
                <label class="hig-switch" aria-label="窗口始终置顶">
                  <input id="chkNativePinOnTop" type="checkbox" />
                  <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
                </label>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-info">
                <div class="settings-row-label">在 Dock 中显示图标</div>
                <div class="settings-row-desc">关闭时仅常驻顶部菜单栏，界面更简洁。</div>
              </div>
              <div class="settings-row-actions">
                <label class="hig-switch" aria-label="在 Dock 中显示图标">
                  <input id="chkNativeShowDock" type="checkbox" />
                  <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
                </label>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-info">
                <div class="settings-row-label">开机自动启动</div>
                <div class="settings-row-desc">登录 macOS 时自动在后台启动菜单栏服务。</div>
              </div>
              <div class="settings-row-actions">
                <label class="hig-switch" aria-label="开机自动启动">
                  <input id="chkNativeLaunchAtLogin" type="checkbox" />
                  <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
                </label>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-info">
                <div class="settings-row-label" style="display:inline-flex;align-items:center;gap:6px;">
                  <span>辅助功能权限</span>
                  <span id="settingsNativeAxBadge" class="tag-quiet">检测中…</span>
                </div>
                <div class="settings-row-desc">用于自动同步 Gemini 会话列表、读取官方额度与后台静默发送。</div>
              </div>
              <div class="settings-row-actions">
                <button id="btnSettingsOpenAx" class="btn xs" type="button">权限设置</button>
              </div>
            </div>
          </div>
        </div>

        <div class="settings-group-title">外观与视图</div>
        <div class="settings-group">
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">界面语言</div>
              <div class="settings-row-desc">在简体中文与 English 之间实时切换界面文案。</div>
            </div>
            <div class="settings-row-actions">
              <div class="style-seg" role="group" aria-label="界面语言">
                <button id="btnLangZh" class="style-seg-btn active" type="button">中文</button>
                <button id="btnLangEn" class="style-seg-btn" type="button">English</button>
              </div>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">美学风格</div>
              <div class="settings-row-desc">宋代美学与水墨风自由切换。</div>
            </div>
            <div class="settings-row-actions">
              <div class="style-seg" role="group" aria-label="美学风格选择">
                <button id="btnStyleSong" class="style-seg-btn" type="button">宋代美学</button>
                <button id="btnStyleInk" class="style-seg-btn" type="button">水墨风</button>
              </div>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">明暗外观</div>
              <div class="settings-row-desc" id="themeModeDesc">在浅色与深色之间切换。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnToggleTheme" class="btn" type="button" aria-label="切换明暗外观">切换明暗</button>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">背景意境画卷</div>
              <div class="settings-row-desc" id="ornamentDesc">深色模式下显示水墨 / 宋韵背景画卷。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnToggleMountain" class="btn" type="button">当前：已开启</button>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">列表密度</div>
              <div class="settings-row-desc">卡片模式或紧凑单行模式。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnToggleCompact" class="btn" type="button">切换为紧凑单行</button>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB 2: NOTIFICATIONS -->
      <section class="settings-pane" data-settings-pane="notify" role="tabpanel">
        <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
          <span>桌面通知</span>
          <span id="mcpNotifyStateBadge" class="tag-quiet">已开启 · 前台免打扰</span>
        </div>
        <div class="settings-group">
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">回复完成时弹出桌面通知（使用 App 图标）</div>
              <div class="settings-row-desc">Gemini 后台生成完毕时通过原生 App 图标推送系统横幅提醒。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="回复完成时弹出桌面通知">
                <input id="chkReplyNotifyEnabled" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">Gemini.app 已在前台时免打扰</div>
              <div class="settings-row-desc">当前正在查看 Gemini.app 窗口时静默跳过横幅提醒。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" id="wrapReplyNotifySkipFront" aria-label="Gemini.app 已在前台时免打扰">
                <input id="chkReplyNotifySkipFront" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">长会话切换提醒（省 Token 防膨胀）</div>
              <div class="settings-row-desc">单会话达到设定轮数时轻提示，支持一键压缩交接并新开会话；修改轮数后按 <kbd class="settings-kbd">Enter</kbd> 保存。</div>
            </div>
            <div class="settings-row-actions" style="gap:8px;flex-wrap:wrap;justify-content:flex-end;">
              <label class="settings-inline-num" title="触发提醒的对话轮数（默认 20，修改后按 Enter 保存）">
                <span>轮数</span>
                <input id="inpLongSessionTurns" class="quota-alert-pct-input" type="number" min="5" max="200" step="1" value="20" aria-label="长会话提醒轮数阈值" />
                <span>轮</span>
                <kbd class="settings-kbd settings-inline-kbd" aria-hidden="true">↵</kbd>
              </label>
              <label class="hig-switch" aria-label="长会话切换提醒">
                <input id="chkLongSessionRemindEnabled" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">通知通路检测</div>
              <div class="settings-row-desc">默认走原生 App 图标通知，低额度告警请在下方「用量告警」统一配置。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnTestReplyNotify" class="btn xs" type="button">测试通知</button>
            </div>
          </div>
        </div>

        <div id="settingsQuotaAlertsSection" style="margin-top:14px;">
          <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
            <span>用量告警</span>
            <span id="quotaAlertSettingsStatus" class="tag-quiet">读取中…</span>
          </div>
          <div class="settings-group">
            <div id="quotaAlertsSettingsRoot" style="padding:10px 12px;">
              <div class="card-meta">正在读取用量告警配置…</div>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB 3: FEATURES & AUTOMATION -->
      <section class="settings-pane" data-settings-pane="features" role="tabpanel">
        <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
          <span>可选功能</span>
          <span id="mcpFeatureStateBadge" class="tag-quiet">已关闭</span>
        </div>
        <div class="settings-group">
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">任务队列</div>
              <div class="settings-row-desc">在「队列」标签给 Gemini.app 排队派发多条任务；不用可关，关后隐藏该标签。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="任务队列">
                <input id="chkQueueEnabled" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row has-visible-sub" id="rowNewsEnabled">
            <div class="settings-row-info">
              <div class="settings-row-label">资讯热点</div>
              <div class="settings-row-desc">在「热点」标签看今日 AI 精华与大厂动态；不用可关，关后隐藏该标签、不再抓取。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="资讯热点">
                <input id="chkNewsEnabled" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row settings-sub-row" id="rowNewsExtraSources">
            <div class="settings-row-info">
              <div class="settings-row-label">GitHub 与开发者论坛</div>
              <div class="settings-row-desc">默认关闭以减少噪音；开启后在「热点」中显示 GitHub 仓库与开发者论坛标签。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="GitHub 与开发者论坛">
                <input id="chkNewsExtraSources" type="checkbox" />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">远程服务器</div>
              <div class="settings-row-desc">在「更多 → 服务器」监控远程 SSH 服务器状态；不用可关，关后隐藏该标签。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="远程服务器">
                <input id="chkHostsEnabled" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">自动发现本机已登录账号</div>
              <div class="settings-row-desc">打开额度页或点击「扫描本机」时，读取 Codex / Claude / Gemini / OpenCode 本地登录文件以发现账号并查额度，绝不展示或上传密钥。</div>
            </div>
            <div class="settings-row-actions" style="display:flex;align-items:center;gap:8px;">
              <button type="button" class="btn xs ghost" id="btnResetIgnoredAccounts" style="display:none;">恢复已忽略</button>
              <label class="hig-switch" aria-label="自动发现本机已登录账号">
                <input id="chkAutoDiscoverAccounts" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row" id="settingsUnifiedBalancesSection" style="flex-direction:column;align-items:stretch;gap:6px;">
            <div class="settings-row-info">
              <div class="settings-row-label">按量余额（与额度页同源，只读）</div>
              <div class="settings-row-desc">直接读取额度页同一条余额记录，不另算、不手填；查不到则明说。</div>
            </div>
            <div id="settingsUnifiedBalancesList" class="card-meta">正在读取余额…</div>
          </div>
          <div class="settings-row" id="settingsUnofficialChannelsSection" style="flex-direction:column;align-items:stretch;gap:8px;">
            <div class="settings-row-info">
              <div class="settings-row-label">非官方通道开关</div>
              <div class="settings-row-desc">使用厂商未公开接口，可能随时失效；你的登录只在本机使用，不上传。</div>
            </div>
            <div id="settingsUnofficialChannelsList" class="card-meta">正在加载通道开关…</div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">启用 Mac MCP Server</div>
              <div class="settings-row-desc">让 AI 工具（Gemini、Muse 等）能操作这台 Mac：读写文件、跑命令。开启后显示「MCP」标签页。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnOpenMcpGuide" class="btn xs" type="button" title="把这台 Mac 接入 AI 工具的步骤，可一键复制提示词发给 AI 照着配">接入说明</button>
              <label class="hig-switch" aria-label="启用 Mac MCP Server 扩展">
                <input id="chkMcpFeatureEnabled" type="checkbox" />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">Gemini 网页版浏览器扩展</div>
              <div class="settings-row-desc">仅连接 gemini.google.com 与本机面板：支持队列直发网页版（文字/图片）与同步网页会话、后台全自动承接其他 AI 查资料、以及静默同步 Gemini 网页版 5h / 周额度。不安装也可使用本地 Gemini.app。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnSettingsWebExtGuide" class="btn xs" type="button" title="查看 Chrome 扩展安装步骤并一键打开扩展目录">安装引导</button>
            </div>
          </div>
        </div>

        <div class="settings-group-title">队列自动化</div>
        <div class="settings-group">
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">答完自动跑测试校验</div>
              <div class="settings-row-desc">识别到编码任务且有代码改动时，回复结束后自动运行项目校验命令，失败时自动排队修复。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="答完自动跑测试校验">
                <input id="chkAutoVerifyGate" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">自动写交接进度</div>
              <div class="settings-row-desc">任务完成且有代码改动时，自动把进度追加进交接文件，下次新会话接着做。</div>
            </div>
            <div class="settings-row-actions">
              <label class="hig-switch" aria-label="自动写交接进度">
                <input id="chkAutoWriteHandoff" type="checkbox" checked />
                <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB 5: BACKUP & DATA -->
      <section class="settings-pane" data-settings-pane="backup" role="tabpanel">
        <div class="settings-group-title">跨设备快照与备份（GitHub / Gitee）</div>
        <div class="settings-group">
          <div class="settings-row" style="flex-direction:column; align-items:stretch; gap:8px;">
            <div class="settings-row-info">
              <div class="settings-row-label">Git 仓库地址（GitHub / Gitee）</div>
              <div class="settings-row-desc">填写私有或公开 GitHub / Gitee 仓库地址（HTTPS / SSH），通过本机 git 自动推送或拉取 cooperation-snapshot.json。</div>
            </div>
            <input id="syncPathInput" type="text" placeholder="https://github.com/owner/repo.git 或 https://gitee.com/owner/repo.git" />
            <div class="settings-row-actions">
              <button id="btnSyncPush" class="btn primary" type="button">推送到 Git 仓库 (Push)</button>
              <button id="btnSyncPull" class="btn" type="button">从 Git 仓库拉取 (Pull)</button>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">JSON 全量备份</div>
              <div class="settings-row-desc">导出或导入提示词、文件夹与会话元数据（兼容 Voyager 格式）。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnExportJson" class="btn" type="button">导出 JSON</button>
              <label class="btn" style="display:inline-flex; align-items:center; gap:5px;">
                导入 JSON
                <input id="importJsonFile" type="file" accept=".json,application/json" style="display:none;" />
              </label>
            </div>
          </div>
        </div>

        <div class="settings-group-title">本地目录、索引与历史导入</div>
        <div class="settings-group">
          <div class="settings-row" style="flex-direction:column; align-items:stretch; gap:8px;">
            <div class="settings-row-info">
              <div class="settings-row-label">Markdown 默认导出目录</div>
              <div class="settings-row-desc">留空默认 ~/Documents/GeminiExports，可直接指向 Obsidian Vault。</div>
            </div>
            <div style="display:flex; gap:6px;">
              <input id="exportDirInput" type="text" class="grow" placeholder="~/Documents/ObsidianVault/Gemini" />
              <button id="btnSaveExportDir" class="btn primary" type="button">保存</button>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">Google Takeout 官方历史导入</div>
              <div class="settings-row-desc">导入后就能全文搜索这些历史对话。</div>
            </div>
            <div class="settings-row-actions">
              <label class="btn" style="display:inline-flex; align-items:center; gap:5px;">
                选择文件导入
                <input id="importTakeoutFile" type="file" accept=".json,.html,.htm" style="display:none;" />
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">维护与本地数据</div>
              <div class="settings-row-desc">搜不到旧会话时可重建搜索索引，或在 Finder 中打开本地数据文件夹。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnRebuildFts" class="btn" type="button">重建搜索索引</button>
              <button id="btnOpenDataDir" class="btn" type="button">打开数据目录</button>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB 6: ABOUT & UPDATES -->
      <section class="settings-pane" data-settings-pane="about" role="tabpanel">
        <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
          <span>应用更新与引导</span>
          <span id="appVersionBadge" class="tag-quiet"${(() => {
            const rt = getHotUpdateRuntimeInfo();
            const shellVer = rt.shell_version || getCurrentAppVersion();
            return ` title="当前版本 v${shellVer}">当前 v${shellVer}`;
          })()}</span>
        </div>
        <div class="settings-group">
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label" style="display:inline-flex;align-items:center;gap:6px;">
                <span>应用更新</span>
                <span id="settingsUpdateDot" class="update-blue-dot" style="display:none;" title="有新版本可更新" aria-label="有新版本可更新"></span>
              </div>
              <div class="settings-row-desc">热更新默认自动静默完成；发现新版安装包时自动亮灯提醒，点击即可原地更新。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnCheckAppUpdates" class="btn xs" type="button">检查更新</button>
            </div>
          </div>
          <div id="appUpdateStatusBanner" class="update-status-banner" style="display:none;">
            <div class="update-status-head">
              <span id="appUpdateStatusText">尚未检查更新</span>
            </div>
            <p id="appUpdateStatusNotes" class="update-status-notes" style="display:none;"></p>
          </div>
          <div class="settings-row">
            <div class="settings-row-info">
              <div class="settings-row-label">首次启动引导弹窗预览</div>
              <div class="settings-row-desc">查看或重新核对「概览」「辅助功能」「额度通道」「通知与合规」「接入 AI 工具」五步。</div>
            </div>
            <div class="settings-row-actions">
              <button id="btnReopenOnboarding" class="btn xs" type="button">预览引导弹窗</button>
              <button id="btnFeedbackReport" class="btn xs" type="button">反馈/报告问题</button>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</dialog>

<!-- PLAN.MD IMPORT DIALOG -->
<dialog id="planImportDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 style="margin:0;">从 PLAN.md 导入队列任务</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('planImportDialog').close()">关闭</button>
  </div>
  <div id="planImportPath" class="card-meta" style="margin-bottom:8px;font-family:ui-monospace,monospace;"></div>
  <div id="planImportList" style="max-height:280px;overflow:auto;border:1px solid var(--border);border-radius:10px;margin-bottom:12px;"></div>
  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" class="btn" onclick="document.getElementById('planImportDialog').close()">取消</button>
    <button type="button" id="btnConfirmPlanImport" class="btn primary">导入选中到队列</button>
  </div>
</dialog>

<!-- HANDOFF DIALOG -->
<dialog id="handoffDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 style="margin:0;">交给其他 AI 继续（写入交接进度）</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('handoffDialog').close()">关闭</button>
  </div>
  <div class="field">
    <label>目标执行引擎</label>
    <select id="handoffEngineSelect">
      <option value="desktop">Antigravity Desktop（推荐 · 可视化接管）</option>
      <option value="cli">Antigravity CLI (agy)（兜底 · 无头执行）</option>
      <option value="copy">仅写 HANDOFF.md 并复制交接指令给 Claude Code / Codex</option>
    </select>
  </div>
  <div class="field">
    <label>交接补充任务指令（可选）</label>
    <input id="handoffPromptInput" type="text" placeholder="默认：先读 HANDOFF.md 并继续完成 Next Steps 后验证" />
  </div>
  <div class="field">
    <label>即将写入的 HANDOFF.md 预览（可微调）</label>
    <textarea id="handoffMdInput" rows="8" style="font-family:ui-monospace,monospace;font-size:11.5px;"></textarea>
  </div>
  <div id="handoffStatusBox" class="card-meta" style="margin-bottom:10px;"></div>
  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" class="btn" onclick="document.getElementById('handoffDialog').close()">取消</button>
    <button type="button" id="btnExecuteHandoff" class="btn primary">确认写入 HANDOFF 并移交</button>
  </div>
</dialog>

<!-- MCP ENABLE REMINDER & AI PROMPTS DIALOG -->
<dialog id="mcpEnableGuideDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 id="mcpGuideDialogTitle" style="margin:0;">开启 Mac MCP 扩展能力 · 使用须知</h3>
    <button type="button" id="btnCloseMcpGuideTop" class="btn xs">关闭</button>
  </div>

  <div class="mcp-guide-notices">
    <div class="mcp-guide-notice">
      <div class="mcp-guide-notice-title">三步接入（和引导弹窗第 5 步一致）</div>
      <div>① 打开本页开关开启 MCP；② 到顶部「MCP」标签页选一个公网隧道域名（推荐 ngrok 固定域名），状态条两个绿点即就绪；③ 复制下方提示词发给你的 AI 工具照着配，它连接时在授权页填本机审批密码（<code>~/.gemini/mac-mcp-secrets.json</code> 里的 <code>approvalPassword</code>，不要发给任何人）。</div>
    </div>
    <div class="mcp-guide-notice warn">
      <div class="mcp-guide-notice-title">注意：Gemini 桌面端要在「任务」模式里用</div>
      <div>本地 Gemini 只有「任务」模式才会调用这台 Mac 的文件/命令工具，普通「对话」模式不会触发。AI 第一次改文件或跑命令要输本机 PIN 确认，不对劲可在「MCP」标签页点「急停」。</div>
    </div>
  </div>

  <div class="settings-group-title" style="margin-bottom:6px;">可直接复制发给 AI 的配置与排查提示词</div>
  <div id="mcpGuidePromptsList" class="mcp-guide-prompts"></div>

  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" id="btnCancelMcpEnable" class="btn">暂不开启</button>
    <button type="button" id="btnConfirmMcpEnable" class="btn primary">确认开启 MCP 能力</button>
  </div>
</dialog>

<!-- FIRST-LAUNCH ONBOARDING WIZARD DIALOG (5 STEPS) -->
<dialog id="onboardingDialog" aria-labelledby="onbDialogTitle">
  <div class="onb-header">
    <div>
      <h3 id="onbDialogTitle" style="margin:0;">欢迎使用 Gemini Cooperation</h3>
      <p class="onb-subtitle">5 步完成初始配置，了解权限、额度双通道、接入 AI 工具与安全规范</p>
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
      <button type="button" id="btnOnbSkipTop" class="btn xs">稍后配置</button>
      <button type="button" id="btnOnbCloseTop" class="btn xs" aria-label="关闭弹窗" style="display:none;">✕</button>
    </div>
  </div>

  <div class="onb-stepper" role="tablist" aria-label="引导步骤">
    <button type="button" class="onb-step-pill active" data-onb-step="1" role="tab">
      <span class="onb-step-num"><span>1</span></span>
      <span>概览</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="2" role="tab">
      <span class="onb-step-num"><span>2</span></span>
      <span>辅助功能</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="3" role="tab">
      <span class="onb-step-num"><span>3</span></span>
      <span>额度通道</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="4" role="tab">
      <span class="onb-step-num"><span>4</span></span>
      <span>通知合规</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="5" role="tab">
      <span class="onb-step-num"><span>5</span></span>
      <span>接入 AI</span>
    </button>
  </div>

  <div class="onb-body" id="onbScrollBody">
  <!-- Step 1: Welcome & Quick Overview -->
  <div class="onb-panel active" data-onb-panel="1">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">本地协作引擎已就绪</span>
        <span id="onbEngineBadge" class="onb-perm-badge ok"><span class="ink-dot ok"></span><span>v${getCurrentAppVersion()}</span></span>
      </div>
      <div class="onb-card-desc">所有提示词、会话归档与额度快照均保存在本机 <code>~/.gemini-cooperation/</code>，默认采用纯净协作模式运行（零公网暴露）。如需 Mac MCP 扩展，可随时在「设置」中开启。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">你将得到什么（预览）</div>
      <div class="onb-card-desc">「额度」页实时显示 Gemini 各模型剩余量并在低余量时主动推送提醒；「队列」页把提示词排队发送给 Gemini 并在后台按上下文静默衔接进度。先随便逛逛也行，权限用到时再开，不授权不影响浏览与本地数据。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">常用全局快捷键</div>
      <div class="onb-shortcuts-grid">
        <div class="onb-shortcut-item"><span>显示 / 隐藏浮窗</span><kbd>⌘⇧G</kbd></div>
        <div class="onb-shortcut-item"><span>引用选中追问</span><kbd>⌘⇧R</kbd></div>
        <div class="onb-shortcut-item"><span>报错一键送修</span><kbd>⌘⇧E</kbd></div>
        <div class="onb-shortcut-item"><span>区域截图提问</span><kbd>⌘⇧S</kbd></div>
      </div>
    </div>
  </div>

  <!-- Step 2: Accessibility Permission -->
  <div class="onb-panel" data-onb-panel="2">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">辅助功能权限（推荐）</span>
        <span id="onbAxBadge" class="onb-perm-badge warn"><span class="ink-dot warn"></span><span>检测中…</span></span>
      </div>
      <div class="onb-card-desc">用于与 <strong>Gemini.app</strong> 联动自动切换会话、发送提示词队列、读取官方双周期额度以及全局选区引用。授权后切回本窗口将自动刷新状态。<br />不授权：仍可手动复制提示词到 Gemini 使用，但自动切换会话、队列发送与官方额度读取不可用，之后可在设置中随时开启。</div>
      <div class="onb-actions-row">
        <button type="button" id="btnOnbOpenAx" class="btn sm primary">去系统设置开启辅助功能</button>
        <button type="button" id="btnOnbRefreshAx" class="btn sm">重新检测</button>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">授权路径说明</div>
      <div class="onb-card-desc">打开「系统设置 → 隐私与安全性 → 辅助功能」，找到并打开 <strong>Gemini Cooperation</strong> 开关即可；若使用外部浏览器打开，该步骤可跳过。</div>
    </div>
  </div>

  <!-- Step 3: Gemini App Quota Channel A/B Guide -->
  <div class="onb-panel" data-onb-panel="3">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">Gemini App 额度 A/B 双通道（自动优先级：A → B）</span>
        <span class="onb-perm-badge ok"><span class="ink-dot ok"></span><span>自动切换</span></span>
      </div>
      <div class="onb-card-desc">系统优先采用 <strong>通道 A（Chrome 扩展）</strong>，通道 A 离线时自动回退至 <strong>通道 B（原生客户端最小化保活）</strong>，无需手动切换。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">通道 A（推荐 · Chrome 扩展自动同步）</span>
        <span id="onbExtBadge" class="onb-perm-badge warn"><span class="ink-dot warn"></span><span>未检测到扩展连接</span></span>
        <button type="button" class="btn xs" data-copy-ext-path>复制扩展路径</button>
      </div>
      <div class="onb-card-desc">
        1. Chrome 打开 <code>chrome://extensions/</code> 并开启右上角「开发者模式」；<br />
        2. 点击「加载已解压的扩展程序」，选择：<br />
        <code>/Applications/Gemini Cooperation.app/Contents/Resources/extensions/gemini-web-bridge</code>（源码运行则选项目内 <code>extensions/gemini-web-bridge</code>）；<br />
        3. 保持任意一个已登录 <code>gemini.google.com/app</code> 标签页即可自动同步。
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">通道 B（原生客户端后台只读）注意点</div>
      <div class="onb-card-desc">
        • <strong>最小化保活</strong>：首次读取会自动打开 <code>Gemini.app</code> 的「设置 → 用量限额」并立即最小化到程序坞，之后每 2 分钟及回复完成后静默更新；<br />
        • <strong>使用注意</strong>：需保持 <code>Gemini.app</code> 运行且开启辅助功能权限，请保留最小化的用量窗口（若手动关闭，后台将按需静默重建）；<br />
        • <strong>零注入安全</strong>：纯 macOS 无障碍只读读取，不修改二进制/内存，也不抓包或盗用 Cookie。
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-row">
        <div>
          <div class="onb-card-title">自动发现本机已登录账号</div>
          <div class="onb-card-desc">只读 Codex / Claude / OpenCode / Copilot / Kimi / Qwen / Cursor 等本机登录文件，仅提取账号标识、档位与查额度所需状态，绝不展示或上传密钥；之后可随时在「设置」中关闭。</div>
        </div>
        <label class="hig-switch" aria-label="开启自动发现本机已登录账号">
          <input id="chkOnbAutoDiscoverAccounts" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
  </div>

  <!-- Step 4: System Notifications, Update Preference & Compliance -->
  <div class="onb-panel" data-onb-panel="4">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">系统通知权限</span>
        <span id="onbNotifBadge" class="onb-perm-badge warn"><span class="ink-dot warn"></span><span>检测中…</span></span>
      </div>
      <div class="onb-card-desc">用于推送 <strong>Gemini 回复完成提醒</strong>（前台免打扰）以及你在「额度」Tab 中自选模型的<strong>低余量告警</strong>（默认使用原生 App 图标横幅）。<br />不授权：提醒只显示在 App 内横幅，锁屏/其他 App 前台时看不到；开启额度低余量推送时再授权也不迟。</div>
      <div class="onb-actions-row">
        <button type="button" id="btnOnbReqNotif" class="btn sm primary">授权系统通知</button>
        <button type="button" id="btnOnbOpenNotifSettings" class="btn sm">打开通知设置</button>
        <button type="button" id="btnOnbRefreshNotif" class="btn sm">刷新状态</button>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-row">
        <div>
          <div class="onb-card-title">自动检查应用更新</div>
          <div class="onb-card-desc">启动后每天自动检查新版本，有更新会提醒你一键升级。</div>
        </div>
        <label class="hig-switch" aria-label="开启自动检查应用更新">
          <input id="chkOnbAutoUpdate" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">合规与安全使用提示</div>
      <div class="onb-card-desc">
        本工具仅用于<strong>个人本地效率辅助</strong>（提示词队列、会话归档与额度观测）。请按正常人工节奏使用，<strong>切勿用于</strong>多账号批量刷量、无人值守高频并发抓取或将个人订阅账号二次转售/中转给第三方；所有本地数据仅保存在 <code>~/.gemini-cooperation/</code>，绝不上传第三方服务器。
      </div>
    </div>
  </div>

  <!-- Step 5: Connect AI tools via Mac MCP (optional) -->
  <div class="onb-panel" data-onb-panel="5">
    <div class="onb-card">
      <div class="onb-card-title">让 AI 工具操作这台 Mac（可选，不用可跳过）</div>
      <div class="onb-card-desc">开启后，Gemini、Muse、agy 等 AI 工具能在这台 Mac 上读写文件、跑命令、改代码。只在本机用不需要这步；想让外面的 AI 工具连进来，按下面三步配。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">三步接入</div>
      <div class="onb-card-desc">
        ① <strong>开启</strong>：设置 → 可选功能 → 打开「启用 Mac MCP Server」，顶部会出现「MCP」标签页；<br />
        ② <strong>选域名</strong>：到顶部「MCP」标签页的「网络连接」选一个隧道（推荐 ngrok 固定域名，重启不变），顶部状态条两个绿点即就绪；<br />
        ③ <strong>发提示词</strong>：点设置里开关旁的「接入说明」，复制提示词发给你的 AI 工具照着配。它来连接时会弹授权页，填本机审批密码即可（在 <code>~/.gemini/mac-mcp-secrets.json</code> 的 <code>approvalPassword</code>，固定不变，不要发给任何人）。
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">安全提醒</div>
      <div class="onb-card-desc">AI 第一次改文件或跑命令时要输本机 PIN 确认；「MCP」标签页能实时看到是谁调用了什么，不对劲可点「急停」。不用时在设置里关掉开关即可断开。</div>
    </div>
  </div>
  </div>

  <div class="onb-footer">
    <button type="button" id="btnOnbPrev" class="btn" style="visibility:hidden;">上一步</button>
    <div style="display:flex;align-items:center;gap:8px;">
      <button type="button" id="btnOnbNext" class="btn primary">下一步</button>
      <button type="button" id="btnOnbFinish" class="btn ok" style="display:none;">完成并开始使用</button>
    </div>
  </div>
</dialog>

<!-- IN-APP MCP AUDIT & SECURITY CONTROL MODAL -->
<dialog id="auditDialog" class="sheet-dialog audit-sheet-dialog" aria-labelledby="auditDialogTitle">
  <div class="dialog-sticky-head">
    <div style="display:flex;align-items:center;gap:8px;min-width:0;">
      <h3 id="auditDialogTitle" style="margin:0;">Mac MCP 审计台与安全控制</h3>
      <span id="auditModalCountPill" class="tag-quiet" style="font-variant-numeric:tabular-nums;">加载中…</span>
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
      <button type="button" id="btnAuditModalRefresh" class="btn xs">刷新</button>
      <button type="button" class="btn xs primary" onclick="document.getElementById('auditDialog').close()">完成</button>
    </div>
  </div>
  <div class="dialog-scroll-body">
    <div id="auditModalCtrlBar" class="audit-modal-ctrl-bar">
      <div class="audit-modal-ctrl-info">
        <span id="auditModalCtrlBadge" class="news-badge ok">正常运行中</span>
        <span id="auditModalCtrlDesc" class="card-meta">所有读写与执行工具正常放行。可随时暂停写入与执行（不断开 MCP 连接，只读工具仍可用）。</span>
      </div>
      <button type="button" id="btnAuditModalTogglePause" class="btn xs danger">暂停写入与执行</button>
    </div>
    <div class="audit-modal-controls">
      <div class="style-seg" role="tablist" aria-label="审计视图切换">
        <button type="button" class="style-seg-btn active" data-audit-tab="audit" role="tab">工具调用日志</button>
        <button type="button" class="style-seg-btn" data-audit-tab="snapshots" role="tab">文件自动快照</button>
        <button type="button" class="style-seg-btn" data-audit-tab="trace" role="tab">传输层诊断</button>
      </div>
      <input id="auditModalFilter" class="audit-modal-filter" type="search" placeholder="按工具名 / 路径 / RPC 方法过滤…" />
    </div>
    <div id="auditModalTraceBar" class="audit-modal-trace-bar" style="display:none;">
      <div class="audit-modal-trace-info">
        <div class="audit-modal-trace-head">
          <strong>记录传输层诊断日志</strong>
          <span id="auditTraceStateBadge" class="tag-quiet">已关闭</span>
        </div>
        <div class="card-meta">开启后实时记录 MCP 底层 HTTP / JSON-RPC 通信明细，用于排查断连、401/502 握手异常；日常建议关闭。</div>
      </div>
      <label class="hig-switch" aria-label="记录传输层诊断日志">
        <input id="chkAuditTraceEnabled" type="checkbox" />
        <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
      </label>
    </div>
    <div id="auditModalPathLabel" class="card-meta audit-modal-path">加载中…</div>
    <div id="auditModalContent" class="audit-modal-table-wrap">
      <div class="empty">正在加载审计数据…</div>
    </div>
  </div>
</dialog>

<button id="btnFloatRefreshQuota" class="quota-float-refresh" type="button" title="立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" aria-label="立即刷新全部额度" aria-hidden="true" tabindex="-1">
  <svg class="refresh-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
  <span class="btn-label">立即刷新</span>
</button>

<!-- CENTERED UPDATE / HOT-UPDATE RESULT MODAL (TOP LAYER, ABOVE SETTINGS DRAWER) -->
<dialog id="updateResultDialog" class="update-result-dialog" aria-labelledby="updateResultTitle">
  <div class="update-result-head">
    <span id="updateResultBadge" class="news-badge ok">检查更新</span>
    <h3 id="updateResultTitle" class="update-result-title">更新结果</h3>
    <button type="button" id="btnCloseUpdateResultTop" class="btn xs" aria-label="关闭弹窗">✕</button>
  </div>
  <div class="update-result-body">
    <div id="updateResultMsg" class="update-result-msg">正在检查更新…</div>
    <div id="updateResultMeta" class="update-result-meta" style="display:none;"></div>
    <div id="updateResultNotes" class="update-result-notes" style="display:none;"></div>
  </div>
  <div class="update-result-foot">
    <button type="button" id="btnUpdateResultRetry" class="btn xs" style="display:none;">重试</button>
    <button type="button" id="btnUpdateResultAction" class="btn xs primary" style="display:none;">前往下载 ↗</button>
    <button type="button" id="btnCloseUpdateResult" class="btn xs primary">知道了</button>
  </div>
</dialog>

<!-- EXTERNAL MCP ADD MODAL (Streamable HTTP / SSE / stdio) -->
<dialog id="mcpHubAddDialog" class="update-result-dialog" style="width:min(480px,92vw);" aria-labelledby="mcpHubAddTitle">
  <form id="mcpHubAddForm" method="dialog">
    <div class="update-result-head">
      <h3 id="mcpHubAddTitle" class="update-result-title">添加外部 MCP 服务</h3>
      <button type="button" id="btnCloseMcpHubAdd" class="btn xs" aria-label="关闭弹窗">✕</button>
    </div>
    <div class="update-result-body" style="display:flex;flex-direction:column;gap:10px;">
      <div class="style-seg" role="group" aria-label="传输方式" style="align-self:flex-start;">
        <button type="button" class="style-seg-btn active" data-hub-transport="streamable_http">Streamable HTTP</button>
        <button type="button" class="style-seg-btn" data-hub-transport="sse">SSE</button>
        <button type="button" class="style-seg-btn" data-hub-transport="stdio">stdio</button>
      </div>
      <label class="host-field">
        <span class="host-field-label">服务名称（可选，如 context7）</span>
        <input id="inpMcpHubName" type="text" placeholder="留空则按链接或命令自动命名" />
      </label>
      <div id="mcpHubHttpFields" style="display:flex;flex-direction:column;gap:10px;">
        <label class="host-field">
          <span class="host-field-label">服务地址 URL</span>
          <input id="inpMcpHubUrl" type="text" placeholder="https://mcp.example.com/mcp" />
        </label>
        <label class="host-field">
          <span class="host-field-label">Authorization 鉴权头（可选）</span>
          <input id="inpMcpHubAuth" type="text" placeholder="Bearer xxx 或 \${API_TOKEN}" />
        </label>
      </div>
      <div id="mcpHubStdioFields" style="display:none;flex-direction:column;gap:10px;">
        <label class="host-field">
          <span class="host-field-label">启动命令（Command）</span>
          <input id="inpMcpHubCmd" type="text" placeholder="例如：npx 或 uvx" />
        </label>
        <label class="host-field">
          <span class="host-field-label">命令参数（Args，空格分隔）</span>
          <input id="inpMcpHubArgs" type="text" placeholder="例如：-y @modelcontextprotocol/server-filesystem ~" />
        </label>
      </div>
      <div class="card-meta">添加后写入 <code>~/.gemini-cooperation/mcp-hub.json</code>，热生效免重连；在 Gemini 中直接描述需求或点名服务名即可按需调用。</div>
    </div>
    <div class="update-result-foot">
      <div style="flex:1;"></div>
      <button type="button" id="btnCancelMcpHubAdd" class="btn xs">取消</button>
      <button type="submit" id="btnMcpHubSaveHttp" class="btn xs primary">添加</button>
    </div>
  </form>
</dialog>

<!-- WEB EXTENSION INSTALL GUIDE MODAL -->
<dialog id="webExtGuideDialog" class="update-result-dialog" style="width:min(480px,92vw);" aria-labelledby="webExtGuideTitle">
  <div class="update-result-head">
    <h3 id="webExtGuideTitle" class="update-result-title">安装 Gemini Web 浏览器扩展</h3>
    <button type="button" id="btnCloseWebExtGuide" class="btn xs" aria-label="关闭弹窗">✕</button>
  </div>
  <div class="update-result-body" style="display:flex;flex-direction:column;gap:10px;font-size:13px;line-height:1.6;">
    <div>安装后可将网页版 Gemini 直连到本机协作面板，反向调研速度更快（不装也会自动走 Gemini.app 队列）。</div>
    <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;">
      <li>在 Chrome / Edge / Arc 地址栏打开 <code>chrome://extensions</code></li>
      <li>打开右上角的「开发者模式」开关</li>
      <li>点击左上角「加载已解压的扩展程序」，选择本项目的 <code>extensions/gemini-web-bridge</code> 目录</li>
      <li>打开 <code>gemini.google.com</code> 刷新一次页面，回到这里状态会自动变为「在线」</li>
    </ol>
  </div>
  <div class="update-result-foot">
    <button type="button" id="btnOpenWebExtDir" class="btn xs">在 Finder 打开插件目录</button>
    <button type="button" id="btnCopyChromeExtUrl" class="btn xs">复制 chrome://extensions</button>
    <div style="flex:1;"></div>
    <button type="button" id="btnDoneWebExtGuide" class="btn xs primary">知道了</button>
  </div>
</dialog>

<!-- REMOTE SSH HOST ADD/EDIT MODAL -->
<dialog id="hostModalDialog" class="update-result-dialog host-modal-dialog" aria-labelledby="hostModalTitle">
  <form id="hostModalForm" method="dialog">
    <div class="update-result-head">
      <h3 id="hostModalTitle" class="update-result-title">添加远程服务器</h3>
      <button type="button" id="btnCloseHostModal" class="btn xs" aria-label="关闭弹窗">✕</button>
    </div>
    <div class="update-result-body host-modal-body">
      <label class="host-field">
        <span class="host-field-label">服务器名称（可选）</span>
        <input id="hostNameInput" type="text" maxlength="60" placeholder="例如：Altare US-LAX" />
      </label>
      <label class="host-field">
        <span class="host-field-label">SSH 连接命令（直接使用本机密钥，无需粘贴私钥）</span>
        <input id="hostSshCmdInput" type="text" required spellcheck="false" autocomplete="off" placeholder="ssh -i ~/.ssh/id_ed25519 root@us-lax01.altare.global -p 26560" />
      </label>
      <div id="hostParsedPreview" class="host-parsed-preview" style="display:none;"></div>
      <label class="host-keepalive-opt">
        <input id="hostKeepaliveChk" type="checkbox" />
        <span>开启每日自动保活（每天 SSH 登录一次写入 keepalive.log，轻量真实活动，不刷量）</span>
      </label>
      <div id="hostTestResult" class="host-test-result" style="display:none;"></div>
    </div>
    <div class="update-result-foot">
      <button type="button" id="btnTestHostConn" class="btn xs">测试连接</button>
      <div style="flex:1;"></div>
      <button type="button" id="btnCancelHostModal" class="btn xs">取消</button>
      <button type="submit" id="btnSaveHostModal" class="btn xs primary">保存</button>
    </div>
  </form>
</dialog>

<div id="updateRestartPill" class="update-capsule" role="status" aria-live="polite" aria-hidden="true" data-stage="downloading">
  <div class="uc-track">
    <div class="uc-step" data-uc-step="download">
      <span class="uc-dot" aria-hidden="true"></span>
      <span class="uc-step-label">下载</span>
    </div>
    <span class="uc-sep" aria-hidden="true"></span>
    <div class="uc-step" data-uc-step="install">
      <span class="uc-dot" aria-hidden="true"></span>
      <span class="uc-step-label">安装</span>
    </div>
    <span class="uc-sep" aria-hidden="true"></span>
    <div class="uc-step" data-uc-step="restart">
      <span class="uc-dot" aria-hidden="true"></span>
      <span class="uc-step-label">重启</span>
    </div>
  </div>
  <div class="uc-detail">
    <span id="updateRestartPillText" class="uc-detail-text">准备下载…</span>
    <span id="updateCapsuleMeta" class="uc-detail-meta" style="display:none;"></span>
    <button type="button" id="btnUpdateCapsuleRetry" class="uc-action-btn" style="display:none;">重试</button>
    <button type="button" id="btnUpdateCapsuleClose" class="uc-close-btn" style="display:none;" aria-label="关闭">✕</button>
  </div>
  <div class="uc-progress-bar" aria-hidden="true"><div id="updateCapsuleFill" class="uc-progress-fill"></div></div>
</div>
<div id="toast"></div>
`;
}
