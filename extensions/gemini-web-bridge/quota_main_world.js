/**
 * MAIN-world silent quota reader on https://gemini.google.com/*
 * Replays Gemini's own `/usage` batchexecute RPC (rpcid jSf9Qc) using the logged-in page's
 * native WIZ_global_data tokens so Cooperation gets exact 5h & Weekly percentages in the background
 * without opening /usage or stealing focus.
 */
(function () {
  if (window.__macMcpQuotaMainInstalled) return;
  window.__macMcpQuotaMainInstalled = true;

  var SRC = "macmcp-quota-main";
  var CMD = "macmcp-quota-cmd";
  var origFetch = typeof window.fetch === "function" ? window.fetch : null;
  var DEFAULT_RPCID = "jSf9Qc";

  function post(type, payload) {
    try {
      window.postMessage({ source: SRC, type: type, payload: payload }, location.origin);
    } catch {}
  }

  function decodeBatchExecute(text) {
    var out = [];
    var lines = String(text || "").split("\n");
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line || line[0] !== "[") continue;
      try {
        var outer = JSON.parse(line);
        if (!Array.isArray(outer)) continue;
        for (var j = 0; j < outer.length; j += 1) {
          var row = outer[j];
          if (!Array.isArray(row) || row[0] !== "wrb.fr" || typeof row[1] !== "string") continue;
          var inner = null;
          if (typeof row[2] === "string") {
            try { inner = JSON.parse(row[2]); } catch {}
          }
          out.push({ rpcid: row[1], payload: inner });
        }
      } catch {}
    }
    return out;
  }

  function readMetricTuple(m) {
    if (!Array.isArray(m) || m.length < 4) return null;
    var fraction = m[1];
    var period = m[2];
    var resetWrap = m[3];
    if (typeof fraction !== "number" || fraction < 0 || fraction > 1.5) return null;
    if (typeof period !== "number") return null;
    if (!Array.isArray(resetWrap) || !Array.isArray(resetWrap[0])) return null;
    var epoch = resetWrap[0][0];
    if (typeof epoch !== "number" || epoch < 1600000000) return null;
    return {
      period: period,
      metric: { percent: Math.round(fraction * 100), resetEpoch: epoch },
    };
  }

  function parseUsageFromRpc(text) {
    var frames = decodeBatchExecute(text);
    for (var i = 0; i < frames.length; i += 1) {
      var payload = frames[i].payload;
      if (!Array.isArray(payload)) continue;
      for (var j = 0; j < payload.length; j += 1) {
        var arr = payload[j];
        if (!Array.isArray(arr)) continue;
        var daily = null;
        var weekly = null;
        for (var k = 0; k < arr.length; k += 1) {
          var parsed = readMetricTuple(arr[k]);
          if (!parsed) continue;
          if (parsed.period === 1) daily = parsed.metric;
          if (parsed.period === 2) weekly = parsed.metric;
        }
        if (daily || weekly) return { daily: daily, weekly: weekly };
      }
    }
    return null;
  }

  function replayUsageRpc() {
    try {
      var wiz = window.WIZ_global_data || {};
      var at = wiz.SNlM0e;
      var bl = wiz.cfb2h;
      var fsid = wiz.FdrFJe;
      if (!at || !origFetch) return;
      var match = location.pathname.match(/^\/u\/\d+(?=\/|$)/);
      var accountPrefix = match ? match[0] : "";
      var sourcePath = accountPrefix + "/usage";
      var freq = JSON.stringify([[[DEFAULT_RPCID, "[]", null, "generic"]]]);
      var reqBody = "f.req=" + encodeURIComponent(freq) + "&at=" + encodeURIComponent(at) + "&";
      var reqid = 100000 + (Math.floor(performance.now()) % 800000);
      var url =
        location.origin +
        accountPrefix +
        "/_/BardChatUi/data/batchexecute?rpcids=" +
        encodeURIComponent(DEFAULT_RPCID) +
        "&source-path=" +
        encodeURIComponent(sourcePath) +
        "&bl=" +
        encodeURIComponent(bl || "") +
        "&f.sid=" +
        encodeURIComponent(fsid || "") +
        "&hl=en&_reqid=" +
        reqid +
        "&rt=c";

      origFetch
        .call(window, url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
          body: reqBody,
          credentials: "include",
        })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          var usage = parseUsageFromRpc(txt);
          if (usage) {
            post("usage-snapshot", { daily: usage.daily, weekly: usage.weekly });
          }
        })
        .catch(function () {});
    } catch {}
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window) return;
    if (ev.data && ev.data.source === CMD && ev.data.type === "refresh-usage") {
      replayUsageRpc();
    }
  });

  // Auto-run shortly after page bootstrap, then quietly every 15s (even in background tabs)
  setTimeout(replayUsageRpc, 3500);
  setInterval(function () {
    replayUsageRpc();
  }, 15000);
})();
