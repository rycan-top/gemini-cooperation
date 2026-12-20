(() => {
  const DRAFT_LS_PREFIX = "gemini_cooperation_draft_v1_";
  const QUICK_CMDS_KEY = "gemini_cooperation_quick_cmds_v1";

  let activeWorkspace = { active_workspace: null, label: "", git_branch: null, is_git_repo: false, dirty_count: 0, recent_workspaces: [], project_folders: [] };
  let attachedChips = []; // { id, kind, label, text, path }
  let promptHistoryList = [];
  let historyNavIndex = -1;
  let historySavedDraft = "";
  let draftSaveTimer = null;
  let lastKnownExternalMtime = 0;
  let selectedDiffFile = "";
  let latestChangesSummary = null;
  let recentToolEvents = [];
  let controlPaused = false;
  let drawerOpen = false;
  let drawerTab = "tools"; // tools | terminal
  let activeAtQuery = null;
  let atMode = "path"; // path | snippet
  let latestTerminalOutput = "";
  let latestQuickOutput = "";
  let activeHandoffPoll = null;
  let pendingPlanPreview = null;
  // Queue automation (Phase 4)
  let autoPrepareSeq = 0;
  let autoPrepareTimer = null;
  let newSessionAutoKey = "";
  let lastAutoWorkspace = "";
  let autoVerifyValue = "";
  let verifyManualOverride = false;
  let pendingVerifyConfirm = null; // { cmd, source } awaiting first-time confirm
  let verifyPersistTimer = null;

  const H = () => window.__COOPERATION_HOOKS__ || {};
  const api = (...args) => H().api(...args);
  const toast = (msg) => H().toast?.(msg);
  const esc = (s) => (H().esc ? H().esc(s) : String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
  const getSessionKey = () => H().getCurrentSession?.()?.key || "sess_default";
  const getSessionTitle = () => H().getCurrentSession?.()?.title || "默认会话";

  function loadQuickCmds() {
    try {
      const parsed = JSON.parse(localStorage.getItem(QUICK_CMDS_KEY) || "null");
      if (Array.isArray(parsed) && parsed.length === 3) return parsed;
    } catch {}
    return [
      { label: "Test", cmd: "npm test" },
      { label: "Build", cmd: "npm run build" },
      { label: "Status", cmd: "git status --short" },
    ];
  }

  // ===== 1. WORKSPACE BAR & SWITCHER =====
  async function refreshWorkspaceBar() {
    try {
      const data = await api("/api/cooperation/workspace");
      activeWorkspace = data || activeWorkspace;
      renderWorkspaceBar();
      updateContextChipStates();
      const wsPath = activeWorkspace.active_workspace || "";
      if (wsPath && lastAutoWorkspace && wsPath !== lastAutoWorkspace) {
        scheduleQueueAutomation({ workspaceChanged: true, includeText: Boolean(document.getElementById("queueInput")?.value.trim()) });
      }
      if (wsPath) lastAutoWorkspace = wsPath;
    } catch {
      // graceful degradation
    }
  }

  function renderWorkspaceBar() {
    const nameEl = document.getElementById("wsCurrentName");
    const branchEl = document.getElementById("wsBranchLabel");
    const dirtyEl = document.getElementById("wsDirtyBadge");
    const initGitBtn = document.getElementById("btnWsInitGit");
    if (!nameEl) return;

    if (!activeWorkspace.active_workspace) {
      nameEl.textContent = "未绑定工作区 ▾";
      if (branchEl) { branchEl.textContent = ""; branchEl.style.display = "none"; }
      if (dirtyEl) dirtyEl.style.display = "none";
      if (initGitBtn) initGitBtn.style.display = "none";
      return;
    }

    nameEl.textContent = (activeWorkspace.label || activeWorkspace.active_workspace.split("/").pop()) + " ▾";
    nameEl.title = activeWorkspace.active_workspace;
    const isGit = Boolean(activeWorkspace.is_git_repo);
    if (branchEl) {
      branchEl.textContent = isGit ? (activeWorkspace.git_branch || "HEAD") : "";
      branchEl.style.display = isGit ? "inline" : "none";
    }
    if (initGitBtn) {
      initGitBtn.style.display = isGit ? "none" : "inline-flex";
    }
    if (dirtyEl) {
      const cnt = Number(activeWorkspace.dirty_count || 0);
      dirtyEl.style.display = isGit ? "inline-flex" : "none";
      dirtyEl.textContent = "±" + cnt;
      dirtyEl.className = "ws-dirty-pill" + (cnt === 0 ? " clean" : "");
      const badge = document.getElementById("changesCountBadge");
      if (badge && isGit) badge.textContent = cnt > 0 ? String(cnt) : "";
    }

    // Update folder workspace datalist
    const dl = document.getElementById("wsRecentDatalist");
    if (dl) {
      const recents = Array.isArray(activeWorkspace.recent_workspaces) ? activeWorkspace.recent_workspaces : [];
      dl.innerHTML = recents.map((r) => '<option value="' + esc(r.path) + '">' + esc(r.label || r.path) + "</option>").join("");
    }
  }

  const nativePickFolderWaiters = new Map();
  window.__onNativePickFolderResult = (reqId, payload) => {
    const waiter = nativePickFolderWaiters.get(reqId);
    if (!waiter) return;
    nativePickFolderWaiters.delete(reqId);
    clearTimeout(waiter.timer);
    waiter.resolve(payload || { ok: true, cancelled: true, path: "" });
  };

  async function pickLocalFolder({ initialPath = "", prompt = "选择项目工作区文件夹", autoActivate = false } = {}) {
    if (window.webkit?.messageHandlers?.pickFolder) {
      const reqId = "pick_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      const nativeRes = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          nativePickFolderWaiters.delete(reqId);
          resolve({ ok: true, cancelled: true, path: "" });
        }, 120000);
        nativePickFolderWaiters.set(reqId, { resolve, reject, timer });
        try {
          window.webkit.messageHandlers.pickFolder.postMessage({
            reqId,
            initialPath: initialPath || activeWorkspace.active_workspace || "",
            prompt,
          });
        } catch (err) {
          clearTimeout(timer);
          nativePickFolderWaiters.delete(reqId);
          reject(err);
        }
      });
      if (nativeRes.cancelled || !nativeRes.path) return { cancelled: true, path: "" };
      if (autoActivate) {
        await api("/api/cooperation/workspace/activate", {
          method: "POST",
          body: JSON.stringify({ workspace_dir: nativeRes.path }),
        });
      }
      return { cancelled: false, path: nativeRes.path };
    }

    const res = await api("/api/cooperation/workspace/pick-folder", {
      method: "POST",
      body: JSON.stringify({
        initial_path: initialPath || activeWorkspace.active_workspace || "",
        prompt,
        auto_activate: autoActivate,
      }),
    });
    return { cancelled: Boolean(res.cancelled || !res.path), path: res.path || "" };
  }

  function renderWorkspacePopover() {
    const pop = document.getElementById("wsPopover");
    if (!pop) return;
    const seen = new Set();
    const items = [];
    for (const f of activeWorkspace.project_folders || []) {
      if (!f.workspace_path || seen.has(f.workspace_path)) continue;
      seen.add(f.workspace_path);
      items.push({ label: "📁 " + f.name, path: f.workspace_path, folderId: f.id });
    }
    for (const r of activeWorkspace.recent_workspaces || []) {
      if (!r.path || seen.has(r.path)) continue;
      seen.add(r.path);
      items.push({ label: r.label || r.path.split("/").pop(), path: r.path, folderId: "" });
    }

    const listHtml = items.length
      ? items
          .map(
            (it) =>
              '<button type="button" class="ws-pop-item' +
              (it.path === activeWorkspace.active_workspace ? " active" : "") +
              '" data-ws-pick="' +
              esc(it.path) +
              '" data-ws-folder="' +
              esc(it.folderId) +
              '"><strong>' +
              esc(it.label) +
              '</strong><span class="ws-pop-path">' +
              esc(it.path) +
              "</span></button>",
          )
          .join("")
      : '<div class="card-meta" style="padding:6px 8px;">暂无历史工作区，点击下方选择文件夹</div>';

    pop.innerHTML =
      listHtml +
      '<div class="ws-pop-manual">' +
      '<button id="btnWsPickFolder" type="button" class="btn xs primary ws-pop-pick-btn">选择本地文件夹…</button>' +
      "</div>";

    pop.querySelectorAll("[data-ws-pick]").forEach((btn) => {
      btn.onclick = async () => {
        pop.classList.remove("open");
        const wsPath = btn.dataset.wsPick;
        const folderId = btn.dataset.wsFolder;
        try {
          if (folderId) {
            await activateProjectFolder(folderId);
          } else {
            await api("/api/cooperation/workspace/activate", {
              method: "POST",
              body: JSON.stringify({ workspace_dir: wsPath }),
            });
            toast("已切换工作区：" + wsPath.split("/").pop());
            await refreshWorkspaceBar();
            refreshChangesTab();
          }
        } catch (err) {
          toast("切换工作区失败：" + err.message);
        }
      };
    });

    const pickBtn = document.getElementById("btnWsPickFolder");
    if (pickBtn) {
      pickBtn.onclick = async () => {
        pickBtn.disabled = true;
        pickBtn.textContent = "正在打开访达…";
        try {
          const picked = await pickLocalFolder({
            initialPath: activeWorkspace.active_workspace || "",
            prompt: "选择项目工作区文件夹",
            autoActivate: true,
          });
          if (!picked.cancelled && picked.path) {
            pop.classList.remove("open");
            toast("已切换工作区：" + picked.path.split("/").pop());
            await refreshWorkspaceBar();
            refreshChangesTab();
          }
        } catch (err) {
          toast("选择文件夹失败：" + err.message);
        } finally {
          pickBtn.disabled = false;
          pickBtn.textContent = "选择本地文件夹…";
        }
      };
    }
  }

  // ===== 2. CONTEXT CHIPS, @FILE AUTOCOMPLETE, DRAFT & HISTORY =====
  function renderAttachedChips() {
    const bar = document.getElementById("composerChipsBar");
    if (!bar) return;
    bar.innerHTML = attachedChips
      .map(
        (c) =>
          '<span class="ctx-attached-pill' +
          (c.kind === "project" ? " project" : "") +
          (c.auto ? " auto" : "") +
          '" title="' +
          esc((c.auto ? "自动附带（发送前可点 × 移除）\n" : "") + c.text.slice(0, 260)) +
          '"><span>' +
          esc((c.auto ? "自动 · " : "") + c.label) +
          '</span><button type="button" data-rm-chip="' +
          esc(c.id) +
          '" aria-label="移除上下文">×</button></span>',
      )
      .join("");
    bar.querySelectorAll("[data-rm-chip]").forEach((btn) => {
      btn.onclick = () => {
        attachedChips = attachedChips.filter((x) => x.id !== btn.dataset.rmChip);
        renderAttachedChips();
        scheduleDraftSave();
      };
    });
    updateAutoStatusBar();
  }

  function updateAutoStatusBar() {
    const mapBtn = document.getElementById("btnChipRepoMap");
    const handoffBtn = document.getElementById("btnChipHandoff2");
    const gateBtn = document.getElementById("btnGateBadge");
    if (mapBtn) mapBtn.classList.toggle("active", attachedChips.some((c) => c.kind === "repo_map"));
    if (handoffBtn) handoffBtn.classList.toggle("active", attachedChips.some((c) => c.kind === "handoff"));
    if (gateBtn) {
      const cmd = (document.getElementById("queueVerifyCmd")?.value || "").trim();
      gateBtn.classList.toggle("active", Boolean(cmd));
      gateBtn.classList.toggle("needs-confirm", Boolean(pendingVerifyConfirm && !cmd));
      gateBtn.textContent = cmd
        ? "Gate · " + (cmd.length > 26 ? cmd.slice(0, 26) + "…" : cmd)
        : pendingVerifyConfirm
          ? "Gate · 待确认"
          : "Gate · 未绑定";
      gateBtn.title = pendingVerifyConfirm && !cmd
        ? "首次推断命令需确认（防恶意脚本）：" + pendingVerifyConfirm.cmd + " · 点击确认并按项目保存"
        : "Verify Gate：编码任务自动推断命令；点击可改命令";
    }
  }

  async function toggleContextChipByKind(kind) {
    if (attachedChips.some((c) => c.kind === kind)) {
      attachedChips = attachedChips.filter((c) => c.kind !== kind);
      renderAttachedChips();
      toast("本条已关闭 " + (kind === "repo_map" ? "RepoMap" : "HANDOFF"));
      return;
    }
    await attachContextChipByKind(kind);
  }

  function addAttachedChip(chip) {
    const id = chip.id || "chip_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    // Avoid duplicates for same kind+label
    attachedChips = attachedChips.filter((x) => !(x.kind === chip.kind && x.label === chip.label));
    attachedChips.push({ ...chip, id });
    renderAttachedChips();
    scheduleDraftSave();
  }

  function updateContextChipStates() {
    const hasWs = Boolean(activeWorkspace.active_workspace);
    const isGit = Boolean(activeWorkspace.is_git_repo);
    const btnFile = document.getElementById("btnChipAtFile");
    const btnDiff = document.getElementById("btnChipDiff");
    const btnHandoff = document.getElementById("btnChipHandoff");
    const btnResearch = document.getElementById("btnChipResearchNote");
    if (btnFile) {
      btnFile.classList.toggle("dimmed", !hasWs);
    }
    if (btnDiff) {
      btnDiff.disabled = false;
      btnDiff.classList.toggle("dimmed", !hasWs || !isGit);
      btnDiff.title = !hasWs
        ? "请先在左上角选择本地工作区"
        : !isGit
          ? "当前目录非 Git 仓库（点击查看提示，切到 Git 仓库即可提取 Diff）"
          : "附带当前工作区 Git Diff";
    }
    if (btnHandoff) {
      btnHandoff.classList.toggle("dimmed", !hasWs);
    }
    if (btnResearch) {
      btnResearch.classList.toggle("dimmed", !hasWs);
    }
  }

  async function openAtFilePopover(initialQuery = "") {
    const pop = document.getElementById("atFilePopover");
    if (!pop) return;
    if (!activeWorkspace.active_workspace) {
      toast("请先在顶栏绑定本地工作区");
      return;
    }
    pop.classList.add("open");
    pop.innerHTML =
      '<div class="at-file-head">' +
      '<input id="atFileSearchInput" type="text" placeholder="搜索文件名（可选 :10-80 指定行范围）…" value="' +
      esc(initialQuery) +
      '" />' +
      '<button id="btnToggleAtMode" type="button" class="btn xs">' +
      (atMode === "snippet" ? "内联片段" : "仅路径") +
      "</button>" +
      '<button id="btnCloseAtPop" type="button" class="btn xs">×</button>' +
      '</div><div id="atFileResults"><div class="card-meta">检索中…</div></div>';

    const input = document.getElementById("atFileSearchInput");
    const toggleBtn = document.getElementById("btnToggleAtMode");
    const closeBtn = document.getElementById("btnCloseAtPop");
    if (closeBtn) closeBtn.onclick = () => pop.classList.remove("open");
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        atMode = atMode === "path" ? "snippet" : "path";
        toggleBtn.textContent = atMode === "snippet" ? "内联片段" : "仅路径";
      };
    }

    async function doSearch(rawQ) {
      const [fileQuery, rangeSpec] = String(rawQ || "").split(":");
      const resBox = document.getElementById("atFileResults");
      if (!resBox) return;
      try {
        const data = await api("/api/cooperation/workspace/files?q=" + encodeURIComponent(fileQuery.trim()) + "&limit=25");
        const files = data.files || [];
        if (!files.length) {
          resBox.innerHTML = '<div class="card-meta" style="padding:4px 6px;">未找到匹配文件</div>';
          return;
        }
        resBox.innerHTML = files
          .map(
            (f) =>
              '<button type="button" class="at-file-item" data-at-rel="' +
              esc(f.path) +
              '" data-at-abs="' +
              esc(f.abs_path) +
              '"><span>@' +
              esc(f.path) +
              (rangeSpec ? ":" + esc(rangeSpec) : "") +
              '</span><span class="card-meta">' +
              (atMode === "snippet" ? "内联" : "路径") +
              "</span></button>",
          )
          .join("");
        resBox.querySelectorAll("[data-at-rel]").forEach((btn) => {
          btn.onclick = async () => {
            const rel = btn.dataset.atRel;
            const abs = btn.dataset.atAbs;
            let start = 0;
            let end = 0;
            if (rangeSpec) {
              const m = rangeSpec.match(/^(\d+)(?:-(\d+))?$/);
              if (m) {
                start = Number(m[1]);
                end = Number(m[2] || m[1]);
              }
            }
            const label = "@" + rel + (start ? ":" + start + (end > start ? "-" + end : "") : "");
            if (atMode === "snippet") {
              try {
                const snip = await api(
                  "/api/cooperation/workspace/file-snippet?path=" +
                    encodeURIComponent(rel) +
                    (start ? "&start=" + start : "") +
                    (end ? "&end=" + end : ""),
                );
                addAttachedChip({
                  kind: "file",
                  label: label + " (片段)",
                  path: abs,
                  text: "### File: `" + abs + "` (L" + snip.start_line + "-L" + snip.end_line + ")\n```\n" + snip.content + "\n```",
                });
              } catch (err) {
                toast("读取片段失败：" + err.message);
                return;
              }
            } else {
              addAttachedChip({
                kind: "file",
                label,
                path: abs,
                text: "参考文件：`" + abs + "`" + (start ? " (行 " + start + (end > start ? "-" + end : "") + ")" : ""),
              });
            }
            // Strip trailing `@query` from queueInput if triggered inline
            const qIn = document.getElementById("queueInput");
            if (qIn && activeAtQuery !== null) {
              qIn.value = qIn.value.replace(/@[^\s@]*$/, "");
              activeAtQuery = null;
            }
            pop.classList.remove("open");
            toast("已附加 " + label);
          };
        });
      } catch (err) {
        resBox.innerHTML = '<div class="card-meta">检索失败：' + esc(err.message) + "</div>";
      }
    }

    if (input) {
      input.focus();
      let t = null;
      input.oninput = () => {
        clearTimeout(t);
        t = setTimeout(() => doSearch(input.value), 120);
      };
      input.onkeydown = (e) => {
        if (e.key === "Escape") pop.classList.remove("open");
        if (e.key === "Enter") {
          e.preventDefault();
          const first = pop.querySelector("[data-at-rel]");
          if (first) first.click();
        }
      };
    }
    doSearch(initialQuery);
  }

  async function attachContextChipByKind(kind) {
    try {
      const data = await api("/api/cooperation/workspace/context-chip?kind=" + encodeURIComponent(kind));
      if (!data.available || !data.text) {
        toast(data.reason || "当前无可附加内容");
        return;
      }
      addAttachedChip({ kind, label: "+ " + data.label, text: data.text });
      toast("已附加 " + data.label);
    } catch (err) {
      toast("获取上下文失败：" + err.message);
    }
  }

  // ===== QUEUE AUTOMATION (Phase 4): auto RepoMap/HANDOFF chips + Verify =====
  // Chips attach proactively in the composer (visible, removable) when a
  // new session is targeted, the session/workspace changes, or the user
  // starts typing. The server records what each session already received,
  // so the same session never gets RepoMap twice unless the workspace or
  // git HEAD changed. Nothing here sends, enqueues, or steals focus.
  function autoTargetInfo() {
    const target = H().getQueueTarget?.() || { mode: "auto", session_key: getSessionKey(), is_new_session: false };
    if (target.is_new_session) {
      if (!newSessionAutoKey) {
        newSessionAutoKey = "sess_new_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      }
      return { ...target, session_key: newSessionAutoKey };
    }
    newSessionAutoKey = "";
    return target;
  }

  function dropStaleAutoChips(sessionKey, workspace) {
    const before = attachedChips.length;
    attachedChips = attachedChips.filter(
      (c) => !c.auto || (c.auto_session_key === sessionKey && (!workspace || c.auto_workspace === workspace)),
    );
    if (attachedChips.length !== before) renderAttachedChips();
  }

  async function prepareQueueAutomation({ workspaceChanged = false, includeText = false, forceHandoff = false } = {}) {
    const target = autoTargetInfo();
    const sessionKey = String(target.session_key || "").trim();
    // Unknown current session: wait until the native bridge identifies it
    // instead of recording against a placeholder and re-attaching later.
    if (!sessionKey || sessionKey === "sess_default") return;
    const seq = ++autoPrepareSeq;
    const text = includeText ? (document.getElementById("queueInput")?.value || "") : "";
    let data;
    try {
      data = await api("/api/cooperation/queue/automation/prepare", {
        method: "POST",
        body: JSON.stringify({
          session_key: sessionKey,
          is_new_session: Boolean(target.is_new_session),
          workspace_changed: Boolean(workspaceChanged),
          force_handoff: Boolean(forceHandoff),
          auto_chips_attached: attachedChips.filter((c) => c.auto).map((c) => c.kind),
          text,
        }),
      });
    } catch {
      return; // automation is best-effort; manual controls still work
    }
    if (seq !== autoPrepareSeq) return;
    // Target may have changed while the request was in flight.
    if (autoTargetInfo().session_key !== sessionKey) return;
    if (data.withdraw_auto_chips) {
      // Short confirmation / chat draft: auto context must not inject.
      attachedChips = attachedChips.filter((c) => !c.auto);
      renderAttachedChips();
      if (includeText) applyAutoVerifySuggestion(data);
      return;
    }
    dropStaleAutoChips(sessionKey, data.workspace || "");
    for (const chip of data.chips || []) {
      if (attachedChips.some((c) => c.kind === chip.kind)) continue;
      addAttachedChip({
        kind: chip.kind,
        label: chip.label,
        text: chip.text,
        auto: true,
        auto_session_key: sessionKey,
        auto_workspace: data.workspace || "",
      });
    }
    if ((data.chips || []).length) {
      toast("已自动附带 " + data.chips.map((c) => c.label).join("、") + "（发送前可移除）");
    }
    // Only text-bearing prepares may fill/withdraw the Verify command;
    // session/workspace triggers must not clear an existing auto fill.
    if (includeText) applyAutoVerifySuggestion(data);
  }

  function scheduleQueueAutomation(opts = {}) {
    clearTimeout(autoPrepareTimer);
    autoPrepareTimer = setTimeout(() => prepareQueueAutomation(opts), opts.delay ?? 250);
  }

  function applyAutoVerifySuggestion(data) {
    const input = document.getElementById("queueVerifyCmd");
    if (!input) return;
    const suggestion = data?.verify?.cmd || "";
    const current = input.value.trim();
    if (!suggestion) {
      // Text no longer looks like a coding task: withdraw our own fill,
      // never touch a command the user typed themselves.
      if (autoVerifyValue && current === autoVerifyValue) {
        input.value = "";
        autoVerifyValue = "";
      }
      pendingVerifyConfirm = null;
      updateAutoStatusBar();
      return;
    }
    if (verifyManualOverride) return;
    if (current && current !== autoVerifyValue) return; // manual command wins
    if (data.verify?.needs_confirm) {
      // First-time manifest-inferred non-whitelist command: do not bind
      // until the user confirms via the Gate badge.
      pendingVerifyConfirm = { cmd: suggestion, source: data.verify.source || "" };
      updateAutoStatusBar();
      return;
    }
    pendingVerifyConfirm = null;
    if (current !== suggestion) {
      input.value = suggestion;
      toast("已自动推断 Verify Gate 命令：" + suggestion + "（可改可删）");
    }
    autoVerifyValue = suggestion;
    updateAutoStatusBar();
  }

  function bindQueueAutomation() {
    const input = document.getElementById("queueInput");
    const verifyInput = document.getElementById("queueVerifyCmd");
    if (verifyInput) {
      verifyInput.addEventListener("input", () => {
        // Any manual edit/delete of the auto-filled command wins for
        // this draft; automation will not refill it.
        verifyManualOverride = verifyInput.value.trim() !== autoVerifyValue;
        if (!verifyManualOverride) autoVerifyValue = verifyInput.value.trim();
        updateAutoStatusBar();
        // Persist user-edited command per project (editable later).
        clearTimeout(verifyPersistTimer);
        verifyPersistTimer = setTimeout(() => {
          api("/api/cooperation/queue/automation/verify-command", {
            method: "POST",
            body: JSON.stringify({ cmd: verifyInput.value.trim() }),
          }).catch(() => {});
        }, 900);
      });
    }
    document.getElementById("btnGateBadge")?.addEventListener("click", async () => {
      const row = document.getElementById("queueVerifyRow");
      const input = document.getElementById("queueVerifyCmd");
      if (pendingVerifyConfirm && input && !input.value.trim()) {
        const cmd = pendingVerifyConfirm.cmd;
        pendingVerifyConfirm = null;
        input.value = cmd;
        autoVerifyValue = cmd;
        verifyManualOverride = false;
        updateAutoStatusBar();
        try {
          await api("/api/cooperation/queue/automation/verify-command", {
            method: "POST",
            body: JSON.stringify({ cmd }),
          });
          toast("已确认 Verify Gate 命令并按项目保存：" + cmd);
        } catch (err) {
          toast("保存 Verify 命令失败：" + err.message);
        }
        return;
      }
      if (row) {
        const show = row.style.display === "none";
        row.style.display = show ? "flex" : "none";
        if (show) input?.focus();
      }
    });
    if (input) {
      input.addEventListener("input", () => {
        if (!input.value.trim()) {
          verifyManualOverride = false;
          if (autoVerifyValue && verifyInput && verifyInput.value.trim() === autoVerifyValue) {
            verifyInput.value = "";
            autoVerifyValue = "";
          }
          return;
        }
        scheduleQueueAutomation({ includeText: true, delay: 700 });
      });
      input.addEventListener("focus", () => scheduleQueueAutomation({ includeText: Boolean(input.value.trim()) }));
    }
    document.querySelector('.tab-btn[data-tab="queue"]')?.addEventListener("click", () => {
      scheduleQueueAutomation({ includeText: Boolean(document.getElementById("queueInput")?.value.trim()) });
    });
  }

  // Prompt history & draft auto-save
  async function loadHistoryForSession(sessionKey) {
    try {
      const res = await api("/api/cooperation/history?session_key=" + encodeURIComponent(sessionKey || "") + "&limit=50");
      promptHistoryList = Array.isArray(res.items) ? res.items : [];
      historyNavIndex = -1;
    } catch {
      promptHistoryList = [];
    }
  }

  async function loadDraftForSession() {
    // Queue input should always start blank instead of restoring stale drafts
  }

  function clearAllLocalDrafts() {
    try {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(DRAFT_LS_PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) localStorage.removeItem(k);
    } catch {}
  }

  function scheduleDraftSave() {
    clearTimeout(draftSaveTimer);
  }

  function bindQueueInputEnhancements() {
    const input = document.getElementById("queueInput");
    if (!input) return;

    input.addEventListener("input", () => {
      if (historyNavIndex >= 0) historyNavIndex = -1;
      scheduleDraftSave();
      // Detect inline `@query` trigger
      const pos = input.selectionStart || 0;
      const before = input.value.slice(0, pos);
      const m = before.match(/(?:^|\s)@([^\s@]{0,40})$/);
      if (m && activeWorkspace.active_workspace) {
        activeAtQuery = m[1];
        openAtFilePopover(m[1]);
      }
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const pos = input.selectionStart || 0;
        const onFirstLine = !input.value.slice(0, pos).includes("\n");
        if (!onFirstLine || !promptHistoryList.length) return;
        e.preventDefault();
        if (historyNavIndex === -1) historySavedDraft = input.value;
        if (historyNavIndex < promptHistoryList.length - 1) {
          historyNavIndex += 1;
          input.value = promptHistoryList[historyNavIndex].content;
          input.setSelectionRange(0, 0);
        }
      } else if (e.key === "ArrowDown" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (historyNavIndex < 0) return;
        const pos = input.selectionEnd || 0;
        const onLastLine = !input.value.slice(pos).includes("\n");
        if (!onLastLine) return;
        e.preventDefault();
        historyNavIndex -= 1;
        if (historyNavIndex < 0) {
          input.value = historySavedDraft;
        } else {
          input.value = promptHistoryList[historyNavIndex].content;
        }
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });
  }

  // ===== 3. CHANGES & CHECKPOINTS TAB (INLINE EXPANDABLE DIFF + NON-GIT SNAPSHOTS) =====
  async function initGitInWorkspace() {
    if (!activeWorkspace.active_workspace) return toast("请先选择工作区");
    if (!confirm("在当前工作区执行 git init 初始化 Git 仓库？")) return;
    try {
      await api("/api/cooperation/workspace/init-git", { method: "POST", body: JSON.stringify({}) });
      toast("已初始化 Git 仓库");
      await refreshWorkspaceBar();
      refreshChangesTab();
    } catch (err) {
      toast("初始化失败：" + err.message);
    }
  }

  async function refreshChangesTab() {
    const fileListEl = document.getElementById("changesFileList");
    const cpSelect = document.getElementById("checkpointSelect");
    const headerBar = document.getElementById("changesHeaderBar");
    const btnCommit = document.getElementById("btnCommitChanges");
    const btnRollbackTurn = document.getElementById("btnRollbackTurn");
    if (!fileListEl) return;

    try {
      const data = await api("/api/cooperation/changes/summary");
      latestChangesSummary = data;
      const files = data.files || [];
      const cps = data.checkpoints || [];

      const badge = document.getElementById("changesCountBadge");
      if (badge) badge.textContent = files.length > 0 ? String(files.length) : "";

      const wsCps = data.workspace_checkpoints || [];
      const wsCpSelect = document.getElementById("wsCheckpointSelect");
      if (wsCpSelect) {
        const prevWs = wsCpSelect.value;
        wsCpSelect.innerHTML = wsCps.length
          ? wsCps.map((cp) =>
              '<option value="' + esc(cp.id) + '">' +
              esc(cp.label || cp.id) + " (" + (cp.file_count || 0) + " 文件)</option>").join("")
          : '<option value="">暂无工作区 Checkpoint</option>';
        if (prevWs && wsCps.some((c) => c.id === prevWs)) wsCpSelect.value = prevWs;
      }
      if (headerBar) {
        headerBar.style.display = files.length > 0 || cps.length > 0 || wsCps.length > 0 || data.available ? "flex" : "none";
      }
      if (btnCommit) btnCommit.style.display = data.is_git_repo ? "inline-flex" : "none";
      if (btnRollbackTurn) btnRollbackTurn.style.display = cps.length > 0 ? "inline-flex" : "none";

      if (cpSelect) {
        cpSelect.style.display = cps.length > 0 ? "inline-block" : "none";
        const prev = cpSelect.value;
        cpSelect.innerHTML = cps.length
          ? cps
              .map(
                (cp) =>
                  '<option value="' +
                  esc(cp.id) +
                  '">' +
                  esc(cp.label || cp.id) +
                  " (" +
                  (cp.files?.length || 0) +
                  " 文件)</option>",
              )
              .join("")
          : '<option value="">暂无 Turn Checkpoint</option>';
        if (prev && cps.some((c) => c.id === prev)) cpSelect.value = prev;
      }

      if (!data.available) {
        fileListEl.innerHTML = '<div class="empty">请先在顶栏选择或绑定本地项目工作区</div>';
        return;
      }

      if (!files.length) {
        if (!data.is_git_repo) {
          fileListEl.innerHTML =
            '<div class="empty" style="display:flex;flex-direction:column;align-items:center;gap:10px;">' +
            "<span>当前目录非 Git 仓库，暂无本轮快照变更</span>" +
            '<button id="btnChangesInitGit" type="button" class="btn xs primary">初始化 Git</button>' +
            "</div>";
          document.getElementById("btnChangesInitGit")?.addEventListener("click", initGitInWorkspace);
        } else {
          fileListEl.innerHTML = '<div class="empty">工作区干净，暂无未提交改动</div>';
        }
        return;
      }

      fileListEl.innerHTML = files
        .map((f) => {
          const isOpen = f.file === selectedDiffFile;
          return (
            '<div class="changes-file-wrap">' +
            '<div class="changes-file-row' +
            (isOpen ? " selected" : "") +
            '" data-diff-file="' +
            esc(f.file) +
            '">' +
            '<div class="changes-file-main">' +
            '<span class="changes-status-tag">' +
            esc(f.status === "S" ? "快照" : f.status) +
            "</span>" +
            '<span class="changes-file-name" title="' +
            esc(f.abs_path) +
            '">' +
            esc(f.file) +
            "</span>" +
            "</div>" +
            '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
            (f.additions ? '<span class="diff-stat-add">+' + f.additions + "</span>" : "") +
            (f.deletions ? '<span class="diff-stat-del">-' + f.deletions + "</span>" : "") +
            (f.snapshot_count > 0
              ? '<button type="button" class="btn xs danger" data-rollback-file="' +
                esc(f.file) +
                '" title="回滚到编辑前自动快照（共 ' +
                f.snapshot_count +
                ' 份）">↩ 回滚</button>'
              : data.is_git_repo
                ? '<button type="button" class="btn xs" data-rollback-git="' +
                  esc(f.file) +
                  '" title="使用 git checkout 还原该文件">还原</button>'
                : "") +
            "</div></div>" +
            '<div class="inline-diff-panel' +
            (isOpen ? " open" : "") +
            '" data-inline-diff="' +
            esc(f.file) +
            '"></div>' +
            "</div>"
          );
        })
        .join("");

      fileListEl.querySelectorAll("[data-diff-file]").forEach((row) => {
        row.onclick = async (e) => {
          if (e.target.closest("button")) return;
          const file = row.dataset.diffFile;
          const panel = fileListEl.querySelector('[data-inline-diff="' + CSS.escape(file) + '"]');
          if (!panel) return;
          const willOpen = !panel.classList.contains("open");
          panel.classList.toggle("open", willOpen);
          row.classList.toggle("selected", willOpen);
          if (willOpen) {
            selectedDiffFile = file;
            await loadInlineFileDiff(file, panel);
          } else if (selectedDiffFile === file) {
            selectedDiffFile = "";
          }
        };
      });

      fileListEl.querySelectorAll("[data-rollback-file]").forEach((btn) => {
        btn.onclick = async () => {
          const f = btn.dataset.rollbackFile;
          if (!confirm("将 " + f + " 回滚到编辑前的自动快照？")) return;
          try {
            await api("/api/cooperation/changes/rollback", {
              method: "POST",
              body: JSON.stringify({ file: f }),
            });
            toast("已从快照回滚：" + f);
            refreshChangesTab();
            refreshWorkspaceBar();
          } catch (err) {
            toast("回滚失败：" + err.message);
          }
        };
      });

      fileListEl.querySelectorAll("[data-rollback-git]").forEach((btn) => {
        btn.onclick = async () => {
          const f = btn.dataset.rollbackGit;
          if (!confirm("用 git checkout 丢弃 " + f + " 的未提交改动？")) return;
          try {
            await api("/api/cooperation/changes/rollback", {
              method: "POST",
              body: JSON.stringify({ file: f, fallback_git: true }),
            });
            toast("已还原：" + f);
            refreshChangesTab();
            refreshWorkspaceBar();
          } catch (err) {
            toast("还原失败：" + err.message);
          }
        };
      });

      if (selectedDiffFile && files.some((f) => f.file === selectedDiffFile)) {
        const openPanel = fileListEl.querySelector('[data-inline-diff="' + CSS.escape(selectedDiffFile) + '"]');
        if (openPanel) loadInlineFileDiff(selectedDiffFile, openPanel);
      }
    } catch (err) {
      fileListEl.innerHTML = '<div class="empty">加载变更失败：' + esc(err.message) + "</div>";
    }
  }

  async function loadInlineFileDiff(file, bodyEl) {
    if (!bodyEl) return;
    bodyEl.innerHTML = '<div class="card-meta" style="padding:8px 10px;">加载差异…</div>';
    try {
      const data = await api("/api/cooperation/changes/diff?file=" + encodeURIComponent(file));
      const lines = String(data.diff || "").split("\n");
      bodyEl.innerHTML = lines
        .map((line) => {
          let cls = "diff-line";
          if (line.startsWith("+") && !line.startsWith("+++")) cls += " add";
          else if (line.startsWith("-") && !line.startsWith("---")) cls += " del";
          else if (line.startsWith("@@")) cls += " hunk";
          return '<div class="' + cls + '">' + esc(line || " ") + "</div>";
        })
        .join("");
    } catch (err) {
      bodyEl.innerHTML = '<div class="card-meta" style="padding:8px 10px;">读取 Diff 失败：' + esc(err.message) + "</div>";
    }
  }

  async function loadFileDiff(file) {
    const titleEl = document.getElementById("diffViewerTitle");
    const bodyEl = document.getElementById("diffViewerBody");
    if (!bodyEl) return;
    if (titleEl) titleEl.textContent = file || "Diff 预览";
    bodyEl.innerHTML = '<div class="card-meta" style="padding:10px;">加载中…</div>';
    try {
      const data = await api("/api/cooperation/changes/diff?file=" + encodeURIComponent(file));
      const lines = String(data.diff || "").split("\n");
      bodyEl.innerHTML = lines
        .map((line) => {
          let cls = "diff-line";
          if (line.startsWith("+") && !line.startsWith("+++")) cls += " add";
          else if (line.startsWith("-") && !line.startsWith("---")) cls += " del";
          else if (line.startsWith("@@")) cls += " hunk";
          return '<div class="' + cls + '">' + esc(line || " ") + "</div>";
        })
        .join("");
    } catch (err) {
      bodyEl.innerHTML = '<div class="card-meta" style="padding:10px;">读取 Diff 失败：' + esc(err.message) + "</div>";
    }
  }

  // ===== 4. VERIFY GATE & PLAN.MD IMPORT =====
  async function refreshVerifyGate(sessionKey) {
    try {
      const res = await api("/api/cooperation/verify-gate?session_key=" + encodeURIComponent(sessionKey || getSessionKey()));
      renderVerifyGate(res.run);
    } catch {}
  }

  function renderVerifyGate(run) {
    if (!run) return;
    const pill = document.getElementById("vgStatusPill");
    const cmdIn = document.getElementById("vgCmdInput");
    const retrySel = document.getElementById("vgMaxRetries");
    const outPre = document.getElementById("vgLastOutput");

    const statusLabel = {
      idle: run.verify_cmd ? "就绪" : "未配置",
      verifying: "验证中…",
      passed: "通过 ✓",
      retrying: "自修中 (" + (run.retry_count || 0) + "/" + (run.max_retries || 2) + ")",
      blocked: "已暂停 (" + (run.retry_count || 0) + "/" + (run.max_retries || 2) + ")",
    };
    if (pill) {
      pill.textContent = statusLabel[run.gate_status] || "就绪";
      pill.className = "vg-status-pill " + (run.gate_status || "idle");
    }
    if (cmdIn && document.activeElement !== cmdIn) cmdIn.value = run.verify_cmd || "";
    if (retrySel && document.activeElement !== retrySel) retrySel.value = String(run.max_retries ?? 2);
    if (outPre) {
      outPre.style.display = run.last_output ? "block" : "none";
      outPre.textContent = run.last_output || "";
    }
  }

  async function runVerifyGate(sessionKey, queueItemId = "") {
    const sKey = sessionKey || getSessionKey();
    const cmdIn = document.getElementById("vgCmdInput");
    const retrySel = document.getElementById("vgMaxRetries");
    const cmd = (cmdIn?.value || "").trim();
    if (!cmd) {
      toast("请先填写验证命令（如 npm test）");
      return { skipped: true, passed: true };
    }
    try {
      const res = await api("/api/cooperation/verify-gate/run", {
        method: "POST",
        body: JSON.stringify({
          session_key: sKey,
          verify_cmd: cmd,
          max_retries: Number(retrySel?.value ?? 2),
          queue_item_id: queueItemId,
        }),
      });
      renderVerifyGate(res.run);
      if (res.passed) {
        toast("Verify Gate 验证通过" + (res.plan_checked_off ? "（已自动勾选 PLAN.md）" : ""));
        H().loadState?.();
        return res;
      }
      if (res.action === "retry" && res.retry_item) {
        // Item-scoped gate: fix prompt already inserted at queue head and
        // will dispatch via the atomic-claim silent path; do not send again.
        toast("验证失败，第 " + res.retry_count + "/" + res.max_retries + " 次自动修复任务已插到队首");
        H().loadState?.();
        return res;
      }
      if (res.action === "retry" && res.retry_prompt) {
        toast("验证失败，正在第 " + res.retry_count + "/" + res.max_retries + " 次自动回发报错给 Gemini 修复…");
        if (H().sendPayloadToGemini) {
          await H().sendPayloadToGemini({
            text: res.retry_prompt,
            auto_send: true,
            targetSessionKey: sKey,
            silentBackground: true,
          });
        }
        return res;
      }
      toast("Verify Gate 已达重试上限，队列已暂停，请查看报错");
      return res;
    } catch (err) {
      toast("Verify Gate 执行失败：" + err.message);
      return { passed: false, action: "blocked", error: err.message };
    }
  }

  async function openPlanImportDialog() {
    const dlg = document.getElementById("planImportDialog");
    const listEl = document.getElementById("planImportList");
    const pathEl = document.getElementById("planImportPath");
    if (!dlg || !listEl) return;
    try {
      const res = await api("/api/cooperation/queue/import-plan", {
        method: "POST",
        body: JSON.stringify({ preview: true }),
      });
      pendingPlanPreview = res;
      if (pathEl) pathEl.textContent = res.plan_path || "PLAN.md";
      const items = res.items || [];
      if (!items.length) {
        listEl.innerHTML = '<div class="empty">PLAN.md 中没有未勾选的 `- [ ]` 任务项</div>';
      } else {
        listEl.innerHTML = items
          .map(
            (it) =>
              '<label style="display:flex;align-items:flex-start;gap:7px;padding:5px 6px;border-bottom:1px solid var(--border);font-size:12px;cursor:pointer;">' +
              '<input type="checkbox" checked data-plan-idx="' +
              it.index +
              '" style="margin-top:2px;" />' +
              "<span>" +
              (it.heading ? '<strong style="color:var(--accent);">[' + esc(it.heading) + "]</strong> " : "") +
              esc(it.text) +
              "</span></label>",
          )
          .join("");
      }
      dlg.showModal();
    } catch (err) {
      toast("读取 PLAN.md 失败：" + err.message);
    }
  }

  // ===== 5. FOLDER-AS-PROJECT =====
  async function activateProjectFolder(folderId) {
    const res = await api("/api/cooperation/folders/" + encodeURIComponent(folderId) + "/activate", {
      method: "POST",
      body: JSON.stringify({ session_key: getSessionKey() }),
    });
    if (res.workspace) {
      activeWorkspace = { ...activeWorkspace, ...res.workspace };
      renderWorkspaceBar();
      updateContextChipStates();
    }
    if (res.folder?.verify_cmd) {
      refreshVerifyGate(getSessionKey());
    }
    if (res.folder?.auto_inject_handoff !== false) {
      const pre = await api("/api/cooperation/folders/" + encodeURIComponent(folderId) + "/context-preamble");
      if (pre?.preamble) {
        addAttachedChip({
          kind: "project",
          label: "已附带项目上下文 · " + (res.folder?.name || ""),
          text: pre.preamble,
        });
      }
    }
    toast("已激活项目：" + (res.folder?.name || ""));
    refreshChangesTab();
  }

  // ===== 6. PREVIEW CODE ACTIONS =====
  function detectCodeFilePath(codeText) {
    const firstLine = String(codeText || "").split("\n")[0]?.trim() || "";
    const m = firstLine.match(/^(?:\/\/|#|\/\*|<!--|--)\s*(?:file:\s*)?([a-zA-Z0-9_./~-]+\.[a-zA-Z0-9]{1,10})\s*(?:\*\/|-->)?$/);
    return m ? m[1] : "";
  }

  function enhancePreviewDom() {
    const out = document.getElementById("mdOutput");
    if (out) {
      out.querySelectorAll("pre").forEach((pre) => {
        if (pre.closest(".code-block-wrap")) return;
        const codeEl = pre.querySelector("code");
        if (!codeEl) return;
        const cls = codeEl.className || "";
        const langMatch = cls.match(/language-([a-zA-Z0-9_-]+)/);
        const lang = (langMatch ? langMatch[1] : "").toLowerCase();
        if (lang === "mermaid") return;
        const codeText = codeEl.textContent || "";
        const isDiff = lang === "diff" || lang === "patch" || /^diff --git /m.test(codeText) || (/^---\s+/m.test(codeText) && /^\+\+\+\s+/m.test(codeText));
        const isShell = ["bash", "sh", "zsh", "shell", "console"].includes(lang);
        const guessedPath = detectCodeFilePath(codeText);

        const wrap = document.createElement("div");
        wrap.className = "code-block-wrap";
        pre.parentNode.insertBefore(wrap, pre);
        wrap.appendChild(pre);

        const bar = document.createElement("div");
        bar.className = "code-action-bar";
        bar.innerHTML =
          '<button type="button" class="btn xs" data-ca="copy">复制</button>' +
          '<button type="button" class="btn xs" data-ca="collapse">折叠</button>' +
          '<button type="button" class="btn xs primary" data-ca="write">写入文件</button>' +
          (isDiff ? '<button type="button" class="btn xs ok" data-ca="patch">应用 Patch</button>' : "") +
          (isShell ? '<button type="button" class="btn xs ok" data-ca="term">发到终端</button>' : "");
        wrap.appendChild(bar);

        bar.querySelector('[data-ca="copy"]').onclick = async () => {
          await H().copyText?.(codeText);
          toast("已复制代码块");
        };
        bar.querySelector('[data-ca="collapse"]').onclick = (e) => {
          wrap.classList.toggle("collapsed");
          e.target.textContent = wrap.classList.contains("collapsed") ? "展开" : "折叠";
        };
        bar.querySelector('[data-ca="write"]').onclick = async () => {
          const target = prompt("输入要写入的文件路径（相对工作区或绝对路径，写入前会自动备份快照）：", guessedPath || "");
          if (!target || !target.trim()) return;
          try {
            const res = await api("/api/cooperation/actions/write-code", {
              method: "POST",
              body: JSON.stringify({ path: target.trim(), content: codeText, session_key: getSessionKey() }),
            });
            toast("已写入 " + res.path.split("/").pop() + (res.snapshot_id ? "（已留快照）" : ""));
            refreshChangesTab();
            refreshWorkspaceBar();
          } catch (err) {
            toast("写入失败：" + err.message);
          }
        };
        const patchBtn = bar.querySelector('[data-ca="patch"]');
        if (patchBtn) {
          patchBtn.onclick = async () => {
            if (!confirm("将先执行 git apply --check 预检并对涉及文件打快照，确认应用 Patch？")) return;
            try {
              const res = await api("/api/cooperation/actions/apply-patch", {
                method: "POST",
                body: JSON.stringify({ patch: codeText, session_key: getSessionKey() }),
              });
              toast("Patch 应用成功（" + (res.files?.length || 0) + " 个文件已留快照）");
              refreshChangesTab();
              refreshWorkspaceBar();
            } catch (err) {
              toast("Patch 预检/应用失败：" + err.message);
            }
          };
        }
        const termBtn = bar.querySelector('[data-ca="term"]');
        if (termBtn) {
          termBtn.onclick = async () => {
            try {
              let res = await api("/api/cooperation/actions/run-terminal", {
                method: "POST",
                body: JSON.stringify({ command: codeText.trim(), press_enter: true }),
              });
              if (res.confirmation_required) {
                if (!confirm(res.message + "\n\n命令：\n" + res.command)) return;
                res = await api("/api/cooperation/actions/run-terminal", {
                  method: "POST",
                  body: JSON.stringify({ command: codeText.trim(), press_enter: true, confirmed: true }),
                });
              }
              toast("已发送到活跃终端");
            } catch (err) {
              toast("发送终端失败：" + err.message);
            }
          };
        }
      });
    }
  }

  const TOOL_FEED_TTL_MS = 5 * 60 * 1000;

  function pruneOldToolEvents() {
    const cutoff = Date.now() - TOOL_FEED_TTL_MS;
    recentToolEvents = recentToolEvents.filter((e) => {
      if (!e) return false;
      if (e.status === "running") return true;
      const ts = e.ts ? Date.parse(e.ts) : Date.now();
      return !Number.isFinite(ts) || ts >= cutoff;
    });
  }

  // ===== 7. LIVE TOOL EXECUTION STREAM & E-STOP =====
  function renderBottomBar() {
    pruneOldToolEvents();
    const dot = document.getElementById("hudStatusDot");
    const ticker = document.getElementById("hudTickerText");
    const estopBtn = document.getElementById("btnHudEstop");
    if (!dot || !ticker || !estopBtn) return;

    estopBtn.classList.toggle("paused", controlPaused);
    estopBtn.textContent = controlPaused ? "已暂停 · 恢复" : "急停";

    const running = recentToolEvents.find((e) => e.status === "running");
    const latest = running || recentToolEvents[0];

    dot.className = "hud-dot";
    if (controlPaused) {
      dot.classList.add("paused");
      ticker.textContent = "急停生效中 · 所有写入与命令工具已冻结";
    } else if (running) {
      dot.classList.add("running");
      ticker.textContent = running.tool + (running.hint ? " " + running.hint : "") + " · 运行中…";
    } else if (latest) {
      if (latest.status === "error") dot.classList.add("error");
      const msText = latest.elapsed_ms != null ? " · " + (latest.elapsed_ms / 1000).toFixed(1) + "s" : "";
      ticker.textContent = latest.tool + (latest.hint ? " " + latest.hint : "") + msText;
    } else {
      ticker.textContent = "MCP 工具空闲";
    }

    const countEl = document.getElementById("mcpToolsCountMeta");
    if (countEl) {
      countEl.textContent = "近 5 分钟 · " + recentToolEvents.length + " 条";
    }

    renderDrawerBody();
  }

  function renderDrawerBody() {
    const toolsPane = document.getElementById("hudDrawerTools");
    if (!toolsPane) return;
    if (!recentToolEvents.length) {
      toolsPane.innerHTML = '<div class="card-meta" style="padding:8px 4px;">近 5 分钟内暂无 MCP 工具调用记录</div>';
    } else {
      toolsPane.innerHTML = recentToolEvents
        .map((e) => {
          const stIcon = e.status === "running" ? "⏳" : e.status === "error" ? "✗" : "✓";
          const dur = e.elapsed_ms != null ? (e.elapsed_ms / 1000).toFixed(1) + "s" : "";
          const tsLabel = e.ts ? new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
          const rightMeta = [e.caller ? "来源 " + e.caller : "", dur, tsLabel].filter(Boolean).join(" · ");
          return (
            '<div class="tool-feed-row">' +
            '<div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
            "<strong>" + stIcon + " " + esc(e.tool) + "</strong> " +
            '<span class="card-meta">' + esc(e.hint || e.error || "") + "</span>" +
            "</div>" +
            '<span class="card-meta" style="flex-shrink:0;font-variant-numeric:tabular-nums;">' + esc(rightMeta) + "</span>" +
            "</div>"
          );
        })
        .join("");
    }
  }

  async function refreshMiniTerminal() {
    const outEl = document.getElementById("hudMiniTermOut");
    if (!outEl) return;
    try {
      const res = await api("/api/cooperation/terminal/output?lines=50");
      if (!res.available) {
        outEl.textContent = "当前未检测到活跃终端会话（可用上方快捷按钮直接运行命令）";
        return;
      }
      latestTerminalOutput = res.output || "";
      outEl.textContent = latestTerminalOutput || "(终端无输出)";
      outEl.scrollTop = outEl.scrollHeight;
    } catch (err) {
      outEl.textContent = "读取终端失败：" + err.message;
    }
  }

  async function loadInitialControlAndTools() {
    try {
      const res = await api("/api/cooperation/tools/recent?max_age_ms=300000");
      recentToolEvents = Array.isArray(res.events) ? res.events : [];
      controlPaused = Boolean(res.control?.paused);
      renderBottomBar();
    } catch {}
  }

  // ===== 8. EXTERNAL CONTEXT SYNC & ONE-CLICK HANDOFF =====
  async function pollExternalSyncStatus() {
    try {
      const res = await api("/api/cooperation/sync/external-status");
      const mtime = Number(res.latest_mtime_ms || 0);
      const pill = document.getElementById("extSyncPill");
      if (!pill) return;
      if (lastKnownExternalMtime === 0) {
        lastKnownExternalMtime = mtime;
      } else if (mtime > lastKnownExternalMtime) {
        lastKnownExternalMtime = mtime;
        pill.classList.add("visible");
      }
    } catch {}
  }

  async function saveResearchNote({ append = false } = {}) {
    if (!activeWorkspace.active_workspace) {
      toast("请先绑定当前项目工作区");
      return;
    }
    const mdEl = document.getElementById("mdInput");
    let raw = String(mdEl?.value || "").trim();
    if (!raw || raw.startsWith("# 示例预览")) {
      try {
        const clipRes = await api("/api/cooperation/clipboard");
        const clipText = String(clipRes?.text || "").trim();
        if (clipText) {
          raw = clipText;
          if (mdEl) mdEl.value = clipText;
        }
      } catch {}
    }
    if (!raw || raw.startsWith("# 示例预览")) {
      toast("预览区和剪贴板均无调研内容，请先复制 Gemini 回答");
      return;
    }
    const firstHeading = raw.split("\n").find((l) => /^#{1,3}\s+/.test(l.trim()));
    const defaultTitle = firstHeading
      ? firstHeading.replace(/^#{1,3}\s+/, "").trim().slice(0, 60)
      : "Gemini 调研结论";
    try {
      const res = await api("/api/cooperation/sync/save-research-note", {
        method: "POST",
        body: JSON.stringify({
          title: defaultTitle,
          content: raw,
          append,
          also_link_handoff: false,
        }),
      });
      if (res.handoff_prompt) {
        await H().copyText?.(res.handoff_prompt).catch(() => {});
      }
      toast(
        (res.appended ? "已追加到 " : "已落盘 ") +
          (res.filename || "RESEARCH_NOTE.md") +
          "（已复制 Antigravity 直读指令）",
      );
      refreshWorkspaceBar();
      if (document.getElementById("view-changes")?.classList.contains("active")) {
        refreshChangesTab();
      }
    } catch (err) {
      toast("保存调研笔记失败：" + err.message);
    }
  }

  async function openHandoffDialog() {
    const dlg = document.getElementById("handoffDialog");
    const ta = document.getElementById("handoffMdInput");
    const statusEl = document.getElementById("handoffStatusBox");
    if (!dlg || !ta) return;
    if (!activeWorkspace.active_workspace) {
      toast("请先绑定当前项目工作区");
      return;
    }
    if (statusEl) statusEl.textContent = "";
    try {
      const res = await api("/api/cooperation/handoff/preview", { method: "POST", body: JSON.stringify({}) });
      ta.value = res.handoff_markdown || "";
      if (statusEl && res.has_research_note) {
        statusEl.textContent = "检测到工作区存在 RESEARCH_NOTE.md，移交指令将自动引导对方先读调研结论。";
      }
      dlg.showModal();
    } catch (err) {
      toast("生成交接预览失败：" + err.message);
    }
  }

  // ===== GLOBAL BRIDGES FOR SWIFT & WEB.JS =====
  window.__injectErrorToQueue = (errText) => {
    const clean = String(errText || "").trim();
    if (!clean) return;
    const wsMeta = activeWorkspace.active_workspace
      ? `工作区：\`${activeWorkspace.active_workspace}\`（分支：\`${activeWorkspace.git_branch || "N/A"}\`）\n`
      : "";
    addAttachedChip({
      kind: "terminal_error",
      label: "+ 捕获报错堆栈",
      text: wsMeta + "```text\n" + clean.slice(0, 6000) + "\n```",
    });
    document.querySelector('.tab-btn[data-tab="queue"]')?.click();
    const input = document.getElementById("queueInput");
    if (input) {
      if (!input.value.trim()) input.value = "请分析上述报错并给出修复方案（或直接修复）：";
      input.focus();
    }
    toast("已捕获报错并附带当前工作区上下文 (↵ 发送)");
  };

  window.__injectScreenshotBase64 = (b64, name = "screenshot.png") => {
    if (!b64) return;
    document.querySelector('.tab-btn[data-tab="queue"]')?.click();
    if (H().setQueueImageFromBase64) {
      H().setQueueImageFromBase64(b64, name);
    }
  };

  window.__injectDroppedPaths = (paths) => {
    const list = Array.isArray(paths) ? paths : [paths];
    let added = 0;
    for (const p of list) {
      const clean = String(p || "").trim();
      if (!clean) continue;
      const ws = activeWorkspace.active_workspace || "";
      const rel = ws && clean.startsWith(ws + "/") ? clean.slice(ws.length + 1) : clean.split("/").pop();
      addAttachedChip({
        kind: "file",
        label: "@" + rel,
        path: clean,
        text: "参考文件/目录：`" + clean + "`",
      });
      added += 1;
    }
    if (added > 0) {
      document.querySelector('.tab-btn[data-tab="queue"]')?.click();
      toast("已将 " + added + " 个文件/目录转为 @路径胶囊");
    }
  };

  window.__onCooperationSseEvent = (eventName, payload) => {
    if (eventName === "tool_event" && payload) {
      const idx = recentToolEvents.findIndex((x) => x.id === payload.id);
      if (idx >= 0) recentToolEvents[idx] = payload;
      else recentToolEvents.unshift(payload);
      pruneOldToolEvents();
      if (recentToolEvents.length > 1000) recentToolEvents.length = 1000;
      renderBottomBar();
    } else if (eventName === "control_state" && payload?.control) {
      controlPaused = Boolean(payload.control.paused);
      renderBottomBar();
    } else if (eventName === "changes_updated") {
      refreshWorkspaceBar();
      if (document.getElementById("view-changes")?.classList.contains("active")) {
        refreshChangesTab();
      }
    } else if (eventName === "workspace_changed") {
      refreshWorkspaceBar().then(() => scheduleQueueAutomation({ workspaceChanged: true }));
    } else if (eventName === "verify_gate" && payload) {
      renderVerifyGate(payload);
    } else if (eventName === "external_sync") {
      document.getElementById("extSyncPill")?.classList.add("visible");
    }
  };

  window.__COOPERATION_HUD__ = {
    composeFinalMessage(rawText) {
      const clean = String(rawText || "").trim();
      if (!attachedChips.length) return clean;
      const prefix = attachedChips.map((c) => c.text).filter(Boolean).join("\n\n");
      return clean ? prefix + "\n\n" + clean : prefix;
    },
    async onPromptSubmitted(rawText, sessionKey) {
      if (rawText && rawText.trim()) {
        try {
          await api("/api/cooperation/history", {
            method: "POST",
            body: JSON.stringify({ session_key: sessionKey || getSessionKey(), content: rawText.trim() }),
          });
          loadHistoryForSession(sessionKey || getSessionKey());
        } catch {}
      }
      attachedChips = [];
      renderAttachedChips();
      const verifyInput = document.getElementById("queueVerifyCmd");
      if (verifyInput && autoVerifyValue && verifyInput.value.trim() === autoVerifyValue) {
        verifyInput.value = "";
      }
      autoVerifyValue = "";
      verifyManualOverride = false;
      pendingVerifyConfirm = null;
      newSessionAutoKey = "";
      updateAutoStatusBar();
      // Clear saved draft
      const k = sessionKey || getSessionKey();
      try { localStorage.removeItem(DRAFT_LS_PREFIX + k); } catch {}
      try {
        await api("/api/cooperation/drafts/" + encodeURIComponent(k), {
          method: "PUT",
          body: JSON.stringify({ content: "", attachments: [] }),
        });
      } catch {}
    },
    onSessionChanged(sessionKey) {
      loadHistoryForSession(sessionKey);
      loadDraftForSession(sessionKey);
      refreshVerifyGate(sessionKey);
      scheduleQueueAutomation({ includeText: Boolean(document.getElementById("queueInput")?.value.trim()) });
    },
    onQueueTargetChanged() {
      scheduleQueueAutomation({ includeText: Boolean(document.getElementById("queueInput")?.value.trim()) });
    },
    onQueueAutomationSettingsChanged() {
      scheduleQueueAutomation({ includeText: Boolean(document.getElementById("queueInput")?.value.trim()) });
    },
    enhancePreview: enhancePreviewDom,
    refreshChangesTab,
    activateProjectFolder,
    runVerifyGateIfConfigured: async (sessionKey, queueItemId) => {
      const cmd = (document.getElementById("vgCmdInput")?.value || "").trim();
      if (!cmd) return { skipped: true, passed: true };
      return runVerifyGate(sessionKey, queueItemId);
    },
    renderQuotaRoutingBanner(data) {
      const pop = document.getElementById("quotaPopover");
      if (!pop || !data?.routing_advice?.summary) return;
      if (pop.querySelector(".quota-routing-banner")) return;
      const banner = document.createElement("div");
      banner.className = "quota-routing-banner";
      banner.textContent = data.routing_advice.summary;
      const head = pop.querySelector(".quota-pop-head");
      if (head) head.insertAdjacentElement("afterend", banner);
      else pop.prepend(banner);
    },
  };

  // ===== WIRE UI EVENT LISTENERS =====
  function initHud() {
    // Workspace switcher
    const wsBtn = document.getElementById("btnWsSwitch");
    const wsPop = document.getElementById("wsPopover");
    if (wsBtn && wsPop) {
      wsBtn.onclick = (e) => {
        e.stopPropagation();
        wsPop.classList.toggle("open");
        if (wsPop.classList.contains("open")) renderWorkspacePopover();
      };
      document.addEventListener("click", (e) => {
        if (wsPop.classList.contains("open") && !e.target.closest(".ws-switch-wrap")) {
          wsPop.classList.remove("open");
        }
        const atPop = document.getElementById("atFilePopover");
        if (atPop?.classList.contains("open") && !e.target.closest(".ctx-quick-bar") && e.target.id !== "queueInput") {
          atPop.classList.remove("open");
        }
      });
    }

    const dirtyBtn = document.getElementById("wsDirtyBadge");
    if (dirtyBtn) {
      dirtyBtn.onclick = () => {
        document.querySelector('.tab-btn[data-tab="changes"]')?.click();
      };
    }

    const extPill = document.getElementById("extSyncPill");
    if (extPill) {
      extPill.onclick = async () => {
        try {
          const res = await api("/api/cooperation/sync/pull-summary", { method: "POST", body: JSON.stringify({}) });
          extPill.classList.remove("visible");
          addAttachedChip({
            kind: "handoff",
            label: "+ 外部 Agent 最新进展",
            text: res.summary,
          });
          document.querySelector('.tab-btn[data-tab="queue"]')?.click();
          toast("已拉取外部进展并附带到队列输入框");
        } catch (err) {
          toast("拉取外部进展失败：" + err.message);
        }
      };
    }

    document.getElementById("btnWsInitGit")?.addEventListener("click", initGitInWorkspace);
    document.getElementById("btnOpenHandoff")?.addEventListener("click", openHandoffDialog);

    // Folder-as-Project dialog folder picker button
    document.getElementById("btnPickFolderWorkspace")?.addEventListener("click", async () => {
      const inp = document.getElementById("ffWorkspacePath");
      try {
        const picked = await pickLocalFolder({
          initialPath: inp?.value?.trim() || activeWorkspace.active_workspace || "",
          prompt: "选择要绑定的项目文件夹",
          autoActivate: false,
        });
        if (!picked.cancelled && picked.path && inp) {
          inp.value = picked.path;
        }
      } catch (err) {
        toast("选择文件夹失败：" + err.message);
      }
    });

    // Quick context chips
    document.getElementById("btnChipAtFile")?.addEventListener("click", () => openAtFilePopover(""));
    document.getElementById("btnChipDiff")?.addEventListener("click", () => attachContextChipByKind("diff"));
    document.getElementById("btnChipTermErr")?.addEventListener("click", () => attachContextChipByKind("terminal_error"));
    document.getElementById("btnChipHandoff")?.addEventListener("click", () => attachContextChipByKind("handoff"));
    document.getElementById("btnChipResearchNote")?.addEventListener("click", () => attachContextChipByKind("research_note"));
    document.getElementById("btnChipRepoMap")?.addEventListener("click", () => toggleContextChipByKind("repo_map"));
    document.getElementById("btnChipHandoff2")?.addEventListener("click", () => toggleContextChipByKind("handoff"));

    // Reverse research note save (Preview tab)
    document.getElementById("btnSaveResearchNote")?.addEventListener("click", () => saveResearchNote({ append: false }));
    document.getElementById("btnAppendResearchNote")?.addEventListener("click", () => saveResearchNote({ append: true }));

    // Verify Gate controls
    document.getElementById("btnVgSave")?.addEventListener("click", async () => {
      try {
        const res = await api("/api/cooperation/verify-gate", {
          method: "PUT",
          body: JSON.stringify({
            session_key: getSessionKey(),
            verify_cmd: document.getElementById("vgCmdInput")?.value || "",
            max_retries: Number(document.getElementById("vgMaxRetries")?.value ?? 2),
            reset_retries: true,
            gate_status: "idle",
          }),
        });
        renderVerifyGate(res.run);
        toast("Verify Gate 配置已保存");
      } catch (err) {
        toast("保存失败：" + err.message);
      }
    });
    document.getElementById("btnVgRunNow")?.addEventListener("click", () => runVerifyGate(getSessionKey()));
    document.getElementById("btnImportPlan")?.addEventListener("click", openPlanImportDialog);

    document.getElementById("btnConfirmPlanImport")?.addEventListener("click", async () => {
      const checked = [...document.querySelectorAll("[data-plan-idx]:checked")].map((el) => Number(el.dataset.planIdx));
      if (!checked.length) return toast("请至少勾选 1 项任务");
      try {
        const res = await api("/api/cooperation/queue/import-plan", {
          method: "POST",
          body: JSON.stringify({
            preview: false,
            indices: checked,
            session_key: getSessionKey(),
            session_title: getSessionTitle(),
          }),
        });
        document.getElementById("planImportDialog")?.close();
        toast("已导入 " + res.imported_count + " 项 PLAN.md 任务到队列");
        H().loadState?.();
      } catch (err) {
        toast("导入失败：" + err.message);
      }
    });

    // Changes tab actions
    document.getElementById("btnRefreshChanges")?.addEventListener("click", refreshChangesTab);
    document.getElementById("btnRollbackTurn")?.addEventListener("click", async () => {
      const cpId = document.getElementById("checkpointSelect")?.value;
      if (!cpId) return toast("当前没有可回滚的 Turn Checkpoint");
      if (!confirm("确认将该轮 Checkpoint 中所有修改过的文件批量回滚到编辑前快照？")) return;
      try {
        const res = await api("/api/cooperation/changes/rollback", {
          method: "POST",
          body: JSON.stringify({ checkpoint_id: cpId }),
        });
        toast("已回滚 " + (res.restored?.length || 0) + " 个文件");
        refreshChangesTab();
        refreshWorkspaceBar();
      } catch (err) {
        toast("批量回滚失败：" + err.message);
      }
    });
    document.getElementById("btnCreateWsCheckpoint")?.addEventListener("click", async () => {
      const label = prompt("Checkpoint 名称（留空用时间）", "");
      if (label === null) return;
      try {
        const res = await api("/api/cooperation/changes/workspace-checkpoint", {
          method: "POST",
          body: JSON.stringify({ label: label.trim(), session_key: getSessionKey() }),
        });
        toast("已打 Checkpoint：" + (res.checkpoint?.label || "") + "（" + (res.checkpoint?.file_count || 0) + " 文件）");
        refreshChangesTab();
      } catch (err) {
        toast("打 Checkpoint 失败：" + err.message);
      }
    });
    document.getElementById("btnRollbackWsCheckpoint")?.addEventListener("click", async () => {
      const cpId = document.getElementById("wsCheckpointSelect")?.value;
      if (!cpId) return toast("当前没有可回滚的工作区 Checkpoint");
      const label = document.getElementById("wsCheckpointSelect")?.selectedOptions?.[0]?.textContent || cpId;
      if (!confirm("确认回滚到「" + label + "」？将覆盖当前工作区代码与 HANDOFF.md。")) return;
      if (!confirm("二次确认：回滚前会自动给当前状态打一个安全 Checkpoint 以便反悔。确定继续？")) return;
      try {
        const res = await api("/api/cooperation/changes/workspace-checkpoint-rollback", {
          method: "POST",
          body: JSON.stringify({ checkpoint_id: cpId, confirmed: true }),
        });
        if (!res.ok) return toast(res.message || "回滚未执行");
        if (res.context_text) {
          addAttachedChip({ kind: "checkpoint", label: "+ Checkpoint 上下文 (HANDOFF+RepoMap)", text: res.context_text });
        }
        const targetSel = document.getElementById("queueTargetSelect");
        if (targetSel) {
          targetSel.value = "new";
          targetSel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        document.querySelector('.tab-btn[data-tab="queue"]')?.click();
        if (!res.context_text) scheduleQueueAutomation({ forceHandoff: true, delay: 400 });
        toast("已回滚（恢复 " + (res.restored_count || 0) + " 文件，安全快照 " + (res.safety_checkpoint?.id || "-") + "），上下文已填入新会话");
        refreshChangesTab();
        refreshWorkspaceBar();
      } catch (err) {
        toast("回滚失败：" + err.message);
      }
    });
    document.getElementById("btnReviewDiffGemini")?.addEventListener("click", async () => {
      await attachContextChipByKind("diff");
      const qIn = document.getElementById("queueInput");
      if (qIn) qIn.value = "请帮我逐文件审查上述 Git Diff，重点检查逻辑漏洞、边界条件、安全隐患与回归风险：";
      document.querySelector('.tab-btn[data-tab="queue"]')?.click();
    });
    document.getElementById("btnCommitChanges")?.addEventListener("click", async () => {
      const msg = prompt("输入 Commit Message（留空取消）：", "");
      if (!msg || !msg.trim()) return;
      try {
        await api("/api/cooperation/changes/commit", {
          method: "POST",
          body: JSON.stringify({ message: msg.trim() }),
        });
        toast("Git 提交成功");
        refreshChangesTab();
        refreshWorkspaceBar();
      } catch (err) {
        toast("提交失败：" + err.message);
      }
    });

    // Bottom bar & drawer
    document.getElementById("btnHudTicker")?.addEventListener("click", () => {
      drawerOpen = !drawerOpen;
      document.getElementById("hudDrawer")?.classList.toggle("open", drawerOpen);
      if (drawerOpen) {
        renderDrawerBody();
        if (drawerTab === "terminal") refreshMiniTerminal();
      }
    });
    document.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
      btn.onclick = () => {
        drawerTab = btn.dataset.drawerTab;
        document.querySelectorAll("[data-drawer-tab]").forEach((b) => b.classList.toggle("primary", b === btn));
        renderDrawerBody();
        if (drawerTab === "terminal") refreshMiniTerminal();
      };
    });
    document.getElementById("btnHudEstop")?.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        if (controlPaused) {
          const res = await api("/api/cooperation/control/resume", { method: "POST", body: JSON.stringify({}) });
          controlPaused = Boolean(res.control?.paused);
          toast("已解除急停，工具恢复正常");
        } else {
          const res = await api("/api/cooperation/control/estop", {
            method: "POST",
            body: JSON.stringify({ reason: "浮窗一键急停" }),
          });
          controlPaused = Boolean(res.control?.paused);
          toast("急停已激活（中断 " + (res.interrupted || 0) + " 个 shell 进程）");
        }
        renderBottomBar();
      } catch (err) {
        toast("操作失败：" + err.message);
      }
    });

    // Handoff dialog execute
    document.getElementById("btnExecuteHandoff")?.addEventListener("click", async () => {
      const engine = document.getElementById("handoffEngineSelect")?.value || "desktop";
      const md = document.getElementById("handoffMdInput")?.value || "";
      const promptText = document.getElementById("handoffPromptInput")?.value || "";
      const statusBox = document.getElementById("handoffStatusBox");
      if (engine !== "copy" && !confirm("确认先写入 HANDOFF.md，再将任务移交给 " + (engine === "desktop" ? "Antigravity Desktop" : "Antigravity CLI (agy)") + "？")) {
        return;
      }
      try {
        const res = await api("/api/cooperation/handoff/execute", {
          method: "POST",
          body: JSON.stringify({
            engine,
            handoff_markdown: md,
            prompt: promptText,
            user_confirmed: true,
          }),
        });
        if (engine === "copy") {
          await H().copyText?.(res.copy_text || md);
          toast("已写入 HANDOFF.md 并复制完整交接指令到剪贴板");
          document.getElementById("handoffDialog")?.close();
          return;
        }
        const taskId = res.task?.task_id || "latest";
        toast("已写入 HANDOFF.md 并移交（任务 " + taskId + "）");
        if (statusBox) statusBox.textContent = "已移交 " + engine + "，任务 ID: " + taskId + "（追踪中…）";
        clearInterval(activeHandoffPoll);
        activeHandoffPoll = setInterval(async () => {
          try {
            const st = await api("/api/cooperation/handoff/status?engine=" + encodeURIComponent(engine) + "&task_id=" + encodeURIComponent(taskId));
            const s = st?.status?.status || st?.status?.state || "running";
            if (statusBox) statusBox.textContent = "外部任务 " + taskId + " 状态：" + s;
            if (["completed", "failed", "cancelled"].includes(String(s).toLowerCase())) {
              clearInterval(activeHandoffPoll);
            }
          } catch {}
        }, 5000);
      } catch (err) {
        toast("移交失败：" + err.message);
      }
    });

    clearAllLocalDrafts();
    bindQueueInputEnhancements();
    bindQueueAutomation();
    initCustomSelectSystem();
    refreshWorkspaceBar();
    loadInitialControlAndTools();
    if (window.__COOPERATION_HUD__) {
      window.__COOPERATION_HUD__.refreshToolsAndControl = loadInitialControlAndTools;
      window.__COOPERATION_HUD__.pickLocalFolder = pickLocalFolder;
    }
    loadHistoryForSession(getSessionKey());
    refreshVerifyGate(getSessionKey());
    scheduleQueueAutomation({ delay: 900 });
    pollExternalSyncStatus();
    setInterval(() => {
      if (!document.hidden) {
        pollExternalSyncStatus();
        renderBottomBar();
      }
    }, 15000);
  }

  // ===== 9. UNIFIED CUSTOM SELECT (REPLACES ALL NATIVE <select> WITH PORTAL + AUTO-FLIP + SCROLL) =====
  function initCustomSelectSystem() {
    if (window.__COOPERATION_CUSTOM_SELECT_INIT__) return;
    window.__COOPERATION_CUSTOM_SELECT_INIT__ = true;

    const MAX_POPOVER_HEIGHT = 240;
    const VIEWPORT_MARGIN = 12;
    const POPOVER_GAP = 6;
    const CHEVRON_SVG =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

    const nativeValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    const nativeSelectedIndexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");

    const enhancedMap = new WeakMap();
    let activeCtx = null; // { sel, trigger, popover, optionEls, activeIdx }

    function closeActivePopover({ restoreFocus = false } = {}) {
      if (!activeCtx) return;
      const { sel, trigger, popover } = activeCtx;
      activeCtx = null;
      trigger.setAttribute("aria-expanded", "false");
      popover.remove();
      sel.dispatchEvent(new Event("blur", { bubbles: false }));
      if (restoreFocus && trigger.isConnected) {
        trigger.focus();
      }
    }

    function positionActivePopover() {
      if (!activeCtx) return;
      const { trigger, popover } = activeCtx;
      if (!trigger.isConnected) {
        closeActivePopover();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        closeActivePopover();
        return;
      }
      const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - VIEWPORT_MARGIN;
      const openUpward = spaceBelow < Math.min(MAX_POPOVER_HEIGHT, 180) && spaceAbove > spaceBelow;
      const availableHeight = openUpward ? spaceAbove - POPOVER_GAP : spaceBelow - POPOVER_GAP;
      const finalMaxHeight = Math.max(120, Math.min(MAX_POPOVER_HEIGHT, availableHeight));
      const width = Math.min(Math.max(rect.width, 190), 360, window.innerWidth - VIEWPORT_MARGIN * 2);
      const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), window.innerWidth - width - VIEWPORT_MARGIN);

      popover.style.left = Math.round(left) + "px";
      popover.style.width = Math.round(width) + "px";
      popover.style.maxHeight = Math.round(finalMaxHeight) + "px";
      if (openUpward) {
        popover.style.top = "";
        popover.style.bottom = Math.round(window.innerHeight - rect.top + POPOVER_GAP) + "px";
      } else {
        popover.style.bottom = "";
        popover.style.top = Math.round(rect.bottom + POPOVER_GAP) + "px";
      }
    }

    function syncTriggerFromSelect(sel) {
      const ctx = enhancedMap.get(sel);
      if (!ctx) return;
      const { trigger, labelEl } = ctx;

      // Sync visibility with native select inline display/hidden
      const isHidden = sel.hidden || sel.style.display === "none";
      trigger.style.display = isHidden ? "none" : "";
      if (isHidden && activeCtx && activeCtx.sel === sel) {
        closeActivePopover();
      }

      // Sync disabled & accessibility attributes
      trigger.disabled = Boolean(sel.disabled);
      const ariaLbl = sel.getAttribute("aria-label");
      if (ariaLbl) trigger.setAttribute("aria-label", ariaLbl);

      // Sync sizing / typography inline hints if present
      if (sel.style.maxWidth) trigger.style.maxWidth = sel.style.maxWidth;
      if (sel.style.width) trigger.style.width = sel.style.width;
      if (sel.style.fontSize) trigger.style.fontSize = sel.style.fontSize;
      if (sel.style.padding) trigger.style.padding = sel.style.padding;

      // Sync selected option label
      const selectedOpt = sel.selectedOptions?.[0] || sel.options?.[sel.selectedIndex] || sel.options?.[0] || null;
      const text = selectedOpt ? String(selectedOpt.textContent || "").trim() : "请选择";
      labelEl.textContent = text || "请选择";
      trigger.title = text || sel.title || "";
    }

    function buildPopoverOptions(sel, popover) {
      popover.innerHTML = "";
      const optionEls = [];
      const currentVal = sel.value;

      const appendOption = (opt) => {
        const rawText = String(opt.textContent || "").trim();
        const badge = opt.dataset?.badge || "";
        const isSelected = opt.value === currentVal && !opt.disabled;

        const row = document.createElement("div");
        row.className = "app-select-option";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", isSelected ? "true" : "false");
        if (opt.disabled) row.setAttribute("aria-disabled", "true");
        row.dataset.value = opt.value;
        row.title = badge ? (rawText + " (" + badge + ")") : rawText;

        const textSpan = document.createElement("span");
        textSpan.className = "app-select-option-text";
        textSpan.textContent = rawText;
        row.appendChild(textSpan);

        const rightSlot = document.createElement("span");
        rightSlot.className = "app-select-option-right";
        if (badge) {
          const badgeEl = document.createElement("span");
          badgeEl.className = "app-select-option-badge";
          badgeEl.textContent = badge;
          rightSlot.appendChild(badgeEl);
        }
        const checkEl = document.createElement("span");
        checkEl.className = "app-select-option-check";
        checkEl.setAttribute("aria-hidden", "true");
        checkEl.textContent = isSelected ? "✓" : "";
        rightSlot.appendChild(checkEl);
        row.appendChild(rightSlot);

        row.addEventListener("mouseenter", () => {
          if (opt.disabled || !activeCtx) return;
          setActiveOptionIndex(optionEls.indexOf(row));
        });
        row.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (opt.disabled) return;
          selectOptionValue(sel, opt.value);
        });

        popover.appendChild(row);
        if (!opt.disabled) optionEls.push(row);
      };

      const children = Array.from(sel.children || []);
      if (!children.length) {
        const empty = document.createElement("div");
        empty.className = "app-select-empty";
        empty.textContent = "暂无可选项";
        popover.appendChild(empty);
        return optionEls;
      }

      for (const child of children) {
        if (child.tagName === "OPTGROUP") {
          const grpOpts = Array.from(child.children || []).filter((c) => c.tagName === "OPTION");
          if (!grpOpts.length) continue;
          const grpLbl = document.createElement("div");
          grpLbl.className = "app-select-group-label";
          grpLbl.textContent = child.label || "";
          grpLbl.title = child.label || "";
          popover.appendChild(grpLbl);
          for (const opt of grpOpts) appendOption(opt);
        } else if (child.tagName === "OPTION") {
          appendOption(child);
        }
      }
      return optionEls;
    }

    function setActiveOptionIndex(nextIdx) {
      if (!activeCtx || !activeCtx.optionEls.length) return;
      const len = activeCtx.optionEls.length;
      const clamped = ((nextIdx % len) + len) % len;
      activeCtx.optionEls.forEach((el, i) => {
        if (i === clamped) el.setAttribute("data-active", "true");
        else el.removeAttribute("data-active");
      });
      activeCtx.activeIdx = clamped;
      activeCtx.optionEls[clamped]?.scrollIntoView({ block: "nearest" });
    }

    function selectOptionValue(sel, val) {
      const changed = sel.value !== val;
      if (nativeValueDesc?.set) {
        nativeValueDesc.set.call(sel, val);
      } else {
        sel.value = val;
      }
      syncTriggerFromSelect(sel);
      closeActivePopover({ restoreFocus: true });
      if (changed) {
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }

    function openPopoverForSelect(sel) {
      const ctx = enhancedMap.get(sel);
      if (!ctx) return;
      const { trigger } = ctx;
      if (trigger.disabled) return;

      if (activeCtx && activeCtx.sel === sel) {
        closeActivePopover({ restoreFocus: true });
        return;
      }
      closeActivePopover();

      sel.dispatchEvent(new Event("focus", { bubbles: false }));

      const popover = document.createElement("div");
      popover.className = "app-select-popover";
      popover.setAttribute("role", "listbox");
      popover.addEventListener("mousedown", (e) => e.stopPropagation());
      popover.addEventListener("click", (e) => e.stopPropagation());

      const optionEls = buildPopoverOptions(sel, popover);
      const hostDialog = trigger.closest("dialog[open]");
      const portalRoot = hostDialog || document.body;
      portalRoot.appendChild(popover);

      trigger.setAttribute("aria-expanded", "true");
      const selectedIdx = optionEls.findIndex((el) => el.getAttribute("aria-selected") === "true");
      activeCtx = { sel, trigger, popover, optionEls, activeIdx: selectedIdx >= 0 ? selectedIdx : 0 };
      positionActivePopover();

      if (selectedIdx >= 0) {
        setActiveOptionIndex(selectedIdx);
      }
    }

    function enhanceSelect(sel) {
      if (!sel || sel.tagName !== "SELECT") return;
      if (sel.dataset.appSelect === "1" || sel.dataset.nativeSelect === "1" || sel.multiple || Number(sel.size) > 1) return;
      if (enhancedMap.has(sel)) return;

      sel.dataset.appSelect = "1";

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "app-select-trigger";
      // Preserve layout-relevant classes from the original <select>
      sel.classList.forEach((cls) => {
        if (cls && cls !== "app-select-native") trigger.classList.add(cls);
      });
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");
      if (sel.id) trigger.dataset.forSelect = sel.id;

      const labelEl = document.createElement("span");
      labelEl.className = "app-select-trigger-label";
      const chevEl = document.createElement("span");
      chevEl.className = "app-select-chevron";
      chevEl.innerHTML = CHEVRON_SVG;
      trigger.appendChild(labelEl);
      trigger.appendChild(chevEl);

      sel.classList.add("app-select-native");
      sel.insertAdjacentElement("afterend", trigger);

      enhancedMap.set(sel, { trigger, labelEl });
      syncTriggerFromSelect(sel);

      // Intercept programmatic sel.value / sel.selectedIndex writes so trigger stays 100% in sync
      if (nativeValueDesc?.get && nativeValueDesc?.set) {
        try {
          Object.defineProperty(sel, "value", {
            configurable: true,
            get() {
              return nativeValueDesc.get.call(this);
            },
            set(v) {
              nativeValueDesc.set.call(this, v);
              syncTriggerFromSelect(this);
            },
          });
        } catch {}
      }
      if (nativeSelectedIndexDesc?.get && nativeSelectedIndexDesc?.set) {
        try {
          Object.defineProperty(sel, "selectedIndex", {
            configurable: true,
            get() {
              return nativeSelectedIndexDesc.get.call(this);
            },
            set(v) {
              nativeSelectedIndexDesc.set.call(this, v);
              syncTriggerFromSelect(this);
            },
          });
        } catch {}
      }

      trigger.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPopoverForSelect(sel);
      });

      trigger.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!activeCtx || activeCtx.sel !== sel) {
            openPopoverForSelect(sel);
          } else if (e.key === "ArrowDown") {
            setActiveOptionIndex(activeCtx.activeIdx + 1);
          } else if (e.key === "ArrowUp") {
            setActiveOptionIndex(activeCtx.activeIdx - 1);
          } else if (e.key === "Enter" || e.key === " ") {
            const cur = activeCtx.optionEls[activeCtx.activeIdx];
            if (cur) selectOptionValue(sel, cur.dataset.value ?? "");
          }
        } else if (e.key === "Escape" && activeCtx && activeCtx.sel === sel) {
          e.preventDefault();
          e.stopPropagation();
          closeActivePopover({ restoreFocus: true });
        }
      });

      sel.addEventListener("change", () => syncTriggerFromSelect(sel));

      const optObserver = new MutationObserver(() => {
        syncTriggerFromSelect(sel);
        if (activeCtx && activeCtx.sel === sel) {
          activeCtx.optionEls = buildPopoverOptions(sel, activeCtx.popover);
          positionActivePopover();
        }
      });
      optObserver.observe(sel, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["style", "class", "disabled", "hidden", "aria-label", "selected", "label"],
      });
    }

    function enhanceAllSelects(root = document) {
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll("select").forEach(enhanceSelect);
    }

    // Global outside-click, keyboard, resize, and scroll listeners
    document.addEventListener("mousedown", (e) => {
      if (!activeCtx) return;
      if (activeCtx.trigger.contains(e.target) || activeCtx.popover.contains(e.target)) return;
      closeActivePopover();
    }, true);

    document.addEventListener("keydown", (e) => {
      if (!activeCtx) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeActivePopover({ restoreFocus: true });
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveOptionIndex(activeCtx.activeIdx + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveOptionIndex(activeCtx.activeIdx - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const cur = activeCtx.optionEls[activeCtx.activeIdx];
        if (cur) selectOptionValue(activeCtx.sel, cur.dataset.value ?? "");
      }
    });

    window.addEventListener("resize", () => {
      if (activeCtx) positionActivePopover();
    }, { passive: true });

    window.addEventListener("scroll", (e) => {
      if (!activeCtx) return;
      if (e.target && activeCtx.popover.contains(e.target)) return;
      positionActivePopover();
    }, { passive: true, capture: true });

    // Auto-enhance dynamically injected <select> elements (e.g. quotaAccountSelect, pinGateTtlSel)
    const bodyObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length) {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.tagName === "SELECT") {
              enhanceSelect(node);
            } else if (node.querySelectorAll) {
              node.querySelectorAll("select").forEach(enhanceSelect);
            }
          }
        }
      }
      if (activeCtx && !activeCtx.sel.isConnected) {
        closeActivePopover();
      }
    });
    if (document.body) {
      bodyObserver.observe(document.body, { childList: true, subtree: true });
    }

    enhanceAllSelects(document);
    window.__COOPERATION_SELECT__ = {
      enhanceAllSelects,
      enhanceSelect,
      sync: syncTriggerFromSelect,
      close: closeActivePopover,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHud);
  } else {
    initHud();
  }
})();
