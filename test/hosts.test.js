import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  buildKeepaliveCliCommand,
  buildKeepaliveRemoteCommand,
  buildSshCliCommand,
  deleteHost,
  getHostKeysDir,
  isLocalOrPrivateHost,
  listHosts,
  parseRemoteProbeOutput,
  parseScutilProxyOutput,
  parseSshCommand,
  probeHost,
  runDueHostKeepalives,
  runHostKeepalive,
  setHostKeepaliveConfig,
  upsertHost,
  validateHostInput,
} from "../src/cooperation/hosts.js";
import { getCooperationToken, handleCooperationRequest } from "../src/cooperation/web.js";

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gc-hosts-test-"));
process.env.GEMINI_COOPERATION_HOSTS_PATH = path.join(tmpDir, "hosts.json");
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpDir, "cooperation-hosts-test.db");

const mkLocal = (port = "") => `http://${["127", "0", "0", "1"].join(".")}${port ? `:${port}` : ""}`;

try {
  // 1. Validation & injection guards
  assert.throws(() => validateHostInput({ host: "evil.com; rm -rf /" }), /主机地址/);
  assert.throws(() => validateHostInput({ host: "-oProxyCommand=bad" }), /主机地址/);
  assert.throws(() => validateHostInput({ host: "us-lax01.altare.global", port: 99999 }), /端口/);
  assert.throws(() => validateHostInput({ host: "us-lax01.altare.global", user: "root;id" }), /用户名/);
  assert.throws(() => validateHostInput({ host: "us-lax01.altare.global", privateKey: "ssh-ed25519 AAAAC3Nza user@host" }), /公钥/);
  assert.throws(() => validateHostInput({ host: "us-lax01.altare.global", privateKey: "not-a-valid-key" }), /私钥格式/);

  const sampleInlineKey = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\r\n-----END OPENSSH PRIVATE KEY-----";
  const validInline = validateHostInput({
    name: "Altare Inline Key",
    host: "us-lax01.altare.global",
    port: 26332,
    user: "root",
    privateKey: sampleInlineKey,
  });
  assert.equal(validInline.keyPath, "");
  assert.ok(!validInline.privateKey.includes("\r"), "privateKey should normalize CRLF");

  const valid = validateHostInput({
    name: "Altare US-LAX",
    host: "us-lax01.altare.global",
    port: 26332,
    user: "root",
    keyPath: "~/.ssh/id_ed25519",
  });
  assert.equal(valid.host, "us-lax01.altare.global");
  assert.equal(valid.port, 26332);
  assert.equal(
    buildSshCliCommand(valid),
    process.platform === "win32"
      ? 'ssh -i "~/.ssh/id_ed25519" -p 26332 root@us-lax01.altare.global'
      : "ssh -i '~/.ssh/id_ed25519' -p 26332 root@us-lax01.altare.global",
  );

  // 2. CRUD persistence (including inline privateKey materialized to 0600 file & cleaned on delete)
  const added = upsertHost({
    name: "Altare US-LAX",
    host: "us-lax01.altare.global",
    port: 26332,
    user: "root",
    privateKey: sampleInlineKey,
  });
  assert.equal(listHosts().length, 1);
  assert.equal(added.host.name, "Altare US-LAX");
  assert.equal(added.host.keyPath, "");
  const materializedKeyFile = path.join(getHostKeysDir(), `${added.host.id}.key`);
  const keyText = await fsp.readFile(materializedKeyFile, "utf8");
  assert.ok(keyText.endsWith("\n"), "materialized key must end with newline for OpenSSH");
  assert.ok(buildSshCliCommand(added.host).includes(process.platform === "win32" ? `-i "${materializedKeyFile}"` : `-i '${materializedKeyFile}'`));

  // 3. Remote probe parser
  const sampleOut = [
    "===HOST===",
    "lax-vps-01",
    "===OS===",
    "Ubuntu 24.04.1 LTS",
    "===KERNEL===",
    "6.8.0-45-generic x86_64",
    "===UPTIME===",
    "90061.22 180000.00",
    "===LOAD===",
    "0.24 0.31 0.28 1/120 1234",
    "===CORES===",
    "2",
    "===CPU1===",
    "cpu  1000 0 200 8800 0 0 0 0 0 0",
    "===CPU2===",
    "cpu  1050 0 210 8940 0 0 0 0 0 0",
    "===MEM===",
    "MemTotal:        4096000 kB",
    "MemFree:         1024000 kB",
    "MemAvailable:    2048000 kB",
    "SwapTotal:       1024000 kB",
    "SwapFree:        1024000 kB",
    "===DISK===",
    "/dev/vda1 41943040 10485760 31457280 25% /",
    "===NET===",
    "104857600 52428800",
    "===PROCS===",
    "101 12.5 3.4 node",
    "202 2.1 1.0 nginx",
  ].join("\n");

  const parsed = parseRemoteProbeOutput(sampleOut);
  assert.equal(parsed.hostname, "lax-vps-01");
  assert.equal(parsed.osName, "Ubuntu 24.04.1 LTS");
  assert.equal(parsed.cpuCores, 2);
  // dt = 200, di = 140 => 30.0%
  assert.equal(parsed.cpuPercent, 30.0);
  assert.equal(parsed.memPercent, 50.0);
  assert.equal(parsed.diskPercent, 25);
  assert.equal(parsed.netRxBytes, 104857600);
  assert.equal(parsed.topProcesses.length, 2);
  assert.equal(parsed.topProcesses[0].command, "node");

  // 4. Mocked probeHost (inline privateKey writes temp 0600 file and cleans up afterward;
  // ControlPath must stay well under macOS 104-byte UNIX_PATH_MAX)
  let capturedKeyArg = "";
  let capturedControlPath = "";
  const snap1 = await probeHost(added.host, {
    execFileFn: async (bin, args) => {
      assert.equal(bin, "ssh");
      assert.ok(args.includes("26332"));
      assert.ok(args.includes("root@us-lax01.altare.global"));
      const ctlOpt = args.find((a) => typeof a === "string" && a.startsWith("ControlPath="));
      assert.ok(ctlOpt, "ssh args should include ControlPath");
      capturedControlPath = ctlOpt.slice("ControlPath=".length);
      assert.ok(capturedControlPath.length < 80, `ControlPath must stay < 80 bytes (got ${capturedControlPath.length}: ${capturedControlPath})`);
      const iIdx = args.indexOf("-i");
      assert.ok(iIdx >= 0, "ssh args should include -i for inline privateKey");
      capturedKeyArg = args[iIdx + 1];
      const tempContent = await fsp.readFile(capturedKeyArg, "utf8");
      assert.ok(tempContent.includes("BEGIN OPENSSH PRIVATE KEY"));
      assert.ok(tempContent.endsWith("\n"));
      return { stdout: sampleOut, stderr: "" };
    },
  });
  assert.equal(snap1.ok, true);
  assert.equal(snap1.status, "online");
  assert.equal(snap1.metrics.cpuPercent, 30.0);
  await assert.rejects(() => fsp.access(capturedKeyArg), "temp key file should be removed after probe");

  // 4b. System proxy parsing & auto ProxyCommand (non-TUN SSH) + LAN bypass + fallback to direct
  assert.equal(isLocalOrPrivateHost("192.168.1.5"), true);
  assert.equal(isLocalOrPrivateHost("10.0.0.2"), true);
  assert.equal(isLocalOrPrivateHost("my-mac.local"), true);
  assert.equal(isLocalOrPrivateHost("us-lax01.altare.global"), false);

  const parsedProxy = parseScutilProxyOutput(`
    <dictionary> {
      ExceptionsList : <array> {
        0 : 127.0.0.1
        1 : *.local
      }
      SOCKSEnable : 1
      SOCKSProxy : 127.0.0.1
      SOCKSPort : 7897
    }
  `);
  assert.deepEqual(parsedProxy, { type: "socks5", host: "127.0.0.1", port: 7897, exceptions: ["127.0.0.1", "*.local"] });

  const callsWithProxy = [];
  const snapProxy = await probeHost(added.host, {
    detectProxyFn: async () => ({ type: "socks5", host: "127.0.0.1", port: 7897, ...(process.platform === "win32" ? { winHelper: "C:\\Program Files\\Git\\mingw64\\bin\\connect.exe" } : {}) }),
    execFileFn: async (_bin, args) => {
      callsWithProxy.push(args);
      return { stdout: sampleOut, stderr: "" };
    },
  });
  assert.equal(snapProxy.ok, true);
  assert.ok(
    callsWithProxy[0].some((a) => a === (process.platform === "win32" ? "ProxyCommand=\"C:\\Program Files\\Git\\mingw64\\bin\\connect.exe\" -S 127.0.0.1:7897 %h %p" : "ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:7897 %h %p")),
    "public host should inject SOCKS5 ProxyCommand",
  );

  // Fallback to direct SSH if local proxy port refuses connection
  let fallbackCalls = 0;
  const snapFallback = await probeHost(added.host, {
    detectProxyFn: async () => ({ type: "socks5", host: "127.0.0.1", port: 7897, ...(process.platform === "win32" ? { winHelper: "C:\\Program Files\\Git\\mingw64\\bin\\connect.exe" } : {}) }),
    execFileFn: async (_bin, args) => {
      fallbackCalls += 1;
      if (fallbackCalls === 1) {
        const e = new Error("proxy down");
        e.stderr = "nc: connectx to 127.0.0.1 port 7897 (tcp) failed: Connection refused";
        throw e;
      }
      assert.ok(!args.some((a) => String(a).startsWith("ProxyCommand=")), "fallback retry must be direct");
      return { stdout: sampleOut, stderr: "" };
    },
  });
  assert.equal(snapFallback.ok, true);
  assert.equal(fallbackCalls, 2);

  // 5. HTTP routes & HUD static asset check
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", mkLocal());
    const handled = await handleCooperationRequest(req, res, url.pathname, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const token = getCooperationToken();

  try {
    const base = mkLocal(port);
    const html = await (await fetch(`${base}/cooperation`)).text();
    assert.ok(html.includes('data-tab="hosts"'), "HTML should include hosts tab");
    assert.ok(html.includes('id="view-hosts"'), "HTML should include view-hosts");
    assert.ok(html.includes("/cooperation/hud/hosts.js"), "HTML should load hosts.js");

    const jsRes = await fetch(`${base}/cooperation/hud/hosts.js`);
    assert.equal(jsRes.status, 200);
    const jsTxt = await jsRes.text();
    assert.ok(jsTxt.includes("__COOPERATION_HOSTS__"));

    const getRes = await (await fetch(`${base}/api/cooperation/hosts`)).json();
    assert.equal(getRes.ok, true);
    assert.equal(getRes.hosts.length, 1);

    const postRes = await (await fetch(`${base}/api/cooperation/hosts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cooperation-Token": token,
      },
      body: JSON.stringify({
        name: "Altare Keepalive VPS",
        sshCommand: "ssh -i ~/.ssh/id_ed25519 root@us-lax01.altare.global -p 26560",
        keepaliveEnabled: true,
      }),
    })).json();
    assert.equal(postRes.ok, true);
    assert.equal(postRes.hosts.length, 2);
    assert.equal(postRes.host.host, "us-lax01.altare.global");
    assert.equal(postRes.host.port, 26560);
    assert.equal(postRes.host.user, "root");
    assert.equal(postRes.host.keyPath, "~/.ssh/id_ed25519");
    assert.equal(postRes.host.keepaliveEnabled, true);
    assert.ok(postRes.host.keepaliveCommand.includes('date >> /root/keepalive.log; echo "alive $(hostname)" >> /root/keepalive.log'));

    // Toggle keepalive via HTTP route
    const toggleRes = await (await fetch(`${base}/api/cooperation/hosts/keepalive`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cooperation-Token": token,
      },
      body: JSON.stringify({ id: postRes.host.id, action: "toggle", enabled: false }),
    })).json();
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.host.keepaliveEnabled, false);

    const delRes = await (await fetch(`${base}/api/cooperation/hosts/${encodeURIComponent(postRes.host.id)}`, {
      method: "DELETE",
      headers: { "X-Cooperation-Token": token },
    })).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.hosts.length, 1);
  } finally {
    server.close();
  }

  // 6. SSH command parser + daily keepalive execution & 24h interval guard
  const parsedCmd = parseSshCommand("ssh -i ~/.ssh/id_ed25519 root@us-lax01.altare.global -p 26560");
  assert.deepEqual(parsedCmd, {
    user: "root",
    host: "us-lax01.altare.global",
    port: 26560,
    keyPath: "~/.ssh/id_ed25519",
  });
  const kaRemote = buildKeepaliveRemoteCommand(added.host);
  assert.ok(kaRemote.includes('date >> /root/keepalive.log; echo "alive $(hostname)" >> /root/keepalive.log'));
  assert.ok(buildKeepaliveCliCommand(added.host).includes("keepalive.log"));

  setHostKeepaliveConfig(added.host.id, { enabled: true, intervalHours: 24 });
  let kaCalls = 0;
  const due1 = await runDueHostKeepalives({
    nowMs: Date.now(),
    execFileFn: async (bin, args) => {
      kaCalls += 1;
      assert.equal(bin, "ssh");
      assert.ok(args[args.length - 1].includes('date >> /root/keepalive.log; echo "alive $(hostname)" >> /root/keepalive.log'));
      return { stdout: "alive us-lax01\n", stderr: "" };
    },
  });
  assert.equal(due1.length, 1);
  assert.equal(due1[0].ok, true);
  assert.equal(due1[0].output, "alive us-lax01");
  assert.equal(kaCalls, 1);

  // Within 24h window -> must NOT spam another SSH login!
  const due2 = await runDueHostKeepalives({
    nowMs: Date.now() + 3600_000,
    execFileFn: async () => { kaCalls += 1; return { stdout: "alive us-lax01\n", stderr: "" }; },
  });
  assert.equal(due2.length, 0);
  assert.equal(kaCalls, 1);

  // Explicit runHostKeepalive works on demand
  const manualKa = await runHostKeepalive(added.host, {
    execFileFn: async () => ({ stdout: "alive us-lax01\n", stderr: "" }),
  });
  assert.equal(manualKa.ok, true);
  assert.equal(listHosts()[0].lastKeepaliveOk, true);

  deleteHost(added.host.id);
  assert.equal(listHosts().length, 0);
  await assert.rejects(() => fsp.access(materializedKeyFile), "materialized key file should be deleted with host");

  console.log("PASS: hosts.test.js (validation, SSH cmd, CRUD, keepalive, probe parser, mocked SSH, HTTP routes & HUD)");
} finally {
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
