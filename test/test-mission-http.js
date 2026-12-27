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
  const codexHome = path.join(temp, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_SQLITE_HOME = codexHome;
  process.env.MISSION_DB_PATH = ":memory:";
  process.env.WORKSPACE_BROWSER_ROOTS = temp;
  process.env.PORT = "0";
  process.env.HOST = "127.0.0.1";
  process.env.ACCESS_TOKEN = "mission-test-browser";
  const invoke = require("../invoke");
  invoke.initMcpRegistrations = () => {};
  invoke.cleanupMcpRegistrations = () => {};
  const { serverInstance, closeServer, __test: serverTest } = require("../server");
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
  git(repo, ["branch", "dep-target"]);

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
  assert.deepEqual((await json("/api/missions/branches?directory=" + encodeURIComponent(repo))).names, ["dep-target", "main", "target"]);
  for (const [method, url, body] of [
    ["GET", "/api/missions/drafts"],
    ["POST", "/api/missions/drafts", { title: "blocked" }],
    ["GET", "/api/missions/drafts/missing"],
    ["PUT", "/api/missions/drafts/missing", { title: "blocked", version: 1 }],
  ]) {
    const response = await fetch(base + url, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 401);
    assert.ok((await response.json()).error);
  }
  assert.deepEqual(await json("/api/missions/drafts"), { drafts: [] });
  const invalidDraft = await request("/api/missions/drafts", "POST", { title: "missing fields" });
  assert.equal(invalidDraft.status, 400);
  assert.ok((await invalidDraft.json()).error);
  await json("/api/missions/settings", "PUT", { architect: codex.id, developer: codex.id, interval: 5 });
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
  const dom = new JSDOM(shell, { runScripts: "outside-only", url: base });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  dom.window.fetch = (url, options) => fetch(new URL(url, base), {
    ...options,
    headers: { ...options?.headers, "x-access-token": process.env.ACCESS_TOKEN },
  });
  const baseDomFetch = dom.window.fetch;
  const heldDraftRequests = new Map();
  const failedDraftDeletes = new Set();
  dom.window.fetch = (url, options) => {
    const pathname = new URL(String(url), base).pathname;
    if (String(options?.method || "GET").toUpperCase() === "DELETE" && failedDraftDeletes.has(pathname)) {
      failedDraftDeletes.delete(pathname);
      return Promise.resolve({
        ok: false, status: 500,
        headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
        json: async () => ({ error: "delete failed" }),
        text: async () => JSON.stringify({ error: "delete failed" }),
      });
    }
    const held = heldDraftRequests.get(pathname);
    if (held && held.pending) {
      held.pending = false;
      held.started = true;
      return held.promise.then(() => baseDomFetch(url, options));
    }
    return baseDomFetch(url, options);
  };
  function holdDraft(id) {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    const held = { promise, release, pending: true, started: false };
    heldDraftRequests.set("/api/missions/drafts/" + encodeURIComponent(id), held);
    return held;
  }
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
  async function until(predicate, message = "Condition not met") {
    for (let i = 0; i < 500; i++) {
      const value = await predicate();
      if (value) return value;
      await delay(20);
    }
    assert.fail(message);
  }
  const field = (name) => document.querySelector(`#mission-body [name="${name}"]`);
  const draftRow = (title) => [...document.querySelectorAll("#mission-body .mission-draft-item")]
    .find((item) => item.querySelector(".mission-draft-title")?.textContent === title);
  document.querySelector("#mission-table-open").click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  assert.ok(document.querySelector("#mission-body").textContent.includes("草稿加载中"));
  await until(() => document.querySelector("#mission-body").textContent.includes("暂无草稿"), "empty draft sidebar");
  (await buttonWith("返回")).click();
  await buttonWith("发布 Mission");

  const firstDraft = await json("/api/missions/drafts", "POST", {
    title: "First draft", requirement: "first draft requirement", criteria: "", directory: repo, branch: "target",
  });
  assert.equal(firstDraft.version, 1);
  assert.match(firstDraft.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(typeof firstDraft.createdAt, "number");
  assert.equal(typeof firstDraft.updatedAt, "number");
  assert.deepEqual(await json("/api/missions/drafts/" + firstDraft.id), firstDraft);
  assert.equal((await request("/api/missions/drafts/missing")).status, 404);
  const updatedFirst = await json("/api/missions/drafts/" + firstDraft.id, "PUT", {
    title: "First draft", requirement: "first saved requirement", criteria: "", directory: repo, branch: "target",
    version: 1,
  });
  assert.equal(updatedFirst.version, 2);
  assert.equal(updatedFirst.requirement, "first saved requirement");
  const staleDraft = await request("/api/missions/drafts/" + firstDraft.id, "PUT", {
    title: "First draft", requirement: "stale", criteria: "", directory: repo, branch: "target", version: 1,
  });
  assert.equal(staleDraft.status, 409);
  assert.match((await staleDraft.json()).error, /重新加载/);
  const staleBranchDraft = await json("/api/missions/drafts", "POST", {
    title: "Invalid branch draft", requirement: "fix branch", criteria: "ok", directory: repo, branch: "gone-branch",
  });
  await json("/api/missions/drafts", "POST", {
    title: "", requirement: "untitled requirement", criteria: "", directory: "", branch: "",
  });
  const draftList = await json("/api/missions/drafts");
  assert.equal(draftList.drafts.length, 3);
  assert.deepEqual(Object.keys(draftList.drafts[0]).sort(), ["id", "title", "updatedAt"]);
  assert.ok(draftList.drafts.some((draft) => draft.id === firstDraft.id && draft.title === "First draft"));

  (await buttonWith("发布 Mission")).click();
  await until(() => field("title"), "blank publish form");
  await until(() => draftRow("First draft"), "draft sidebar loaded before save");
  field("title").value = "Second draft";
  field("requirement").value = "second saved\n  line";
  field("criteria").value = "";
  field("directory").value = repo;
  field("directory").dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  (await buttonWith("加载分支")).click();
  await until(() => {
    const branch = field("branch");
    return branch.value === "main" && [...branch.options].some((option) => option.value === "target");
  }, "branch list loaded for second draft");
  (await buttonWith("保存草稿")).click();
  await until(() => document.querySelector("#mission-body").textContent.includes("草稿已保存"), "draft saved notice");
  const savedSecond = await until(async () => {
    const { drafts } = await json("/api/missions/drafts");
    const item = drafts.find((draft) => draft.title === "Second draft");
    if (!item) return null;
    const record = await json("/api/missions/drafts/" + item.id);
    return record.version === 1 ? record : null;
  }, "second draft created");
  assert.equal(savedSecond.requirement, "second saved\n  line");
  assert.equal(savedSecond.criteria, "");
  assert.equal(savedSecond.directory, repo);
  assert.equal(savedSecond.branch, "main");
  field("requirement").value = "second saved\n  line\nmore";
  (await buttonWith("保存草稿")).click();
  const updatedSecond = await until(async () => {
    const record = await json("/api/missions/drafts/" + savedSecond.id);
    return record.version === 2 && record.requirement === "second saved\n  line\nmore" ? record : null;
  }, "second draft updated");
  assert.equal(updatedSecond.branch, "main");
  assert.equal((await json("/api/missions/drafts")).drafts.filter((draft) => draft.title === "Second draft").length, 1);
  (await buttonWith("返回")).click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("First draft") && draftRow("Second draft") && draftRow("未命名草稿"), "draft sidebar loaded");
  const holdFirst = holdDraft(firstDraft.id);
  const holdSecond = holdDraft(savedSecond.id);
  field("title").value = "pending input";
  (await buttonWith("First draft")).click();
  await until(() => holdFirst.started, "first draft detail request started");
  (await buttonWith("Second draft")).click();
  await until(() => holdSecond.started, "second draft detail request started");
  holdFirst.release();
  await delay(30);
  assert.equal(document.querySelector("#mission-heading").textContent, "发布 Mission");
  assert.equal(field("title").value, "pending input");
  assert.ok(draftRow("First draft") && draftRow("Second draft"));
  holdSecond.release();
  await until(() => field("title")?.value === "Second draft", "latest selected draft opened after out-of-order responses");
  assert.equal(field("requirement").value, "second saved\n  line\nmore");
  assert.equal(field("branch")?.value, "main");
  (await buttonWith("返回")).click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("First draft") && draftRow("Second draft") && draftRow("未命名草稿"), "draft sidebar reloaded");
  (await buttonWith("First draft")).click();
  await until(() => field("title")?.value === "First draft", "first draft form loaded");
  assert.equal(field("requirement").value, "first saved requirement");
  assert.equal(field("criteria").value, "");
  assert.equal(field("directory").value, repo);
  await until(() => {
    const branch = field("branch");
    return branch?.value === "target" && [...branch.options].some((option) => option.value === "main");
  }, "first draft branch restored");
  field("requirement").value = "edited but unsaved";
  (await buttonWith("发布")).click();
  await until(() => document.querySelector("#mission-error").textContent.length > 0, "publish validation error");
  assert.equal(field("title").value, "First draft");
  assert.equal(field("requirement").value, "edited but unsaved");
  assert.equal(field("criteria").value, "");
  assert.equal(field("directory").value, repo);
  assert.equal(field("branch").value, "target");
  const unchangedFirst = await json("/api/missions/drafts/" + firstDraft.id);
  assert.equal(unchangedFirst.version, 2);
  assert.equal(unchangedFirst.requirement, "first saved requirement");
  assert.equal(unchangedFirst.criteria, "");
  field("criteria").value = "after failure criteria";
  (await buttonWith("保存草稿")).click();
  const failedThenSaved = await until(async () => {
    const record = await json("/api/missions/drafts/" + firstDraft.id);
    return record.version === 3 && record.criteria === "after failure criteria" ? record : null;
  }, "save after publish failure updated current draft");
  assert.equal(failedThenSaved.requirement, "edited but unsaved");
  assert.equal((await json("/api/missions/drafts")).drafts.filter((draft) => draft.title === "First draft").length, 1);
  (await buttonWith("返回")).click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("Invalid branch draft"), "invalid branch draft row");
  (await buttonWith("Invalid branch draft")).click();
  await until(() => {
    const branch = field("branch");
    return branch && branch.value === "gone-branch" && [...branch.options].some((option) => option.value === "target");
  }, "invalid draft branch preserved");
  assert.ok(document.querySelector("#mission-body").textContent.includes("重新选择"));
  field("branch").value = "target";
  (await buttonWith("保存草稿")).click();
  const fixedBranch = await until(async () => {
    const record = await json("/api/missions/drafts/" + staleBranchDraft.id);
    return record.version === 2 && record.branch === "target" ? record : null;
  }, "invalid draft branch corrected");
  assert.equal(fixedBranch.title, "Invalid branch draft");
  (await buttonWith("返回")).click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("First draft"), "first draft row for reload");
  (await buttonWith("First draft")).click();
  await until(() => field("title")?.value === "First draft", "first draft reloaded");
  await until(() => field("branch")?.value === "target", "first draft branch reloaded");
  field("title").value = "HTTP demo";
  field("requirement").value = "Change tracked.txt";
  field("criteria").value = "Target contains delivered";
  (await buttonWith("发布")).click();
  const published = await until(async () => {
    const data = await json("/api/missions");
    return data.missions.find((mission) => mission.title === "HTTP demo");
  }, "published mission from draft");
  const retainedDraft = await json("/api/missions/drafts/" + firstDraft.id);
  assert.equal(retainedDraft.version, 3);
  assert.equal(retainedDraft.title, "First draft");
  assert.equal(retainedDraft.requirement, "edited but unsaved");
  assert.equal(retainedDraft.criteria, "after failure criteria");
  assert.equal(retainedDraft.branch, "target");
  await until(() => document.querySelector("#mission-heading").textContent === "HTTP demo", "mission detail shown");
  document.querySelector("#mission-table-open").click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("First draft"), "draft still listed after publish");
  (await buttonWith("First draft")).click();
  await until(() => field("title")?.value === "First draft", "draft still loadable after publish");
  await until(() => field("branch")?.value === "target", "draft branch still loadable after publish");
  assert.equal(published.skipHumanReview, false);
  assert.equal(published.number, 1);
  const route = "/api/missions/" + published.id;
  assert.equal((await json(route)).number, published.number);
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
  async function memberRuntimeMetrics(sessionId, roleId) {
    const { members } = await json("/api/sessions/" + sessionId + "/members");
    return members.find((member) => member.id === roleId)?.runtimeMetrics || null;
  }
  async function sseRoleMetrics(sessionId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 250);
    let text = "";
    try {
      const response = await fetch(base + "/api/events?sessionId=" + encodeURIComponent(sessionId) + "&afterSeq=0", {
        headers: { "x-access-token": process.env.ACCESS_TOKEN },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString("utf8");
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    const events = [];
    for (const block of text.split("\n\n")) {
      const lines = block.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
      if (event === "role-metrics" && data) events.push(JSON.parse(data));
    }
    return events;
  }
  function appendCodexTokenCount(file, { contextTokens, totalTokens, modelContextWindow = 200000 }) {
    assert.ok(fs.existsSync(file), "missing Codex rollout " + file);
    const entry = {
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: contextTokens },
          total_token_usage: { total_tokens: totalTokens },
          model_context_window: modelContextWindow,
        },
      },
    };
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  }
  async function waitForCodexMetrics(sessionId, expectedContextTokens, message) {
    return waitUntil(async () => {
      const metrics = await memberRuntimeMetrics(sessionId, codex.id);
      return metrics?.contextTokens === expectedContextTokens ? metrics : null;
    }, message);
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
  assert.deepEqual(published.dependencyIds, []);
  assert.deepEqual(published.dependencies, []);
  const designSessionId = design.sessionId;
  const designMetrics = await waitForCodexMetrics(designSessionId, 1200, "design Codex ctx not reported");
  assert.equal(designMetrics.modelContextWindow, 200000);
  assert.equal(designMetrics.totalTokens, 3000);
  const designSse = (await sseRoleMetrics(designSessionId)).filter((event) => event.roleId === codex.id);
  assert.ok(designSse.length > 0, "design role-metrics SSE missing");
  assert.equal(designSse.at(-1).metrics.contextTokens, 1200);
  assert.equal(designSse.at(-1).metrics.modelContextWindow, 200000);
  const sessionsDirectory = path.join(codexHome, "sessions");
  const designRollout = fs.readdirSync(sessionsDirectory, { recursive: true })
    .map((name) => path.join(sessionsDirectory, name))
    .find((file) => file.endsWith(".jsonl")
      && fs.readFileSync(file, "utf8").includes('"total_tokens":1200'));
  assert.ok(designRollout, "design rollout missing");
  appendCodexTokenCount(designRollout, { contextTokens: 7800, totalTokens: 15000 });
  const refreshResult = await json("/api/sessions/" + designSessionId + "/runtime-metrics/refresh", "POST", {});
  const refreshedCodex = refreshResult.refreshed.find((item) => item.roleId === codex.id);
  assert.equal(refreshedCodex.metrics.contextTokens, 7800);
  assert.equal(refreshedCodex.metrics.totalTokens, 15000);
  assert.equal(refreshedCodex.metrics.modelContextWindow, 200000);
  assert.deepEqual(refreshedCodex.metrics.usageWindows.map((window) => window.key), ["5h", "week"]);
  assert.equal(refreshedCodex.metrics.usageWindows[0].usedPercent, 75);
  assert.equal(refreshedCodex.metrics.usageWindows[1].usedPercent, 50);
  const refreshedMetrics = await waitForCodexMetrics(designSessionId, 7800, "refresh did not reread Mission thread");
  assert.equal(refreshedMetrics.totalTokens, 15000);
  const refreshedSse = (await sseRoleMetrics(designSessionId)).filter((event) => event.roleId === codex.id);
  assert.equal(refreshedSse.at(-1).metrics.contextTokens, 7800);
  assert.equal(refreshedSse.at(-1).metrics.modelContextWindow, 200000);
  const appServerStarted = path.join(temp, "app-server-started");
  process.env.MISSION_CLI_APP_SERVER_STARTED_FILE = appServerStarted;
  process.env.MISSION_CLI_APP_SERVER_DELAY_MS = "300";
  const pendingRefresh = json("/api/sessions/" + designSessionId + "/runtime-metrics/refresh", "POST", {});
  await waitUntil(() => fs.existsSync(appServerStarted), "delayed refresh app-server did not start");
  serverTest.updateRoleRuntimeMetrics(designSessionId, codex.id, {
    contextTokens: 4321, totalTokens: 6000, modelContextWindow: 200000,
  });
  const racedRefresh = await pendingRefresh;
  delete process.env.MISSION_CLI_APP_SERVER_STARTED_FILE;
  delete process.env.MISSION_CLI_APP_SERVER_DELAY_MS;
  const racedCodex = racedRefresh.refreshed.find((item) => item.roleId === codex.id);
  assert.equal(racedCodex.metrics.contextTokens, 4321);
  assert.equal(racedCodex.metrics.totalTokens, 6000);
  assert.equal(racedCodex.metrics.modelContextWindow, 200000);
  assert.equal(racedCodex.metrics.usageWindows.length, 2);
  const racedMetrics = await waitForCodexMetrics(designSessionId, 4321, "stale refresh overwrote new thread metrics");
  assert.equal(racedMetrics.totalTokens, 6000);
  const gate = await json("/api/missions", "POST", {
    title: "Gate demo", requirement: "Blocked by HTTP demo", criteria: "Waits",
    directory: repo, branch: "target", dependencyIds: [published.id],
  });
  assert.equal(gate.number, 2);
  assert.equal(gate.dependencies[0].number, published.number);
  assert.deepEqual(gate.dependencyIds, [published.id]);
  assert.equal(gate.dependencies.length, 1);
  assert.equal(gate.dependencies[0].id, published.id);
  assert.equal(gate.dependencies[0].title, "HTTP demo");
  for (const field of ["id", "title", "status", "execution", "number"]) assert.ok(field in gate.dependencies[0]);
  const waiting = await json("/api/missions", "POST", {
    title: "Waiting demo", requirement: "Blocked by duplicates", criteria: "Waits",
    directory: repo, branch: "target", dependencyIds: [published.id, gate.id, published.id],
  });
  assert.equal(waiting.number, 3);
  assert.deepEqual(waiting.dependencyIds, [published.id, gate.id]);
  assert.deepEqual(waiting.dependencies.map((item) => item.id), [published.id, gate.id]);
  assert.deepEqual(waiting.dependencies.map((item) => item.number), [published.number, gate.number]);
  const listed = await json("/api/missions");
  const listedWaiting = listed.missions.find((item) => item.id === waiting.id);
  assert.equal(listedWaiting.number, waiting.number);
  assert.deepEqual(listedWaiting.dependencyIds, [published.id, gate.id]);
  assert.deepEqual(listedWaiting.dependencies.map((item) => item.id), [published.id, gate.id]);
  assert.deepEqual(listedWaiting.dependencies.map((item) => item.number), [published.number, gate.number]);
  assert.ok(listedWaiting.dependencies.every((item) => ["id", "title", "status", "execution", "number"].every((field) => field in item)));
  const waitingDetail = await json("/api/missions/" + waiting.id);
  assert.equal(waitingDetail.number, waiting.number);
  assert.deepEqual(waitingDetail.dependencies.map((item) => item.number), [published.number, gate.number]);
  assert.equal(waitingDetail.dependencies[0].status, design.status);
  assert.equal(waitingDetail.dependencies[0].execution, design.execution);
  assert.equal(waitingDetail.dependencies[1].execution, "queued");
  const lastWaiting = await json("/api/missions", "POST", {
    title: "Last waiting", requirement: "Released by HTTP demo", criteria: "Runs after dependency",
    directory: repo, branch: "dep-target", dependencyIds: [published.id], skipHumanReview: true,
  });
  assert.equal(lastWaiting.number, 4);
  assert.equal(lastWaiting.dependencies[0].number, published.number);
  assert.equal((await json("/api/missions/" + gate.id)).number, gate.number);
  assert.equal((await json("/api/missions/" + lastWaiting.id)).number, lastWaiting.number);
  const rowFor = (title) => [...document.querySelectorAll("#mission-body tbody tr")]
    .find((row) => row.querySelector("td button")?.textContent === title);
  const cellsFor = (title) => [...rowFor(title).querySelectorAll("td")];
  document.querySelector("#mission-table-open").click();
  await until(() => [...document.querySelectorAll("#mission-body tbody tr")]
    .some((row) => row.querySelector("td button")?.textContent === "Waiting demo"), "mission list rows");
  assert.deepEqual([...document.querySelectorAll("#mission-body thead th")].map((th) => th.textContent),
    ["Mission", "阶段", "前置 Mission", "目标分支", "会话"]);
  assert.equal(rowFor("Waiting demo").querySelector(".mission-status").textContent, "等待");
  assert.equal(rowFor("Gate demo").querySelector(".mission-status").textContent, "等待");
  assert.match(cellsFor("Waiting demo")[0].textContent, /M#03/);
  assert.equal(cellsFor("Waiting demo")[0].querySelector("button").textContent, "Waiting demo");
  assert.equal(cellsFor("HTTP demo")[2].textContent, "-");
  assert.equal(cellsFor("Gate demo")[2].textContent, "M#01");
  assert.equal(cellsFor("Waiting demo")[2].textContent, "M#01, M#02");
  const statusSelect = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  assert.ok([...statusSelect.options].some((option) => option.value === "等待"));
  statusSelect.value = "等待";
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
  assert.equal(created.number, 5);
  assert.deepEqual(created.dependencies.map((item) => item.id), created.dependencyIds);
  const numbersById = new Map([[published.id, published.number], [gate.id, gate.number]]);
  assert.deepEqual(
    created.dependencies.map((item) => item.number),
    created.dependencyIds.map((id) => numbersById.get(id)),
  );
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
  const nextStageMetrics = await waitForCodexMetrics(designSessionId, 3400, "next Mission stage ctx not updated");
  assert.equal(nextStageMetrics.modelContextWindow, 200000);
  assert.equal(nextStageMetrics.totalTokens, 9000);
  const nextStageSse = (await sseRoleMetrics(designSessionId)).filter((event) => event.roleId === codex.id);
  assert.equal(nextStageSse.at(-1).metrics.contextTokens, 3400);
  assert.equal(nextStageSse.at(-1).metrics.modelContextWindow, 200000);
  const review = route + "/reviews/" + final.reviews.at(-1).id;
  assert.match(await (await request(review + "/diff")).text(), /delivered/);
  assert.deepEqual(await json(review + "/snapshot"), ["tracked.txt"]);
  document.querySelector("#mission-table-open").click();
  await until(() => rowFor("Last waiting"), "last waiting row");
  const waitingFilter = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  waitingFilter.value = "等待";
  waitingFilter.dispatchEvent(new dom.window.Event("change"));
  assert.ok(rowFor("Last waiting"));
  assert.equal(rowFor("Last waiting").querySelector(".mission-status").textContent, "等待");
  assert.equal(cellsFor("Last waiting")[2].textContent, "M#01");
  assert.equal(rowFor("HTTP demo"), undefined);
  await json(review, "POST", { decision: "pass" });
  const done = await wait((mission) => mission.cleanup === "已清理");
  await until(() => {
    const select = document.querySelector('select[aria-label="筛选 Mission 状态"]');
    return select && ![...select.options].some((option) => option.value === "等待");
  }, "waiting filter option removed after polling");
  const polledSelect = document.querySelector('select[aria-label="筛选 Mission 状态"]');
  assert.equal(polledSelect.value, "");
  assert.ok(rowFor("Last waiting"));
  assert.notEqual(rowFor("Last waiting").querySelector(".mission-status").textContent, "等待");
  assert.equal(cellsFor("Last waiting")[2].textContent, "M#01");
  assert.ok(rowFor("HTTP demo"));
  assert.doesNotMatch(document.querySelector("#mission-body").textContent, /暂无 Mission/);
  const lastState = await waitMission(lastWaiting.id, (mission) => mission.execution === "done");
  assert.equal(lastState.status, "已完成");
  assert.equal(done.sessionId, design.sessionId);
  assert.match((await json("/api/sessions/" + done.sessionId)).session.title, /Mission.*HTTP demo/);
  const history = await json("/api/history?sessionId=" + done.sessionId);
  assert.ok(history.messages.some((message) => message.text?.includes("Fixture merge")));
  assert.equal(git(repo, ["show", "target:tracked.txt"]), "delivered\n");
  assert.equal((await json("/api/missions")).counts[codex.id], 8);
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
  assert.equal(finalDashboard.counts[codex.id], 12);

  const keepDraft = await json("/api/missions/drafts", "POST", {
    title: "Keep draft", requirement: "keep original", criteria: "", directory: repo, branch: "target",
  });
  const otherDraft = await json("/api/missions/drafts", "POST", {
    title: "Other draft", requirement: "other original", criteria: "", directory: repo, branch: "target",
  });
  const failDraft = await json("/api/missions/drafts", "POST", {
    title: "Fail draft", requirement: "fail original", criteria: "", directory: repo, branch: "target",
  });
  document.querySelector("#mission-table-open").click();
  await buttonWith("发布 Mission");
  (await buttonWith("发布 Mission")).click();
  await until(() => draftRow("Keep draft") && draftRow("Other draft") && draftRow("Fail draft"), "delete regression sidebar");
  (await buttonWith("Keep draft")).click();
  await until(() => field("title")?.value === "Keep draft", "keep draft loaded");
  await until(() => field("branch")?.value === "target", "keep draft branch restored");
  field("requirement").value = "keep unsaved edit";
  const missionsBeforeDelete = (await json("/api/missions")).missions.length;
  const otherDelete = draftRow("Other draft").querySelector(".mission-draft-delete");
  assert.equal(otherDelete.type, "button");
  assert.match(otherDelete.getAttribute("aria-label"), /Other draft/);
  assert.match(draftRow("Keep draft").querySelector(".mission-draft-delete").getAttribute("aria-label"), /Keep draft/);
  otherDelete.click();
  await until(() => !draftRow("Other draft"), "other draft row removed");
  assert.ok(draftRow("Keep draft"));
  assert.ok(draftRow("Fail draft"));
  assert.equal(document.querySelector("#mission-heading").textContent, "发布 Mission");
  assert.equal(field("title").value, "Keep draft");
  assert.equal(field("requirement").value, "keep unsaved edit");
  assert.equal((await request("/api/missions/drafts/" + otherDraft.id)).status, 404);
  assert.equal((await json("/api/missions")).missions.length, missionsBeforeDelete);
  (await buttonWith("保存草稿")).click();
  await until(() => document.querySelector("#mission-body").textContent.includes("草稿已保存"), "keep draft saved notice");
  const updatedKeep = await until(async () => {
    const record = await json("/api/missions/drafts/" + keepDraft.id);
    return record.version === 2 && record.requirement === "keep unsaved edit" ? record : null;
  }, "deleting other draft preserved current draft association");
  assert.equal(updatedKeep.branch, "target");
  assert.equal((await json("/api/missions/drafts")).drafts.filter((draft) => draft.title === "Keep draft").length, 1);

  field("requirement").value = "before deleting current";
  draftRow("Keep draft").querySelector(".mission-draft-delete").click();
  await until(() => !draftRow("Keep draft"), "current draft row removed");
  assert.equal(document.querySelector("#mission-heading").textContent, "发布 Mission");
  assert.equal(field("title").value, "Keep draft");
  assert.equal(field("requirement").value, "before deleting current");
  assert.equal(field("branch").value, "target");
  assert.ok(![...document.querySelectorAll("#mission-body .mission-draft-panel .mission-hint")]
    .some((node) => !node.hidden && node.textContent === "草稿已保存"));
  assert.equal((await request("/api/missions/drafts/" + keepDraft.id)).status, 404);
  assert.equal((await request("/api/missions/drafts/" + keepDraft.id, "DELETE")).status, 204);
  assert.equal((await request("/api/missions/drafts/" + keepDraft.id, "DELETE")).status, 204);
  const anonymousDelete = await fetch(base + "/api/missions/drafts/" + keepDraft.id, { method: "DELETE" });
  assert.equal(anonymousDelete.status, 401);
  assert.ok((await anonymousDelete.json()).error);

  (await buttonWith("保存草稿")).click();
  await until(() => document.querySelector("#mission-body").textContent.includes("草稿已保存"), "replacement draft saved notice");
  const replacement = await until(async () => {
    const { drafts } = await json("/api/missions/drafts");
    const item = drafts.find((draft) => draft.title === "Keep draft");
    if (!item || item.id === keepDraft.id) return null;
    const record = await json("/api/missions/drafts/" + item.id);
    return record.version === 1 && record.requirement === "before deleting current" ? record : null;
  }, "saving after deleting current draft creates new draft");
  assert.notEqual(replacement.id, keepDraft.id);
  assert.equal(replacement.branch, "target");
  await until(() => draftRow("Keep draft"), "replacement draft row rendered");

  field("requirement").value = "keep after failed delete";
  failedDraftDeletes.add("/api/missions/drafts/" + failDraft.id);
  draftRow("Fail draft").querySelector(".mission-draft-delete").click();
  await until(() => document.querySelector("#mission-error").textContent.includes("delete failed"), "failed delete error shown");
  assert.ok(draftRow("Fail draft"));
  assert.equal(field("title").value, "Keep draft");
  assert.equal(field("requirement").value, "keep after failed delete");
  assert.equal(field("branch").value, "target");
  draftRow("Fail draft").querySelector(".mission-draft-delete").click();
  await until(() => !draftRow("Fail draft"), "failed delete retry removes row");
  assert.equal((await request("/api/missions/drafts/" + failDraft.id)).status, 404);
  assert.ok(draftRow("Keep draft"));
  assert.equal(field("requirement").value, "keep after failed delete");

  git(repo, ["branch", "republish-target", "main"]);
  const republishOriginal = await json("/api/missions", "POST", {
    title: "Republish UI demo",
    requirement: "Old UI requirement",
    criteria: "Old UI criteria",
    directory: repo,
    branch: "republish-target",
    dependencyIds: [published.id],
  });
  assert.equal(republishOriginal.requirementRevision, 1);
  assert.equal(republishOriginal.canRepublish, true);
  let republishMission = await waitMission(republishOriginal.id, (mission) =>
    mission.canRepublish === true && mission.execution === "review" && mission.reviews.length > 0);
  const oldRepublishReviewId = republishMission.reviews.at(-1).id;
  const republishRoute = "/api/missions/" + republishOriginal.id + "/republish";
  for (const headers of [
    { "Content-Type": "application/json" },
    { "Content-Type": "application/json", "x-internal-token": process.env.PERMISSION_INTERNAL_TOKEN },
  ]) {
    const response = await fetch(base + republishRoute, {
      method: "POST",
      headers,
      body: JSON.stringify({ requirement: "No auth", criteria: "No auth", expectedRevision: 1 }),
    });
    assert.equal(response.status, 401);
    assert.ok((await response.json()).error);
  }
  const missingRepublish = await request("/api/missions/missing/republish", "POST", {
    requirement: "Missing", criteria: "Missing", expectedRevision: 1,
  });
  assert.equal(missingRepublish.status, 404);
  assert.ok((await missingRepublish.json()).error);
  for (const payload of [
    undefined, {}, { requirement: "x", criteria: "y", expectedRevision: 0 },
    { requirement: "x", criteria: "y", expectedRevision: "1" },
    { requirement: "", criteria: "y", expectedRevision: 1 },
    { requirement: "x", criteria: "y".repeat(12001), expectedRevision: 1 },
  ]) {
    const response = await request(republishRoute, "POST", payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.ok((await response.json()).error);
  }
  const sameRepublish = await request(republishRoute, "POST", {
    requirement: "Old UI requirement", criteria: "Old UI criteria", expectedRevision: 1,
  });
  assert.equal(sameRepublish.status, 409);
  assert.match((await sameRepublish.json()).error, /未变化/);
  const staleRepublish = await request(republishRoute, "POST", {
    requirement: "Stale requirement", criteria: "Stale criteria", expectedRevision: 2,
  });
  assert.equal(staleRepublish.status, 409);
  assert.match((await staleRepublish.json()).error, /版本/);

  let republishDashboardFetches = 0;
  const fetchWithRepublishCount = dom.window.fetch;
  dom.window.fetch = (url, options) => {
    const pathname = new URL(String(url), base).pathname;
    if (pathname === "/api/missions" && String(options?.method || "GET").toUpperCase() === "GET") {
      republishDashboardFetches++;
    }
    return fetchWithRepublishCount(url, options);
  };
  document.querySelector("#permission-table-open").click();
  await until(() => document.querySelector("#mission-heading").textContent === "Permission Table"
    && document.querySelector("#mission-body").textContent.includes("Republish UI demo"),
  "old pending review not listed before republish");
  document.querySelector("#mission-table-open").click();
  await until(() => document.querySelector("#mission-heading").textContent === "Mission Table", "list did not reopen");
  await until(() => rowFor("Republish UI demo"), "republish row missing");
  (await buttonWith("Republish UI demo")).click();
  await until(() => document.querySelector("#mission-heading").textContent === "Republish UI demo"
    && document.querySelector("#mission-body").textContent.includes("修改需求"), "republish detail missing");
  const modifyRequirement = await buttonWith("修改需求");
  assert.equal(modifyRequirement.disabled, false);
  modifyRequirement.click();
  await until(() => document.querySelector("#mission-heading").textContent === "修改需求"
    && field("requirement") && field("criteria"), "republish form missing");
  assert.equal(field("requirement").value, "Old UI requirement");
  assert.equal(field("criteria").value, "Old UI criteria");
  field("requirement").value = "";
  field("criteria").value = "Edited criteria preserved";
  (await buttonWith("重新发布")).click();
  await until(() => document.querySelector("#mission-body .mission-form-error")?.textContent.length > 0,
    "republish form error missing");
  assert.match(document.querySelector("#mission-body .mission-form-error").textContent, /需求/);
  assert.equal(document.querySelector("#mission-error").textContent, "");
  assert.equal(field("requirement").value, "");
  assert.equal(field("criteria").value, "Edited criteria preserved");
  await until(() => {
    const control = [...document.querySelectorAll("#mission-body button")].find((item) => item.textContent === "重新发布");
    return control && control.disabled === false;
  }, "republish button not re-enabled after failure");
  field("requirement").value = "Updated UI requirement";
  field("criteria").value = "Updated UI criteria";
  const republishFetchesBefore = republishDashboardFetches;
  (await buttonWith("重新发布")).click();
  await until(() => document.querySelector("#mission-heading").textContent === "Republish UI demo"
    && document.querySelector("#mission-body").textContent.includes("需求版本 · 第 2 版"),
  "republish did not return to updated detail");
  assert.ok(republishDashboardFetches > republishFetchesBefore, "dashboard not refreshed after republish");
  await json("/api/missions/" + republishOriginal.id + "/review-policy", "PATCH", { skipHumanReview: true });
  const republished = await json("/api/missions/" + republishOriginal.id);
  assert.equal(republished.requirementRevision, 2);
  assert.equal(republished.requirement, "Updated UI requirement");
  assert.equal(republished.criteria, "Updated UI criteria");
  assert.equal(republished.number, republishOriginal.number);
  assert.equal(republished.requirementHistory.length, 1);
  assert.equal(republished.requirementHistory[0].requirement, "Old UI requirement");
  const oldReviewAfterRepublish = republished.reviews.find((review) => review.id === oldRepublishReviewId);
  assert.equal(oldReviewAfterRepublish.superseded, true);
  assert.equal(oldReviewAfterRepublish.revision, 1);
  await waitUntil(async () => {
    const data = await json("/api/missions");
    const item = data.missions.find((entry) => entry.id === republishOriginal.id);
    return item && !item.review;
  }, "old pending review still effective after republish");
  document.querySelector("#permission-table-open").click();
  await until(() => {
    const text = document.querySelector("#mission-body").textContent;
    const badges = [...document.querySelectorAll("[data-permission-count]")];
    return document.querySelector("#mission-heading").textContent === "Permission Table"
      && text.includes("暂无待评审 Mission") && !text.includes("Republish UI demo")
      && badges.every((badge) => badge.hidden === true);
  }, "Permission Table still lists old republished todo");
  const republishDone = await waitMission(republishOriginal.id, (mission) => mission.execution === "done");
  assert.equal(republishDone.status, "已完成");
  assert.equal(republishDone.requirementRevision, 2);

  // ── Mission 讨论：阻塞期间可连续追问、终止讨论不影响阻塞、重试继续阶段流程 ──
  git(repo, ["branch", "discuss-target", "main"]);
  process.env.MISSION_FIXTURE_BLOCK_ONCE_DIR = temp;
  const discussionMission = await json("/api/missions", "POST", {
    title: "Discussion HTTP demo",
    requirement: "Change tracked.txt",
    criteria: "Target contains delivered",
    directory: repo,
    branch: "discuss-target",
  });
  const discussionRoute = "/api/missions/" + discussionMission.id;
  const blockedDiscussion = await waitUntil(async () => {
    const mission = await json(discussionRoute);
    if (mission.sessionId) sessionIds.add(mission.sessionId);
    return mission.execution === "blocked" ? mission : null;
  }, "discussion mission did not block");
  const discussionSession = blockedDiscussion.sessionId;
  assert.ok(discussionSession);
  assert.equal(blockedDiscussion.stage, "design");
  assert.equal(blockedDiscussion.error, "Fixture blocked");
  const sessionDetail = await json("/api/sessions/" + encodeURIComponent(discussionSession));
  assert.deepEqual(sessionDetail.session.missionRoles, [codex.id]);
  assert.ok(sessionDetail.session.missionRoleMembers.some((role) =>
    role.id === codex.id && role.name === codex.name && !role.archived));
  await json("/api/sessions/" + encodeURIComponent(discussionSession) + "/members/" + encodeURIComponent(codex.id), "DELETE");
  const sessionWithoutMember = await json("/api/sessions/" + encodeURIComponent(discussionSession));
  assert.ok(sessionWithoutMember.session.missionRoleMembers.some((role) =>
    role.id === codex.id && role.name === codex.name && !role.archived));
  await delay(250);
  const missionState = async () => {
    const mission = await json(discussionRoute);
    return {
      execution: mission.execution, status: mission.status, stage: mission.stage,
      error: mission.error, attempts: mission.attempts, nextAt: mission.nextAt, updatedAt: mission.updatedAt,
    };
  };
  const stateBeforeDiscussion = await missionState();
  const discussionHistory = () => json("/api/history?sessionId=" + encodeURIComponent(discussionSession));
  async function waitDiscussionReply(messageId, pattern) {
    return waitUntil(async () => {
      const history = await discussionHistory();
      const reply = history.messages.find((message) =>
        message.role === "assistant" && message.replyTo === messageId && pattern.test(message.text || ""));
      return reply ? { history, reply } : null;
    }, "discussion reply missing for " + messageId, 12000);
  }
  const firstQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: "第一个问题", requestId: "discuss-http-1",
  });
  assert.equal(firstQuestion.resumed, false);
  assert.deepEqual(firstQuestion.mentions, []);
  const firstReply = await waitDiscussionReply(firstQuestion.messageId, /讨论回复（design·Fixture blocked）：第一个问题/);
  assert.equal(firstReply.reply.character, codex.name);
  assert.deepEqual(await missionState(), stateBeforeDiscussion);
  const duplicateQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: "第一个问题", requestId: "discuss-http-1",
  });
  assert.deepEqual(duplicateQuestion, firstQuestion);
  const conflictQuestion = await request("/api/chat", "POST", {
    sessionId: discussionSession, text: "不同内容", requestId: "discuss-http-1",
  });
  assert.equal(conflictQuestion.status, 409);
  await delay(150);
  const afterDuplicate = await discussionHistory();
  assert.equal(afterDuplicate.messages.filter((message) => message.role === "user" && message.id === firstQuestion.messageId).length, 1);
  assert.equal(afterDuplicate.messages.filter((message) => message.role === "assistant" && message.replyTo === firstQuestion.messageId).length, 1);

  const secondQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: `@${codex.name} 第二个问题`, requestId: "discuss-http-2",
  });
  const secondReply = await waitDiscussionReply(secondQuestion.messageId, /含历史:第一个问题.*第二个问题/);
  assert.equal(secondReply.reply.character, codex.name);
  assert.deepEqual(await missionState(), stateBeforeDiscussion);

  const waitQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: "[wait] 讨论中终止", requestId: "discuss-http-wait",
  });
  await waitUntil(async () => {
    const history = await discussionHistory();
    return history.activeThinking.some((entry) => entry.messageId === waitQuestion.messageId);
  }, "wait discussion did not start", 8000);
  const mismatchedAbort = await request("/api/abort-invoke", "POST", {
    browserSessionId: discussionSession, character: codex.name, messageId: "stale-parent",
  });
  assert.equal(mismatchedAbort.status, 409);
  const missingMessageAbort = await request("/api/abort-invoke", "POST", {
    browserSessionId: discussionSession, character: codex.name,
  });
  assert.equal(missingMessageAbort.status, 400);
  const stillWaitHistory = await discussionHistory();
  assert.ok(stillWaitHistory.activeThinking.some((entry) => entry.messageId === waitQuestion.messageId));
  assert.deepEqual(await missionState(), stateBeforeDiscussion);
  const raceApproval = await request("/api/permission-request", "POST", {
    toolName: "SendMessage",
    toolUseId: "discuss-race-approval",
    input: { text: "迟到回复" },
    browserSessionId: discussionSession,
    character: codex.name,
    timestamp: Date.now(),
  });
  assert.equal(raceApproval.status, 200);
  assert.equal((await raceApproval.json()).behavior, "allow");
  const aborted = await request("/api/abort-invoke", "POST", {
    browserSessionId: discussionSession, character: codex.name, messageId: waitQuestion.messageId,
  });
  assert.equal(aborted.status, 200);
  assert.equal((await aborted.json()).aborted, true);
  await waitUntil(async () => {
    const mission = await json(discussionRoute);
    return (mission.discussions || []).find((entry) => entry.messageId === waitQuestion.messageId)?.status === "cancelled";
  }, "discussion was not cancelled");
  const lateReply = await request("/api/mcp-send-message", "POST", {
    text: "迟到回复", atTargets: [], threadId: null, requestId: "discuss-race-approval",
  });
  assert.ok([403, 409].includes(lateReply.status), "终止后迟到的回复许可应失效");
  assert.ok((await lateReply.json()).error);
  const cancelledHistory = await discussionHistory();
  assert.ok(!cancelledHistory.messages.some((message) => message.replyTo === waitQuestion.messageId));
  assert.ok(!cancelledHistory.messages.some((message) => message.text === "迟到回复"));
  assert.ok(cancelledHistory.messages.some((message) => message.role === "user" && message.id === waitQuestion.messageId));
  assert.deepEqual(await missionState(), stateBeforeDiscussion);

  const followQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: "终止后新问题", requestId: "discuss-http-3",
  });
  await waitDiscussionReply(followQuestion.messageId, /终止后新问题/);
  assert.deepEqual(await missionState(), stateBeforeDiscussion);

  const retriedDiscussion = await json(discussionRoute + "/retry", "POST", {});
  assert.equal(retriedDiscussion.execution, "queued");
  const reviewedDiscussion = await waitUntil(async () => {
    const mission = await json(discussionRoute);
    return mission.status === "待方案评审" ? mission : null;
  }, "discussion mission did not advance after retry", 12000);
  assert.equal(reviewedDiscussion.stage, "design");
  assert.equal(reviewedDiscussion.reviews.length, 1);
  assert.match(reviewedDiscussion.reviews[0].markdown, /终止后新问题/);
  assert.equal(reviewedDiscussion.history.filter((entry) =>
    String(entry.text || "").includes("派发阶段「设计中」")).length, 2);
  assert.equal(reviewedDiscussion.humanMessages.length, 4);

  const reviewQuestion = await json("/api/chat", "POST", {
    sessionId: discussionSession, text: "评审阶段问题", requestId: "discuss-http-review",
  });
  await waitDiscussionReply(reviewQuestion.messageId, /评审阶段问题/);
  const reviewMission = await json(discussionRoute);
  assert.equal(reviewMission.execution, "review");
  assert.equal(reviewMission.status, "待方案评审");
  assert.equal(reviewMission.stage, "design");

  const stateBeforeLongDiscussion = await missionState();
  process.env.MISSION_FIXTURE_DISCUSSION_REPLY_CHARS = "4500";
  try {
    const longQuestions = [
      "问".repeat(3500) + "第一轮",
      "问".repeat(3500) + "第二轮",
      "问".repeat(3500) + "第三轮",
    ];
    for (const [index, text] of longQuestions.entries()) {
      const question = await json("/api/chat", "POST", {
        sessionId: discussionSession, text, requestId: "discuss-long-" + index,
      });
      const response = await waitDiscussionReply(question.messageId, /^答/);
      assert.equal(response.reply.character, codex.name);
      assert.equal(response.reply.text.length, 4500);
    }
    const shortFollowUp = await json("/api/chat", "POST", {
      sessionId: discussionSession, text: "最后的短追问", requestId: "discuss-long-followup",
    });
    const finalReply = await waitDiscussionReply(shortFollowUp.messageId, /^答/);
    assert.equal(finalReply.reply.character, codex.name);
    assert.equal(finalReply.reply.text.length, 4500);
    assert.deepEqual(await missionState(), stateBeforeLongDiscussion);
  } finally {
    delete process.env.MISSION_FIXTURE_DISCUSSION_REPLY_CHARS;
  }

  // 长讨论后在阻塞状态下从 Mission Table 重试：阶段提示须受控且能正常启动 Codex。
  git(repo, ["branch", "retry-discuss-target", "main"]);
  const longRetryMission = await json("/api/missions", "POST", {
    title: "Long discussion retry demo",
    requirement: "需".repeat(5000),
    criteria: "Target contains delivered",
    directory: repo,
    branch: "retry-discuss-target",
  });
  const longRetryRoute = "/api/missions/" + longRetryMission.id;
  const longRetryBlocked = await waitUntil(async () => {
    const mission = await json(longRetryRoute);
    if (mission.sessionId) sessionIds.add(mission.sessionId);
    return mission.execution === "blocked" ? mission : null;
  }, "long retry mission did not block", 12000);
  const longRetrySession = longRetryBlocked.sessionId;
  await delay(250);
  const longRetryState = async () => {
    const mission = await json(longRetryRoute);
    return {
      execution: mission.execution, status: mission.status, stage: mission.stage,
      error: mission.error, attempts: mission.attempts, nextAt: mission.nextAt, updatedAt: mission.updatedAt,
    };
  };
  const longRetryBefore = await longRetryState();
  const longRetryHistory = () => json("/api/history?sessionId=" + encodeURIComponent(longRetrySession));
  async function waitLongRetryReply(messageId, pattern) {
    return waitUntil(async () => {
      const history = await longRetryHistory();
      return history.messages.find((message) =>
        message.role === "assistant" && message.replyTo === messageId && pattern.test(message.text || "")) || null;
    }, "long retry reply missing for " + messageId, 18000);
  }
  process.env.MISSION_FIXTURE_DISCUSSION_REPLY_CHARS = "4500";
  try {
    for (let index = 0; index < 5; index += 1) {
      const question = await json("/api/chat", "POST", {
        sessionId: longRetrySession,
        text: `长问题${index}` + "问".repeat(3996),
        requestId: "retry-discuss-long-" + index,
      });
      const reply = await waitLongRetryReply(question.messageId, /^答/);
      assert.equal(reply.text.length, 4500);
    }
  } finally {
    delete process.env.MISSION_FIXTURE_DISCUSSION_REPLY_CHARS;
  }
  assert.deepEqual(await longRetryState(), longRetryBefore);
  const longRetryQueued = await json(longRetryRoute + "/retry", "POST", {});
  assert.equal(longRetryQueued.execution, "queued");
  const longRetryAdvanced = await waitUntil(async () => {
    const mission = await json(longRetryRoute);
    if (mission.execution === "blocked" && mission.attempts > 0) assert.fail(JSON.stringify(mission));
    return mission.status === "待方案评审" ? mission : null;
  }, "long retry mission did not advance after Mission Table retry", 20000);
  assert.equal(longRetryAdvanced.stage, "design");
  assert.equal(longRetryAdvanced.reviews.length, 1);
  assert.ok(longRetryAdvanced.reviews[0].markdown.includes("长问题4"));
});
