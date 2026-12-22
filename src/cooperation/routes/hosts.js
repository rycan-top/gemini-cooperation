import {
  buildSshCliCommand,
  deleteHost,
  getCachedSnapshots,
  listHosts,
  openHostInTerminal,
  probeAllHosts,
  probeHost,
  upsertHost,
} from "../hosts.js";
import { readJsonBody, sendJson } from "./helpers.js";

/**
 * Local-only SSH Host Monitoring routes (/api/cooperation/hosts*).
 */
export async function handleHostsRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/hosts")) return false;

  if (pathname === "/api/cooperation/hosts" && req.method === "GET") {
    const hosts = listHosts().map((h) => ({ ...h, sshCommand: buildSshCliCommand(h) }));
    sendJson(res, 200, {
      ok: true,
      hosts,
      snapshots: getCachedSnapshots(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/hosts/metrics" && req.method === "GET") {
    const targetId = String(url?.searchParams?.get("id") || "").trim();
    const hosts = listHosts();
    if (targetId) {
      const target = hosts.find((h) => h.id === targetId);
      if (!target) {
        sendJson(res, 404, { ok: false, error: "主机不存在" });
        return true;
      }
      const snapshot = await probeHost(target);
      sendJson(res, 200, {
        ok: true,
        host: { ...target, sshCommand: buildSshCliCommand(target) },
        snapshot,
        snapshots: getCachedSnapshots(),
      });
      return true;
    }
    const snapshots = await probeAllHosts();
    sendJson(res, 200, {
      ok: true,
      hosts: hosts.map((h) => ({ ...h, sshCommand: buildSshCliCommand(h) })),
      snapshots,
    });
    return true;
  }

  if (pathname === "/api/cooperation/hosts" && req.method === "POST") {
    if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req);
      const { host, hosts } = upsertHost(body);
      sendJson(res, 200, {
        ok: true,
        host: { ...host, sshCommand: buildSshCliCommand(host) },
        hosts: hosts.map((h) => ({ ...h, sshCommand: buildSshCliCommand(h) })),
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || "保存主机配置失败" });
    }
    return true;
  }

  if (pathname === "/api/cooperation/hosts/test" && req.method === "POST") {
    if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req);
      let target = body;
      if (body?.id && !body?.host) {
        const found = listHosts().find((h) => h.id === String(body.id));
        if (!found) {
          sendJson(res, 404, { ok: false, error: "主机不存在" });
          return true;
        }
        target = found;
      }
      const snapshot = await probeHost(target, { updateCache: Boolean(body?.id), freshAuth: true });
      sendJson(res, 200, { ok: true, snapshot });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || "测试连接失败" });
    }
    return true;
  }

  if (pathname === "/api/cooperation/hosts/terminal" && req.method === "POST") {
    if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req);
      const found = listHosts().find((h) => h.id === String(body?.id || ""));
      if (!found) {
        sendJson(res, 404, { ok: false, error: "主机不存在" });
        return true;
      }
      const result = await openHostInTerminal(found);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || "打开终端失败" });
    }
    return true;
  }

  const delMatch = pathname.match(/^\/api\/cooperation\/hosts\/([^/]+)$/);
  if (delMatch && req.method === "DELETE") {
    if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
    const id = decodeURIComponent(delMatch[1]);
    const { deleted, hosts } = deleteHost(id);
    if (!deleted) {
      sendJson(res, 404, { ok: false, error: "主机不存在" });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      hosts: hosts.map((h) => ({ ...h, sshCommand: buildSshCliCommand(h) })),
    });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "unknown hosts route" });
  return true;
}
