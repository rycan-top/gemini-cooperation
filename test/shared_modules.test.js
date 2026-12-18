import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createDbRepository, normalizeDbTags, parseDbJsonArray } from "../src/cooperation/db_shared.js";
import { COOPERATION_TABS, isOptionalTab } from "../src/cooperation/web_shared.js";

test("db_shared: parseJsonArray & normalizeTags", () => {
  assert.deepEqual(parseDbJsonArray('["a","b"]'), ["a", "b"]);
  assert.deepEqual(parseDbJsonArray("invalid"), []);
  assert.deepEqual(normalizeDbTags([" ai ", "", "ai", "mcp"]), ["ai", "mcp"]);
});

test("db_shared: createDbRepository reads counts and rows safely", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT)");
  db.prepare("INSERT INTO items (id, name) VALUES (?, ?)").run("1", "alpha");
  const repo = createDbRepository(db, "items");
  assert.equal(repo.count(), 1);
  const row = repo.getById("1");
  assert.equal(row?.id, "1");
  assert.equal(row?.name, "alpha");
  assert.equal(repo.getById("missing"), null);
  db.close();
});

test("web_shared: tab metadata & optional module flags", () => {
  assert.ok(COOPERATION_TABS.includes("quota"));
  assert.equal(isOptionalTab("news"), true);
  assert.equal(isOptionalTab("mcp"), true);
  assert.equal(isOptionalTab("quota"), false);
  assert.equal(isOptionalTab("queue"), false);
});
