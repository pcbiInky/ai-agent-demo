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
  const extraSessionIds = new Set();
  t.after(() => {
    closeServer();
    for (const id of [sessionId, ...extraSessionIds]) {
      if (id) fs.rmSync(path.join(__dirname, "../chat-logs", id + ".json"), { force: true });
    }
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
  assert.deepEqual(published.dependencyIds, []);
  assert.deepEqual(published.dependencies, []);
  const beforeInvalid = (await json("/api/missions")).missions.length;
  for (const dependencyIds of ["invalid", [""], [42], ["missing-mission"]]) {
    const response = await request("/api/missions", "POST", {
      title: "Invalid dependency", requirement: "Change tracked.txt", criteria: "Target contains delivered",
      directory: repo, branch: "target", dependencyIds,
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.match(body.error, /dependencyIds|前置 Mission/);
  }
  assert.equal((await json("/api/missions")).missions.length, beforeInvalid);
  const gate = await json("/api/missions", "POST", {
    title: "Gate demo", requirement: "Blocked by HTTP demo", criteria: "Waits",
    directory: repo, branch: "target", dependencyIds: [published.id],
  });
  assert.deepEqual(gate.dependencyIds, [published.id]);
  assert.equal(gate.dependencies.length, 1);
  assert.equal(gate.dependencies[0].id, published.id);
  assert.equal(gate.dependencies[0].title, "HTTP demo");
  for (const field of ["id", "title", "status", "execution"]) assert.ok(field in gate.dependencies[0]);
  const waiting = await json("/api/missions", "POST", {
    title: "Waiting demo", requirement: "Blocked by duplicates", criteria: "Waits",
    directory: repo, branch: "target", dependencyIds: [published.id, gate.id, published.id],
  });
  assert.deepEqual(waiting.dependencyIds, [published.id, gate.id]);
  assert.deepEqual(waiting.dependencies.map((item) => item.id), [published.id, gate.id]);
  const listed = await json("/api/missions");
  const listedWaiting = listed.missions.find((item) => item.id === waiting.id);
  assert.deepEqual(listedWaiting.dependencyIds, [published.id, gate.id]);
  assert.deepEqual(listedWaiting.dependencies.map((item) => item.id), [published.id, gate.id]);
  assert.ok(listedWaiting.dependencies.every((item) => ["id", "title", "status", "execution"].every((field) => field in item)));
  const lastWaiting = await json("/api/missions", "POST", {
    title: "Last waiting", requirement: "Released by HTTP demo", criteria: "Runs after dependency",
    directory: repo, branch: "target", dependencyIds: [published.id],
  });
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
  const waitingDetail = await json("/api/missions/" + waiting.id);
  assert.equal(waitingDetail.dependencies[0].status, design.status);
  assert.equal(waitingDetail.dependencies[0].execution, design.execution);
  assert.equal(waitingDetail.dependencies[1].execution, "queued");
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
  async function until(predicate, message) {
    for (let i = 0; i < 500; i++) {
      const value = predicate();
      if (value) return value;
      await delay(20);
    }
    assert.fail("Missing Mission UI state: " + message);
  }
  document.querySelector("#mission-table-open").click();
  await until(() => [...document.querySelectorAll("#mission-body tbody tr")]
    .some((row) => row.querySelector("td button")?.textContent === "Waiting demo"), "mission list rows");
  const rowFor = (title) => [...document.querySelectorAll("#mission-body tbody tr")]
    .find((row) => row.querySelector("td button")?.textContent === title);
  assert.match(rowFor("Waiting demo").textContent, /等待前置 Mission/);
  assert.match(rowFor("Gate demo").textContent, /等待前置 Mission/);
  const statusSelect = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  assert.ok([...statusSelect.options].some((option) => option.value === "等待前置 Mission"));
  statusSelect.value = "等待前置 Mission";
  statusSelect.dispatchEvent(new dom.window.Event("change"));
  assert.ok(rowFor("Waiting demo"));
  assert.ok(rowFor("Gate demo"));
  assert.equal(rowFor("HTTP demo"), undefined);
  const resetSelect = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  resetSelect.value = "";
  resetSelect.dispatchEvent(new dom.window.Event("change"));
  (await buttonWith("Waiting demo")).click();
  await until(() => document.querySelector("#mission-heading").textContent === "Waiting demo" &&
    document.querySelector("#mission-body").textContent.includes("前置 Mission"), "waiting detail");
  const detailText = document.querySelector("#mission-body").textContent;
  assert.match(detailText, /等待前置 Mission/);
  assert.match(detailText, /HTTP demo/);
  assert.match(detailText, /Gate demo/);
  const dependencyButtons = [...document.querySelectorAll("#mission-body button")]
    .filter((item) => item.textContent.startsWith("HTTP demo · ") || item.textContent.startsWith("Gate demo · "));
  assert.equal(dependencyButtons.length, 2);
  dependencyButtons.find((item) => item.textContent.startsWith("Gate demo · ")).click();
  await until(() => document.querySelector("#mission-heading").textContent === "Gate demo", "dependency jump");
  assert.match(document.querySelector("#mission-body").textContent, /等待前置 Mission/);
  document.querySelector("#mission-table-open").click();
  await until(() => [...document.querySelectorAll("#mission-body button")]
    .some((item) => item.textContent === "发布 Mission"), "mission list reload");
  (await buttonWith("发布 Mission")).click();
  await until(() => document.querySelector('input[type="checkbox"][name="dependencyIds"]'), "dependency checkboxes");
  const checkboxes = [...document.querySelectorAll('input[type="checkbox"][name="dependencyIds"]')];
  assert.ok(checkboxes.length >= 2);
  for (const id of [published.id, gate.id]) {
    const box = checkboxes.find((item) => item.value === id);
    assert.ok(box, "missing dependency checkbox " + id);
    assert.match(box.closest("label").textContent, /target/);
    if (!box.checked) box.click();
  }
  assert.match(checkboxes.find((item) => item.value === published.id).closest("label").textContent, /HTTP demo/);
  const form = document.querySelector("#mission-body form.mission-form");
  form.querySelector('input[name="title"]').value = "UI dependency";
  form.querySelector('textarea[name="requirement"]').value = "Created from form";
  form.querySelector('textarea[name="criteria"]').value = "Waits on both";
  form.querySelector('input[name="directory"]').value = repo;
  (await buttonWith("加载分支")).click();
  await until(() => [...form.querySelectorAll('select[name="branch"] option')]
    .some((option) => option.value === "target"), "branches loaded");
  form.querySelector('select[name="branch"]').value = "target";
  (await buttonWith("发布")).click();
  await until(() => document.querySelector("#mission-heading").textContent === "UI dependency", "form publish detail");
  const dashboardAfterForm = await json("/api/missions");
  const created = dashboardAfterForm.missions.find((item) => item.title === "UI dependency");
  assert.ok(created);
  assert.equal(created.dependencyIds.length, 2);
  assert.ok(created.dependencyIds.includes(published.id));
  assert.ok(created.dependencyIds.includes(gate.id));
  assert.deepEqual(created.dependencies.map((item) => item.id), created.dependencyIds);
  assert.match(document.querySelector("#mission-body").textContent, /等待前置 Mission/);
  for (const mission of [created, gate, waiting]) {
    const paused = await json("/api/missions/" + mission.id + "/pause", "POST", {});
    assert.equal(paused.execution, "paused");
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
  document.querySelector("#mission-table-open").click();
  await until(() => rowFor("Last waiting"), "last waiting row");
  const waitingFilter = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  waitingFilter.value = "等待前置 Mission";
  waitingFilter.dispatchEvent(new dom.window.Event("change"));
  assert.ok(rowFor("Last waiting"));
  assert.equal(rowFor("HTTP demo"), undefined);
  await json(review, "POST", { decision: "pass" });
  const done = await wait((mission) => mission.cleanup === "已清理");
  await until(() => {
    const select = document.querySelector('select[aria-label="筛选 Mission 状态"]');
    return select && ![...select.options].some((option) => option.value === "等待前置 Mission");
  }, "waiting filter option removed after polling");
  const polledSelect = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  assert.equal(polledSelect.value, "");
  assert.ok(rowFor("Last waiting"));
  assert.ok(rowFor("HTTP demo"));
  assert.doesNotMatch(document.querySelector("#mission-body").textContent, /暂无 Mission/);
  let lastState;
  for (let i = 0; i < 400; i++) {
    lastState = await json("/api/missions/" + lastWaiting.id);
    if (lastState.sessionId) extraSessionIds.add(lastState.sessionId);
    if (lastState.status === "待方案评审") break;
    if (lastState.execution === "blocked") assert.fail(JSON.stringify(lastState));
    await delay(35);
  }
  assert.ok(lastState.sessionId);
  assert.equal(done.sessionId, design.sessionId);
  assert.match((await json("/api/sessions/" + done.sessionId)).session.title, /Mission.*HTTP demo/);
  const history = await json("/api/history?sessionId=" + done.sessionId);
  assert.ok(history.messages.some((message) => message.text?.includes("Fixture merge")));
  assert.equal(git(repo, ["show", "target:tracked.txt"]), "delivered\n");
  assert.equal((await json("/api/missions")).counts[codex.id], 4);
});
