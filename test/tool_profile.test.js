import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_TOOL_PROFILE,
  TOOL_PROFILE_OPTIONS,
  parseEnvFileProfile,
  readCurrentToolProfile,
  resolveToolProfile,
  updateEnvContentProfile,
  writeToolProfileToEnvFile,
} from "../src/tool_profile.js";

// default + fallback: unset/invalid -> dev-coding, never silently full
assert.equal(DEFAULT_TOOL_PROFILE, "dev-coding");
assert.equal(resolveToolProfile(undefined), "dev-coding");
assert.equal(resolveToolProfile(""), "dev-coding");
assert.equal(resolveToolProfile("coding"), "dev-coding");
assert.equal(resolveToolProfile("FULL"), "full");
assert.equal(resolveToolProfile(" dev-coding "), "dev-coding");
for (const p of ["full", "dev", "dev-coding", "minimal", "cooperation"]) {
  assert.equal(resolveToolProfile(p), p);
}

// .env update: existing active line replaced in place, others preserved
let out = updateEnvContentProfile("A=1\nMAC_MCP_TOOL_PROFILE=full\nB=2\n", "dev-coding");
assert.equal(out, "A=1\nMAC_MCP_TOOL_PROFILE=dev-coding\nB=2\n");
// commented line uncommented in place
out = updateEnvContentProfile("# MAC_MCP_TOOL_PROFILE=full\nB=2\n", "minimal");
assert.equal(out, "MAC_MCP_TOOL_PROFILE=minimal\nB=2\n");
// missing key appended, other content preserved
out = updateEnvContentProfile("A=1\n", "cooperation");
assert.equal(out, "A=1\nMAC_MCP_TOOL_PROFILE=cooperation\n");
// empty file
out = updateEnvContentProfile("", "full");
assert.equal(out, "MAC_MCP_TOOL_PROFILE=full\n");
// active line wins over commented duplicate
out = updateEnvContentProfile("# MAC_MCP_TOOL_PROFILE=full\nMAC_MCP_TOOL_PROFILE=dev\n", "minimal");
assert.equal(parseEnvFileProfile(out), "minimal");

// parse: commented/absent -> null
assert.equal(parseEnvFileProfile("# MAC_MCP_TOOL_PROFILE=full\n"), null);
assert.equal(parseEnvFileProfile("A=1\n"), null);
assert.equal(parseEnvFileProfile('MAC_MCP_TOOL_PROFILE="full"\n'), "full");

// write + read round-trip in a temp env file
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-profile-"));
const envPath = path.join(dir, ".env");
fs.writeFileSync(envPath, "# keep me\nOTHER=1\n# MAC_MCP_TOOL_PROFILE=full\n");
assert.equal(readCurrentToolProfile(envPath), resolveToolProfile(process.env.MAC_MCP_TOOL_PROFILE));
writeToolProfileToEnvFile("full", envPath);
assert.equal(readCurrentToolProfile(envPath), "full");
const written = fs.readFileSync(envPath, "utf8");
assert.ok(written.includes("# keep me") && written.includes("OTHER=1"), "other .env lines preserved");
writeToolProfileToEnvFile("dev-coding", envPath);
assert.equal(readCurrentToolProfile(envPath), "dev-coding");
// invalid value in file -> default, not full
fs.writeFileSync(envPath, "MAC_MCP_TOOL_PROFILE=coding\n");
assert.equal(readCurrentToolProfile(envPath), "dev-coding");
fs.rmSync(dir, { recursive: true, force: true });

// option tool counts match the real catalog totals (drift guard)
const { getMcpToolCatalog } = await import("../src/server.js");
const prev = process.env.MAC_MCP_TOOL_PROFILE;
for (const opt of TOOL_PROFILE_OPTIONS) {
  process.env.MAC_MCP_TOOL_PROFILE = opt.value;
  const catalog = getMcpToolCatalog();
  assert.equal(catalog.total, opt.tool_count, `${opt.value} tool_count drift: catalog=${catalog.total} option=${opt.tool_count}`);
  assert.equal(catalog.profile, opt.value);
}
// unset env -> dev-coding catalog (28)
delete process.env.MAC_MCP_TOOL_PROFILE;
assert.equal(getMcpToolCatalog().profile, "dev-coding");
assert.equal(getMcpToolCatalog().total, 28);
if (prev === undefined) delete process.env.MAC_MCP_TOOL_PROFILE;
else process.env.MAC_MCP_TOOL_PROFILE = prev;


// HUD dropdown regression guard: the menu must be portaled to <body>.
// .mcp-fold has backdrop-filter (containing block for fixed descendants) +
// overflow:hidden, so a fixed menu left inside the fold opens invisibly
// (user-reported "click does nothing" after the move to the MCP tab).
const { renderCooperationHtml } = await import("../src/cooperation/web_html.js");
const hudHtml = renderCooperationHtml("test-token");
assert.equal((hudHtml.match(/id="btnToolProfile"/g) || []).length, 1, "exactly one profile button");
assert.equal((hudHtml.match(/id="toolProfileMenu"/g) || []).length, 1, "exactly one profile menu");
const mcpViewAt = hudHtml.indexOf('id="view-mcp"');
const profileBtnAt = hudHtml.indexOf('id="btnToolProfile"');
const catalogAt = hudHtml.indexOf('id="mcpFoldCatalog"');
assert.ok(mcpViewAt !== -1 && profileBtnAt > mcpViewAt && profileBtnAt < catalogAt,
  "profile dropdown lives in MCP tab above the tool catalog");
assert.ok(hudHtml.includes("document.body.appendChild(toolProfileMenuEl)"),
  "profile menu is portaled to body so backdrop-filter/overflow ancestors cannot clip it");
assert.ok(hudHtml.includes('closest?.("#toolProfileMenu")'),
  "outside-click close check accounts for the portaled menu");
assert.ok(hudHtml.includes('getElementById("btnToolProfile")?.addEventListener("click"'),
  "profile button click handler is bound");

console.log("tool_profile.test.js: all assertions passed");
