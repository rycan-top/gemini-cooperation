import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  createDbRepository,
  normalizeDbTags,
  parseDbJsonArray,
} from "../src/cooperation/db_shared.js";
import {
  createPromptsRepository,
  createQueueRepository,
} from "../src/cooperation/db_repositories.js";
import { resolveCooperationDbPath } from "../src/cooperation/db_connection.js";
import { isLoopbackRemoteAddress } from "../src/cooperation/web_server_helpers.js";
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

test("db_repositories: prompts & queue repository counts", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE prompts (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE cooperation_queue (id TEXT PRIMARY KEY, status TEXT);
  `);
  db.prepare("INSERT INTO prompts (id, title) VALUES (?, ?)").run("p1", "Prompt 1");
  db.prepare("INSERT INTO cooperation_queue (id, status) VALUES (?, ?), (?, ?)").run(
    "q1",
    "pending",
    "q2",
    "done",
  );

  const promptsRepo = createPromptsRepository(db);
  const queueRepo = createQueueRepository(db);
  assert.equal(promptsRepo.count(), 1);
  assert.equal(queueRepo.countByStatus(), 2);
  assert.equal(queueRepo.countByStatus("pending"), 1);
  assert.equal(queueRepo.countByStatus("done"), 1);
  assert.equal(queueRepo.countByStatus("failed"), 0);
  db.close();
});

test("web_shared: tab metadata & optional module flags", () => {
  assert.ok(COOPERATION_TABS.includes("quota"));
  assert.equal(isOptionalTab("news"), true);
  assert.equal(isOptionalTab("mcp"), true);
  assert.equal(isOptionalTab("quota"), false);
  assert.equal(isOptionalTab("queue"), false);
  assert.equal(isLoopbackRemoteAddress("127.0.0.1"), true);
  assert.equal(isLoopbackRemoteAddress("::1"), true);
  assert.equal(isLoopbackRemoteAddress("8.8.8.8"), false);
  assert.ok(resolveCooperationDbPath({ GEMINI_COOPERATION_DB_PATH: "/tmp/test.db" }).endsWith("/tmp/test.db"));
});
