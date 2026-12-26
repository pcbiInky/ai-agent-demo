"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { DatabaseSync } = require("node:sqlite");
const { createMissionWorkflow } = require("../lib/mission-workflow");
const { git, commit } = require("../lib/mission-git");

function throwsStatus(fn, status, pattern) {
  assert.throws(fn, (error) => {
    assert.equal(error.status, status);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function fixture(t, runRole) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-workflow-test-"));
  const repository = path.join(tmp, "repository");
  const subdir = path.join(repository, "app");
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(subdir, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Workflow test"]);
  git(repository, ["config", "user.email", "workflow@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  git(repository, ["branch", "delivery"]);
  const opened = new Set();
  const events = [];
  let workflow;
  const setup = () => createMissionWorkflow({
    storage: path.join(tmp, "missions.sqlite"),
    getRole: (id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined,
    openSession: (mission) => opened.add(mission.sessionId),
    postEvent: (id, entry) => events.push({ id, ...entry }),
    runRole: (task) => runRole(workflow, task),
  });
  workflow = setup();
  t.after(() => {
    workflow.close();
    fs.rmSync(tmp, { force: true, recursive: true });
  });
  workflow.setSettings({ architect: "se", developer: "dev" });
  const mission = workflow.publish({
    title: "Change code",
    requirement: "Change example.js",
    criteria: "File contains done",
    directory: subdir,
    branch: "delivery",
  });

  return {
    repository, mission, opened, events,
    workflow: () => workflow,
    reload() { workflow.close(); workflow = setup(); return workflow; },
  };
}

async function waitFor(fix, id, predicate) {
  for (let index = 0; index < 400; index++) {
    const workflow = fix.workflow();
    workflow.scan();
    const mission = workflow.get(id);
    if (predicate(mission)) return mission;
    await delay(25);
  }
  assert.fail(JSON.stringify(fix.workflow().get(id)));
}

test("Mission reviews, recovery, verified commit, merge, worktree cleanup and counts", async (t) => {
  const stages = [];
  let devAttempts = 0;
  let round = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    stages.push({ stage: task.context.stage, id: task.sessionId, cwd: task.cwd, runId: task.runId });
    const context = workflow.info(task.runId);
    assert.throws(() => workflow.info(task.runId, "unrelated"), /只能读取当前 Mission/);
    const report = (action, fields) => {
      const input = { requestId: task.runId, action, summary: action, ...fields };
      const state = workflow.report(task.runId, input);
      assert.deepEqual(workflow.report(task.runId, input), state);
    };
    if (context.stage === "design") {
      report("design", { markdown: "# Plan\n\nChange the example." });
    } else if (context.stage === "development") {
      assert.equal(path.basename(task.cwd), "app");
      devAttempts++;
      if (devAttempts === 1) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "done\n");
        throw new Error("fixture CLI disconnected");
      }
      if (devAttempts === 2) {
        assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /done/);
        return {};
      }
      assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /done/);
      fs.writeFileSync(path.join(task.cwd, "example.js"), `done ${++round}\n`);
      report("development", { tests: "fixture assertions passed" });
    } else if (context.stage === "acceptance") {
      assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /done/);
      assert.match(git(task.tree, ["show", "HEAD:app/example.js"]), /done/);
      report("acceptance", { decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Implement Mission"]);
      report("commit");
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return { sessionId: context.stage + "-provider" };
  });
  const id = fix.mission.id;
  assert.equal(fix.mission.sessionId, null);
  let m = await waitFor(fix, id, (item) => item.status === "待方案评审");
  const initialReview = m.reviews.at(-1).id;
  fix.workflow().decide(id, initialReview, { decision: "return", comment: "Add detail" });
  assert.throws(() => fix.workflow().decide(id, initialReview, { decision: "pass" }), /评审已失效/);
  m = await waitFor(fix, id, (item) => item.reviews.length === 2);
  const session = m.sessionId;

  const restored = fix.reload();
  assert.equal(restored.get(id).sessionId, session);
  restored.decide(id, m.reviews.at(-1).id, { decision: "pass" });
  m = await waitFor(fix, id, (item) => item.status === "完成待铲屎官验收");
  assert.equal(devAttempts, 3);
  const firstFinal = m.reviews.at(-1);
  assert.match(restored.diff(id, firstFinal.id), /done 1/);
  assert.equal(commit(fix.repository, "delivery"), firstFinal.base);
  restored.decide(id, firstFinal.id, { decision: "return", comment: "Again" });

  m = await waitFor(fix, id, (item) => item.reviews.length === 4 && item.status === "完成待铲屎官验收");
  const final = m.reviews.at(-1);
  assert.match(restored.diff(id, final.id, true), /done 2/);
  restored.decide(id, final.id, { decision: "pass" });
  m = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(m.status, "已完成");
  assert.equal(fs.existsSync(m.paths.development), false);
  assert.equal(fs.existsSync(m.paths.integration), false);
  assert.equal(fs.existsSync(m.paths.design), false);
  assert.ok(m.acceptanceTrees.every((tree) => !fs.existsSync(tree)));
  assert.match(git(fix.repository, ["show", "delivery:app/example.js"]), /done 2/);
  assert.equal(fs.readFileSync(path.join(fix.repository, "app", "example.js"), "utf8"), "base\n");
  assert.deepEqual(restored.dashboard().counts, { se: 3, dev: 1 });
  assert.equal(fix.opened.size, 1);
  assert.ok(stages.every((stage) => stage.id === session));
  assert.deepEqual(stages.slice(0, 4).map((stage) => stage.stage), ["design", "design", "development", "development"]);
  assert.equal(stages[2].cwd, stages[3].cwd);
  assert.ok(fix.events.some((event) => event.text.includes("尚未提交当前阶段结果")));
  assert.ok(fix.events.some((event) => event.text.includes("fixture CLI disconnected")));
  assert.throws(() => restored.report(stages[0].runId, { action: "design" }), /凭证无效/);
  assert.match(restored.diff(id, final.id), /done 2/);
  assert.deepEqual(restored.snapshot(id, final.id), ["app/example.js"]);
  assert.equal(restored.snapshot(id, final.id, "app/example.js"), "done 2\n");
});

test("claim honors concurrency and avoids duplicate invocation during repeated scans", async (t) => {
  const running = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    await new Promise((release) => running.push({
      task, release() {
        workflow.report(task.runId, { action: "design", requestId: task.runId, summary: "Plan", markdown: "# Design" });
        release();
      },
    }));
  });
  const workflow = fix.workflow();
  const second = workflow.publish({ title: "Another", requirement: "Change", criteria: "Done", directory: fix.repository, branch: "delivery" });
  workflow.scan();
  workflow.scan();
  assert.equal(running.length, 1);
  assert.equal(workflow.get(second.id).sessionId, null);
  running[0].release();
  await waitFor(fix, second.id, () => running.length === 2);
  assert.notEqual(running[0].task.sessionId, running[1].task.sessionId);
  running[1].release();
  await waitFor(fix, second.id, (mission) => mission.status === "待方案评审");
  await delay(0);
});

test("drafts initialize empty and legacy databases without configured workflow roles", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-draft-storage-"));
  const emptyStorage = path.join(tmp, "empty.sqlite");
  const legacyStorage = path.join(tmp, "legacy.sqlite");
  let workflow;
  let legacyWorkflow;
  t.after(() => {
    workflow?.close();
    legacyWorkflow?.close();
    fs.rmSync(tmp, { force: true, recursive: true });
  });
  let opened = 0;
  let events = 0;
  let runs = 0;
  workflow = createMissionWorkflow({
    storage: emptyStorage,
    getRole: () => undefined,
    openSession: () => { opened++; },
    postEvent: () => { events++; },
    runRole: async () => { runs++; return {}; },
  });
  assert.deepEqual(workflow.listDrafts(), []);
  const created = workflow.createDraft({
    title: "", requirement: "多行\n  保留空白  ", criteria: "", directory: "", branch: "",
  });
  assert.equal(created.version, 1);
  assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(workflow.listDrafts(), [{ id: created.id, title: "", updatedAt: created.updatedAt }]);
  assert.equal(opened, 0);
  assert.equal(events, 0);
  assert.equal(runs, 0);
  workflow.close();
  workflow = null;

  const legacy = new DatabaseSync(legacyStorage);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE mission (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, version INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE mission_setting (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
  `);
  const oldMission = {
    id: "old-mission", sessionId: null, version: 0, title: "旧任务", requirement: "旧需求", criteria: "旧标准",
    repo: { root: tmp, commonDir: tmp, directory: tmp, subdir: "", branch: "main", ref: "refs/heads/main", base: "base" },
    roles: { architect: "se", developer: "dev" }, active: null, history: [], outbox: [], reviews: [], completions: [],
    acceptanceTrees: [], contexts: {}, createdAt: 1, updatedAt: 2, stage: "design", status: "待设计",
    execution: "paused", attempts: 0, nextAt: 0, error: null,
    paths: { design: "d", development: "dev", integration: "i", feature: "f" },
  };
  legacy.prepare("INSERT INTO mission VALUES (?, ?, ?, ?)").run(oldMission.id, null, 0, JSON.stringify(oldMission));
  legacy.close();

  let legacyOpened = 0;
  let legacyRuns = 0;
  legacyWorkflow = createMissionWorkflow({
    storage: legacyStorage,
    getRole: () => undefined,
    openSession: () => { legacyOpened++; },
    postEvent: () => {},
    runRole: async () => { legacyRuns++; return {}; },
  });
  const before = legacyWorkflow.dashboard();
  assert.equal(before.missions.length, 1);
  assert.equal(legacyWorkflow.get(oldMission.id).title, "旧任务");
  const legacyDraft = legacyWorkflow.createDraft({
    title: "旧库草稿", requirement: "第一行\n第二行", criteria: "", directory: "", branch: "",
  });
  assert.equal(legacyWorkflow.getDraft(legacyDraft.id).requirement, "第一行\n第二行");
  assert.equal(legacyWorkflow.listDrafts().length, 1);
  assert.deepEqual(legacyWorkflow.dashboard(), before);
  assert.equal(legacyOpened, 0);
  assert.equal(legacyRuns, 0);
});

test("drafts persist multiple same-name snapshots, reload, and reject conflicts and invalid input", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-draft-test-"));
  const storage = path.join(tmp, "drafts.sqlite");
  let workflow;
  t.after(() => {
    workflow?.close();
    fs.rmSync(tmp, { force: true, recursive: true });
  });
  function setup() {
    return createMissionWorkflow({
      storage,
      getRole: () => undefined,
      openSession: () => { throw new Error("draft must not open sessions"); },
      postEvent: () => { throw new Error("draft must not post events"); },
      runRole: async () => { throw new Error("draft must not schedule roles"); },
    });
  }
  workflow = setup();
  const snapshotA = {
    title: "同名草稿", requirement: "  第一行\n第二行  \n", criteria: "", directory: "", branch: "",
  };
  const a = workflow.createDraft(snapshotA);
  const b = workflow.createDraft({
    title: "同名草稿", requirement: "B 草稿\n", criteria: "  验收  ", directory: "/tmp/repo", branch: "topic",
  });
  assert.equal(a.version, 1);
  assert.equal(b.version, 1);
  assert.notEqual(a.id, b.id);
  assert.equal(a.title, snapshotA.title);
  assert.equal(a.requirement, snapshotA.requirement);
  assert.equal(a.criteria, "");
  assert.equal(a.directory, "");
  assert.equal(a.branch, "");
  assert.deepEqual(workflow.getDraft(a.id), a);
  assert.equal(workflow.getDraft(b.id).requirement, "B 草稿\n");
  assert.equal(workflow.getDraft(b.id).criteria, "  验收  ");

  await delay(5);
  const updatedA = workflow.updateDraft(a.id, {
    ...snapshotA, title: "同名草稿", requirement: "  更新\n第三行  ", version: 1,
  });
  assert.equal(updatedA.version, 2);
  assert.equal(updatedA.createdAt, a.createdAt);
  assert.ok(updatedA.updatedAt >= a.updatedAt);
  assert.equal(updatedA.requirement, "  更新\n第三行  ");
  assert.equal(updatedA.branch, "");
  const list = workflow.listDrafts();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, updatedA.id);
  assert.equal(list[1].id, b.id);
  assert.equal(list[0].title, "同名草稿");

  throwsStatus(() => workflow.updateDraft(a.id, { ...snapshotA, version: 1 }), 409, /重新加载/);
  assert.equal(workflow.getDraft(a.id).version, 2);
  throwsStatus(() => workflow.getDraft("missing-draft"), 404);
  throwsStatus(() => workflow.updateDraft("missing-draft", { ...snapshotA, version: 1 }), 404);

  const invalidInputs = [
    null, [], {},
    { ...snapshotA, title: 1 },
    { ...snapshotA, title: "a".repeat(151) },
    { ...snapshotA, requirement: "a".repeat(12_001) },
    { ...snapshotA, criteria: "a".repeat(12_001) },
    { ...snapshotA, directory: "a".repeat(3_001) },
    { ...snapshotA, branch: "a".repeat(3_001) },
    { title: "缺少字段" },
  ];
  for (const input of invalidInputs) throwsStatus(() => workflow.createDraft(input), 400);
  throwsStatus(() => workflow.updateDraft(a.id, { ...snapshotA, version: 0 }), 400);
  throwsStatus(() => workflow.updateDraft(a.id, { ...snapshotA }), 400);
  throwsStatus(() => workflow.updateDraft(a.id, null), 400);
  assert.equal(workflow.getDraft(a.id).version, 2);

  workflow.close();
  workflow = setup();
  const reloaded = workflow.getDraft(a.id);
  assert.equal(reloaded.id, updatedA.id);
  assert.equal(reloaded.version, 2);
  assert.equal(reloaded.requirement, "  更新\n第三行  ");
  assert.equal(reloaded.branch, "");
  assert.equal(workflow.getDraft(b.id).title, "同名草稿");
  assert.deepEqual(workflow.listDrafts().map((draft) => draft.id), [updatedA.id, b.id]);
});

test("draft operations leave formal missions, settings and scheduling untouched", (t) => {
  let runs = 0;
  const fix = fixture(t, async () => { runs++; throw new Error("draft must not dispatch roles"); });
  const workflow = fix.workflow();
  const missionBefore = workflow.get(fix.mission.id);
  const dashboardBefore = workflow.dashboard();
  const settingsBefore = workflow.settings();
  const draft = workflow.createDraft({
    title: "草稿", requirement: "草稿需求", criteria: "", directory: fix.repository, branch: "delivery",
  });
  assert.equal(workflow.listDrafts().length, 1);
  assert.equal(workflow.getDraft(draft.id).requirement, "草稿需求");
  const updated = workflow.updateDraft(draft.id, {
    title: "草稿已改", requirement: "草稿需求\n第二行", criteria: "验收", directory: fix.repository, branch: "",
    version: 1,
  });
  assert.equal(updated.version, 2);
  assert.deepEqual(workflow.dashboard(), dashboardBefore);
  assert.deepEqual(workflow.settings(), settingsBefore);
  assert.deepEqual(workflow.get(fix.mission.id), missionBefore);
  assert.equal(fix.opened.size, 0);
  assert.equal(fix.events.length, 0);
  assert.equal(runs, 0);
});
