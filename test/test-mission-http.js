"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { JSDOM } = require("jsdom");
const { git } = require("../lib/mission-git");

test("production HTTP and stdio MCP route an entire Mission through the configured workspace", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-http-test-"));
  const fixture = path.join(__dirname, "helpers", "mission-cli.js");
  const command = path.join(temp, "mission-cli.js");
  fs.writeFileSync(command, "#!/usr/bin/env node\nrequire(" + JSON.stringify(fixture) + ");\n", { mode: 0o700 });
  process.env.CODEX_CLI_COMMAND = command;
  process.env.MISSION_DB_PATH = ":memory:";
  process.env.WORKSPACE_BROWSER_ROOTS = temp;
  process.env.PORT = "0";
  process.env.HOST = "127.0.0.1";
  process.env.ACCESS_TOKEN = "mission-test-browser";
  const invoke = require("../invoke");
  invoke.initMcpRegistrations = () => {};
  invoke.cleanupMcpRegistrations = () => {};
  const { serverInstance, closeServer } = require("../server");
  let sessionId;
  t.after(() => {
    closeServer();
    if (sessionId) fs.rmSync(path.join(__dirname, "../chat-logs", sessionId + ".json"), { force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  });
  if (!serverInstance.listening) await once(serverInstance, "listening");

  const repo = path.join(temp, "fixture");
  fs.mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Mission test"]);
  git(repo, ["config", "user.email", "mission@example.test"]);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "Fixture base"]);
  git(repo, ["branch", "target"]);

  const base = "http://127.0.0.1:" + serverInstance.address().port;
  const request = (url, method = "GET", data) => fetch(base + url, {
    method,
    headers: { "x-access-token": process.env.ACCESS_TOKEN, "Content-Type": "application/json" },
    ...(data !== undefined && { body: JSON.stringify(data) }),
  });
  async function json(url, method, data) {
    const response = await request(url, method, data);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  const { roles } = await json("/api/roles");
  const codex = roles.find((role) => role.cli === "codex" && !role.archived);
  assert.ok(codex);
  const shell = await (await request("/")).text();
  assert.match(shell, /data-mission-open/);
  assert.match(shell, /data-permission-open/);
  assert.equal((await request("/mission.js")).status, 200);
  assert.equal((await request("/mission.css")).status, 200);
  assert.equal((await request("/api/missions/mcp", "POST", { tool: "MissionGet" })).status, 403);
  assert.deepEqual((await json("/api/missions/branches?directory=" + encodeURIComponent(repo))).names, ["main", "target"]);
  await json("/api/missions/settings", "PUT", { architect: codex.id, developer: codex.id, interval: 5 });
  const published = await json("/api/missions", "POST", {
    title: "HTTP demo", requirement: "Change tracked.txt", criteria: "Target contains delivered",
    directory: repo, branch: "target",
  });
  assert.equal(published.sessionId, null);
  const route = "/api/missions/" + published.id;
  async function wait(predicate) {
    for (let i = 0; i < 400; i++) {
      const mission = await json(route);
      if (mission.sessionId) sessionId = mission.sessionId;
      if (predicate(mission)) return mission;
      if (mission.execution === "blocked") assert.fail(JSON.stringify(mission));
      await delay(35);
    }
    assert.fail(JSON.stringify(await json(route)));
  }
  const design = await wait((mission) => mission.status === "待方案评审");
  assert.equal(design.reviews.at(-1).markdown, "# Fixture plan");
  const dom = new JSDOM(shell, { runScripts: "outside-only", url: base });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  dom.window.fetch = (url, options) => fetch(new URL(url, base), {
    ...options,
    headers: { ...options?.headers, "x-access-token": process.env.ACCESS_TOKEN },
  });
  dom.window.renderMarkdown = (text) => text;
  dom.window.eval(await (await request("/mission.js")).text());
  const document = dom.window.document;
  async function buttonWith(label) {
    for (let i = 0; i < 100; i++) {
      const button = [...document.querySelectorAll("#mission-body button")].find((item) => item.textContent === label);
      if (button) return button;
      await delay(10);
    }
    assert.fail("Missing Mission UI control: " + label);
  }
  document.querySelector("#permission-table-open").click();
  (await buttonWith("HTTP demo")).click();
  const pass = await buttonWith("Pass");
  assert.match(document.querySelector("#mission-body").textContent, /Fixture plan/);
  pass.click();
  const final = await wait((mission) => mission.status === "完成待铲屎官验收");
  const review = route + "/reviews/" + final.reviews.at(-1).id;
  assert.match(await (await request(review + "/diff")).text(), /delivered/);
  assert.deepEqual(await json(review + "/snapshot"), ["tracked.txt"]);
  await json(review, "POST", { decision: "pass" });
  const done = await wait((mission) => mission.cleanup === "已清理");
  assert.equal(done.sessionId, design.sessionId);
  assert.match((await json("/api/sessions/" + done.sessionId)).session.title, /Mission.*HTTP demo/);
  const history = await json("/api/history?sessionId=" + done.sessionId);
  assert.ok(history.messages.some((message) => message.text?.includes("Fixture merge")));
  assert.equal(git(repo, ["show", "target:tracked.txt"]), "delivered\n");
  assert.equal((await json("/api/missions")).counts[codex.id], 4);
});
