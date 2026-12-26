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
  const sessionIds = new Set();
  t.after(() => {
    closeServer();
    for (const sessionId of sessionIds) {
      fs.rmSync(path.join(__dirname, "../chat-logs", sessionId + ".json"), { force: true });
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
  assert.equal(published.skipHumanReview, false);
  const route = "/api/missions/" + published.id;
  async function waitMission(id, predicate) {
    const missionRoute = "/api/missions/" + id;
    for (let i = 0; i < 400; i++) {
      const mission = await json(missionRoute);
      if (mission.sessionId) sessionIds.add(mission.sessionId);
      if (predicate(mission)) return mission;
      if (mission.execution === "blocked") assert.fail(JSON.stringify(mission));
      await delay(35);
    }
    assert.fail(JSON.stringify(await json(missionRoute)));
  }
  const wait = (predicate) => waitMission(published.id, predicate);
  async function waitUntil(predicate, message, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const result = await predicate();
      if (result) return result;
      await delay(25);
    }
    assert.fail(message);
  }
  for (const value of ["true", 1, null]) {
    const invalidPublish = await request("/api/missions", "POST", {
      title: "Invalid policy", requirement: "Change", criteria: "Done",
      directory: repo, branch: "target", skipHumanReview: value,
    });
    assert.equal(invalidPublish.status, 400, "publish skipHumanReview=" + JSON.stringify(value));
  }
  for (const payload of [{}, { skipHumanReview: "false" }, { skipHumanReview: null }, { skipHumanReview: 0 }]) {
    assert.equal((await request(route + "/review-policy", "PATCH", payload)).status, 400);
  }
  assert.equal((await request("/api/missions/missing/review-policy", "PATCH", { skipHumanReview: true })).status, 404);
  const noToken = await fetch(base + route + "/review-policy", {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ skipHumanReview: true }),
  });
  assert.equal(noToken.status, 401);
  assert.ok(process.env.PERMISSION_INTERNAL_TOKEN);
  const internalOnly = await fetch(base + route + "/review-policy", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-internal-token": process.env.PERMISSION_INTERNAL_TOKEN },
    body: JSON.stringify({ skipHumanReview: true }),
  });
  assert.equal(internalOnly.status, 401);
  const unknownMcpTool = await fetch(base + "/api/missions/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": process.env.PERMISSION_INTERNAL_TOKEN },
    body: JSON.stringify({ tool: "MissionUpdateReviewPolicy", input: {} }),
  });
  assert.equal(unknownMcpTool.status, 400);
  const design = await wait((mission) => mission.status === "待方案评审");
  const samePolicy = await json(route + "/review-policy", "PATCH", { skipHumanReview: false });
  assert.equal(samePolicy.skipHumanReview, false);
  assert.equal(samePolicy.history.length, design.history.length);
  assert.equal(samePolicy.updatedAt, design.updatedAt);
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
  assert.equal((await request(route + "/review-policy", "PATCH", { skipHumanReview: true })).status, 409);
  git(repo, ["branch", "target2"]);

  document.querySelector("#mission-table-open").click();
  (await buttonWith("发布 Mission")).click();
  const publishForm = await waitUntil(() => document.querySelector("#mission-body form"), "Publish form missing");
  const policyCheckbox = publishForm.querySelector('input[name="skipHumanReview"]');
  assert.ok(policyCheckbox);
  assert.equal(policyCheckbox.type, "checkbox");
  assert.equal(policyCheckbox.checked, false);
  assert.match(publishForm.textContent, /免人工评审/);
  publishForm.querySelector('[name="title"]').value = "DOM skip demo";
  publishForm.querySelector('[name="requirement"]').value = "Change tracked.txt";
  publishForm.querySelector('[name="criteria"]').value = "Target contains delivered";
  publishForm.querySelector('[name="directory"]').value = repo;
  (await buttonWith("加载分支")).click();
  await waitUntil(() => [...publishForm.querySelectorAll('select[name="branch"] option')].some((option) => option.value === "target2"), "Target branch not loaded");
  publishForm.querySelector('select[name="branch"]').value = "target2";
  policyCheckbox.checked = true;
  (await buttonWith("发布")).click();
  let secondId;
  await waitUntil(async () => {
    const dashboard = await json("/api/missions");
    secondId = dashboard.missions.find((mission) => mission.title === "DOM skip demo")?.id;
    return Boolean(secondId);
  }, "DOM-published mission missing");
  const closedPolicy = await buttonWith("关闭免评审");
  assert.match(document.querySelector("#mission-body").textContent, /免评审：已开启/);
  assert.equal((await json("/api/missions/" + secondId)).skipHumanReview, true);
  closedPolicy.click();
  await buttonWith("开启免评审");
  assert.match(document.querySelector("#mission-body").textContent, /免评审：已关闭/);
  const pendingSecond = await waitMission(secondId, (mission) =>
    mission.execution === "review" && mission.reviews.at(-1)?.decision === null);
  const pendingSecondReviewId = pendingSecond.reviews.at(-1).id;
  const dashboardWithTool = await json("/api/missions");
  assert.equal(dashboardWithTool.missions.find((mission) => mission.id === secondId).review.id, pendingSecondReviewId);
  const toolRequest = fetch(base + "/api/permission-request", {
    method: "POST",
    headers: { "x-access-token": process.env.ACCESS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({
      toolName: "mcp__permission__WebSearch",
      toolUseId: "mission-tool-approval-1",
      input: { query: "mission tool approval" },
      browserSessionId: pendingSecond.sessionId,
      character: "Codex",
      timestamp: Date.now(),
    }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }))
    .catch((error) => ({ error }));
  await waitUntil(async () => {
    const dashboard = await json("/api/missions");
    return dashboard.toolApprovals.some((item) => item.requestId === "mission-tool-approval-1");
  }, "Tool approval pending request missing");
  document.querySelector("#permission-table-open").click();
  await waitUntil(() => {
    const text = document.querySelector("#mission-body").textContent;
    return text.includes("DOM skip demo") && text.includes("工具审批") && text.includes("mission tool approval");
  }, "Permission Table did not list mission review and tool approval");
  const badgesWithTool = [...document.querySelectorAll("[data-permission-count]")];
  assert.ok(badgesWithTool.length > 0);
  for (const badge of badgesWithTool) {
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, "2");
  }
  (await buttonWith("DOM skip demo")).click();
  await buttonWith("Pass");
  await json("/api/missions/" + secondId + "/review-policy", "PATCH", { skipHumanReview: true });
  await waitUntil(() => {
    const text = document.querySelector("#mission-body").textContent;
    const badges = [...document.querySelectorAll("[data-permission-count]")];
    return document.querySelector("#mission-heading").textContent === "Permission Table"
      && text.includes("暂无待评审 Mission") && !text.includes("DOM skip demo")
      && badges.every((badge) => badge.hidden === false && badge.textContent === "1");
  }, "Open review page did not return to Permission Table after review disappeared", 9000);
  (await buttonWith("允许")).click();
  await waitUntil(() => {
    const text = document.querySelector("#mission-body").textContent;
    const badges = [...document.querySelectorAll("[data-permission-count]")];
    return text.includes("暂无待评审 Mission") && text.includes("暂无待审批工具请求")
      && badges.every((badge) => badge.hidden === true);
  }, "Tool approval did not clear from Permission Table");
  const toolResult = await toolRequest;
  assert.equal(toolResult.status, 200);
  assert.equal(toolResult.body.behavior, "allow");
  const secondDone = await waitMission(secondId, (mission) => mission.cleanup === "已清理");
  assert.equal(secondDone.status, "已完成");
  assert.equal(secondDone.skipHumanReview, true);
  assert.equal(secondDone.reviews.length, 2);
  assert.ok(secondDone.reviews.every((review) => review.decision === "pass" && review.decisionSource === "automatic"));
  assert.equal(git(repo, ["show", "target2:tracked.txt"]), "delivered\n");
  const secondHistory = await json("/api/history?sessionId=" + secondDone.sessionId);
  assert.ok(secondHistory.messages.some((message) => message.text?.includes("已关闭免评审")));
  assert.ok(secondHistory.messages.some((message) => message.text?.includes("已开启免评审")));
  assert.ok(secondHistory.messages.some((message) => message.text?.includes("免评审 · 自动通过")));
  document.querySelector("#mission-table-open").click();
  (await buttonWith("DOM skip demo")).click();
  await waitUntil(() => {
    const body = document.querySelector("#mission-body").textContent;
    return document.querySelector("#mission-heading").textContent === "DOM skip demo"
      && body.includes("免评审：已开启") && body.includes("免评审 · 自动通过");
  }, "Completed mission detail did not show review policy or automatic decisions");
  const policyButtons = [...document.querySelectorAll("#mission-body button")]
    .filter((control) => ["开启免评审", "关闭免评审"].includes(control.textContent));
  assert.equal(policyButtons.length, 0);
  const finalDashboard = await json("/api/missions");
  assert.equal(finalDashboard.toolApprovals.length, 0);
  assert.equal(finalDashboard.missions.find((mission) => mission.id === secondId).review, null);
  assert.equal(finalDashboard.missions.find((mission) => mission.id === secondId).skipHumanReview, true);
  assert.equal(finalDashboard.counts[codex.id], 8);
});
