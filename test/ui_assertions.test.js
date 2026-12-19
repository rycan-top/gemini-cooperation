import assert from "node:assert/strict";
import {
  INSPECT_PAGE_SCRIPT,
  POPUP_MAX_HEIGHT,
  buildUiIssues,
} from "../src/tools/browser_check.js";

// Clean page: no issues
assert.deepEqual(buildUiIssues({
  viewport: { width: 1280, height: 800 },
  horizontal_overflow: false,
  native_selects: [],
  popups: [],
}), []);
assert.deepEqual(buildUiIssues({}), []);

// Visible native select -> NATIVE_SELECT_DETECTED
{
  const issues = buildUiIssues({
    viewport: { width: 1280, height: 800 },
    native_selects: [{ tag: "SELECT", id: "profile", rect: { left: 0, top: 0, right: 200, bottom: 32, width: 200, height: 32 } }],
    popups: [],
  });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "NATIVE_SELECT_DETECTED");
  assert.equal(issues[0].element.id, "profile");
}

// Popup extending past the viewport -> POPUP_OUT_OF_VIEWPORT
{
  const issues = buildUiIssues({
    viewport: { width: 450, height: 700 },
    native_selects: [],
    popups: [{
      tag: "DIV", selector: "div#menu", has_internal_scroll: true,
      rect: { left: 300, top: 100, right: 520, bottom: 380, width: 220, height: 280 },
    }],
  });
  assert.deepEqual(issues.map((i) => i.code), ["POPUP_OUT_OF_VIEWPORT"]);
}
// Popup below the fold also counts; flush with the edge does not
{
  const below = buildUiIssues({
    viewport: { width: 450, height: 700 },
    popups: [{ selector: "div#m", has_internal_scroll: true, rect: { left: 0, top: 600, right: 200, bottom: 760, width: 200, height: 160 } }],
  });
  assert.deepEqual(below.map((i) => i.code), ["POPUP_OUT_OF_VIEWPORT"]);
  const flush = buildUiIssues({
    viewport: { width: 450, height: 700 },
    popups: [{ selector: "div#m", has_internal_scroll: true, rect: { left: 0, top: 380, right: 450, bottom: 700, width: 450, height: 320 } }],
  });
  assert.deepEqual(flush, []);
}

// Height over 320 with no internal scroll -> POPUP_UNBOUNDED_HEIGHT
assert.equal(POPUP_MAX_HEIGHT, 320);
{
  const tall = buildUiIssues({
    viewport: { width: 1280, height: 900 },
    popups: [{ selector: "div#menu", has_internal_scroll: false, rect: { left: 0, top: 0, right: 240, bottom: 640, width: 240, height: 640 } }],
  });
  assert.deepEqual(tall.map((i) => i.code), ["POPUP_UNBOUNDED_HEIGHT"]);
  // Same height but internally scrollable: fine.
  const scrollable = buildUiIssues({
    viewport: { width: 1280, height: 900 },
    popups: [{ selector: "div#menu", has_internal_scroll: true, rect: { left: 0, top: 0, right: 240, bottom: 640, width: 240, height: 640 } }],
  });
  assert.deepEqual(scrollable, []);
  // Exactly 320 is within bounds.
  const atCap = buildUiIssues({
    viewport: { width: 1280, height: 900 },
    popups: [{ selector: "div#menu", has_internal_scroll: false, rect: { left: 0, top: 0, right: 240, bottom: 320, width: 240, height: 320 } }],
  });
  assert.deepEqual(atCap, []);
  // Both violations on one popup produce both codes.
  const both = buildUiIssues({
    viewport: { width: 450, height: 700 },
    popups: [{ selector: "div#menu", has_internal_scroll: false, rect: { left: 300, top: 200, right: 560, bottom: 900, width: 260, height: 700 } }],
  });
  assert.deepEqual(both.map((i) => i.code).sort(), ["POPUP_OUT_OF_VIEWPORT", "POPUP_UNBOUNDED_HEIGHT"]);
}

// Existing horizontal-overflow detection surfaces as a structured issue
{
  const issues = buildUiIssues({
    viewport: { width: 450, height: 700 },
    horizontal_overflow: true,
    scroll_width: 620,
    overflow_elements: [{ tag: "BUTTON", id: "x", right: 620 }],
  });
  assert.deepEqual(issues.map((i) => i.code), ["HORIZONTAL_OVERFLOW"]);
  assert.equal(issues[0].elements.length, 1);
}

// In-page script: collects the raw detections the builder consumes.
// (Visibility/position filtering runs in the browser; here we pin the
// script contract so a refactor cannot silently drop a detection.)
for (const probe of [
  'querySelectorAll("select")',
  "native_selects",
  "popups",
  "has_internal_scroll",
  "overflowY",
  "scrollHeight > el.clientHeight",
  "horizontal_overflow",
  '[role="listbox"]',
  '[class*="dropdown" i]',
]) {
  assert.ok(INSPECT_PAGE_SCRIPT.includes(probe), `inspect script missing: ${probe}`);
}
// Script is syntactically valid JS (compile only, never executed here).
assert.doesNotThrow(() => new Function(`return ${INSPECT_PAGE_SCRIPT}`));

console.log("ui_assertions.test.js: all assertions passed");
