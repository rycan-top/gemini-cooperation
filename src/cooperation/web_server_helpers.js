// HTTP response & loopback helpers extracted from web.js (PR-W1).

export function sendCooperationJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

export function isLoopbackRemoteAddress(remoteAddress = "") {
  const addr = String(remoteAddress || "").trim();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}
