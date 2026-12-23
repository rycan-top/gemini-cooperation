/**
 * Passive entitlement quota collector for Google One Storage, Flow AI Credits, Colab CU & Jules.
 * Runs read-only in the background whenever the user has those official pages open in Chrome,
 * and pushes real parsed balances to http://127.0.0.1:3848/api/cooperation/quota/web-sync.
 */
(function () {
  if (window.__macMcpEntitlementCollector) return;
  window.__macMcpEntitlementCollector = true;

  var lastSig = "";

  function toGb(val, unit) {
    var n = Number(val);
    if (!Number.isFinite(n)) return null;
    var u = String(unit || "GB").toUpperCase();
    if (u === "TB") return Math.round(n * 1024 * 100) / 100;
    if (u === "MB") return Math.round((n / 1024) * 100) / 100;
    return Math.round(n * 100) / 100;
  }

  function parsePageEntitlements() {
    var host = location.hostname.toLowerCase();
    var text = (document.body?.innerText || "").replace(/\s+/g, " ");
    if (!text) return null;

    // 1. Google One Storage: "123.4 GB of 2 TB used" / "已使用 123.4 GB（共 2 TB）" / "123.4 GB / 2 TB"
    if (host.includes("one.google.com")) {
      var mEn = text.match(/(\d+(?:\.\d+)?)\s*(MB|GB|TB)\s*(?:of|\/)\s*(\d+(?:\.\d+)?)\s*(GB|TB)/i);
      var mZh = text.match(/已使用\s*(\d+(?:\.\d+)?)\s*(MB|GB|TB)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(GB|TB)/i);
      var m = mEn || mZh;
      if (m) {
        var usedGb = toGb(m[1], m[2]);
        var capGb = toGb(m[3], m[4]);
        if (usedGb !== null && capGb && capGb > 0) {
          var remPct = Math.max(0, Math.min(100, Math.round(((capGb - usedGb) / capGb) * 1000) / 10));
          return {
            google_one_storage: {
              used: usedGb,
              cap: capGb,
              pct: remPct,
              primary: "已用 " + m[1] + " " + m[2].toUpperCase() + " / " + m[3] + " " + m[4].toUpperCase(),
              detail: "自动采集自 one.google.com",
            },
          };
        }
      }
    }

    // 2. Flow / Whisk AI Credits (labs.google)
    if (host.includes("labs.google")) {
      var mFlow = text.match(/(\d[\d,]*)\s*(?:个\s*)?(?:Google\s*Flow\s*)?(?:AI\s*)?(?:credits?|积分|点数)\s*(?:remaining|left|可用|剩余)?/i);
      if (mFlow) {
        var rem = Number(mFlow[1].replace(/,/g, ""));
        if (Number.isFinite(rem) && rem >= 0 && rem <= 100000) {
          var mResetZh = text.match(/重置时间[：:\s]*(\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2})/);
          var mResetEn = text.match(/Resets?\s*(?:on|at)?[：:\s]*([A-Za-z]{3,9}\s+\d{1,2}(?:,\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)?)/i);
          var resetText = mResetZh ? ("重置时间：" + mResetZh[1]) : (mResetEn ? ("重置时间：" + mResetEn[1]) : "");
          return {
            flow_credits: {
              remaining: rem,
              primary: "剩余 " + rem.toLocaleString() + " 积分",
              ...(resetText ? { reset_text: resetText } : {}),
              detail: "自动采集自 labs.google",
            },
          };
        }
      }
    }

    // 3. Google Colab Compute Units
    if (host.includes("colab.research.google.com")) {
      var mCu = text.match(/(\d+(?:\.\d+)?)\s*(?:available\s*)?compute\s*units?/i) ||
                text.match(/可用计算单元[：:\s]*(\d+(?:\.\d+)?)/i);
      if (mCu) {
        var cu = Number(mCu[1]);
        if (Number.isFinite(cu) && cu >= 0 && cu <= 2000) {
          return {
            colab_cu: {
              remaining: cu,
              primary: "剩余 " + cu.toFixed(1) + " Compute Units",
              detail: "自动采集自 colab.research.google.com",
            },
          };
        }
      }
    }

    // 4. Jules daily tasks
    if (host.includes("jules.google.com")) {
      var mJules = text.match(/(\d+)\s*(?:of|\/)\s*(\d+)\s*(?:daily\s*)?tasks?/i);
      if (mJules) {
        var used = Number(mJules[1]);
        var cap = Number(mJules[2]);
        if (cap > 0) {
          return {
            jules_agent: {
              used: used,
              cap: cap,
              pct: Math.max(0, Math.min(100, Math.round(((cap - used) / cap) * 1000) / 10)),
              primary: "剩余 " + Math.max(0, cap - used) + " / " + cap + " 任务",
              detail: "自动采集自 jules.google.com",
            },
          };
        }
      }
    }

    return null;
  }

  function scanAndPush() {
    var entitlements = parsePageEntitlements();
    if (!entitlements) return;
    var sig = JSON.stringify(entitlements);
    if (sig === lastSig) return;
    lastSig = sig;
    try {
      chrome.runtime.sendMessage({ type: "gwb_quota_update", payload: { entitlements: entitlements } });
    } catch {}
  }

  setTimeout(scanAndPush, 2500);
  setInterval(function () {
    if (!document.hidden) scanAndPush();
  }, 30000);
})();
