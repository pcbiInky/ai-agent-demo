"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { DatabaseSync } = require("node:sqlite");
const { createMissionWorkflow } = require("../lib/mission-workflow");
const { missionPrompt, missionDiscussionPrompt } = require("../lib/mission-routes");
const { git, commit } = require("../lib/mission-git");

function throwsStatus(fn, status, pattern) {
  assert.throws(fn, (error) => {
    assert.equal(error.status, status);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function fixture(t, runRole, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-workflow-test-"));
  const repository = path.join(tmp, "repository");
  const subdir = path.join(repository, "app");
  fs.mkdirSync(subdir, { recursive: true });
  if (options.init) options.init(repository, subdir);
  fs.writeFileSync(path.join(subdir, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Workflow test"]);
  git(repository, ["config", "user.email", "workflow@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  git(repository, ["branch", "delivery"]);
  const storage = path.join(tmp, "missions.sqlite");
  const opened = new Set();
  const events = [];
  let workflow;
  const setup = () => createMissionWorkflow({
    storage,
    getRole: options.getRole || ((id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined),
    openSession: (mission) => opened.add(mission.sessionId),
    postEvent: (id, entry) => {
      if (options.postEvent) return options.postEvent(id, entry, events);
      events.push({ id, ...entry });
    },
    runRole: (task) => runRole(workflow, task),
    ...(options.runDiscussion && { runDiscussion: (task) => options.runDiscussion(workflow, task) }),
    ...(options.hasReply && { hasReply: options.hasReply }),
    ...(options.readMessages && { readMessages: options.readMessages }),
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
    ...(options.publish || {}),
  });

  return {
    repository, storage, mission, opened, events,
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
  assert.equal(fix.mission.skipHumanReview, false);
  let m = await waitFor(fix, id, (item) => item.status === "待方案评审");
  assert.equal(fix.workflow().dashboard().missions.find((item) => item.id === id).review.kind, "design");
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

test("skipHumanReview auto-approves design and final reviews through delivery", async (t) => {
  const stages = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    stages.push(context.stage);
    const report = (action, fields) => {
      const input = { requestId: task.runId + ":" + action, action, summary: action, ...fields };
      const state = workflow.report(task.runId, input);
      assert.deepEqual(workflow.report(task.runId, input), state);
      return state;
    };
    if (context.stage === "design") {
      assert.equal(context.design, undefined);
      const state = report("design", { markdown: "# Auto Plan\n\nShip it." });
      assert.equal(state.status, "待开发");
      assert.equal(state.execution, "queued");
      const mission = workflow.get(context.id);
      assert.equal(mission.reviews.length, 1);
      assert.equal(mission.reviews[0].decision, "pass");
      assert.equal(mission.reviews[0].decisionSource, "automatic");
      assert.equal(mission.approvedDesign, mission.reviews[0].id);
      assert.equal(workflow.dashboard().missions.find((item) => item.id === context.id).review, null);
    } else if (context.stage === "development") {
      assert.match(context.design, /# Auto Plan/);
      assert.equal(context.previousAttempt, null);
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done auto\n");
      report("development", { tests: "auto tests passed" });
    } else if (context.stage === "acceptance") {
      assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /done auto/);
      report("acceptance", { decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Auto mission"]);
      const state = report("commit");
      assert.equal(state.status, "待合并");
      assert.equal(state.execution, "queued");
      const mission = workflow.get(context.id);
      assert.equal(mission.reviews.length, 2);
      assert.equal(mission.reviews[1].decision, "pass");
      assert.equal(mission.reviews[1].decisionSource, "automatic");
      assert.equal(mission.approvedHead, mission.reviews[1].head);
      assert.equal(mission.deliveredHead, mission.reviews[1].head);
    } else if (context.stage === "merge") {
      assert.equal(context.approvedHead, workflow.get(context.id).reviews[1].head);
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return { sessionId: context.stage + "-auto" };
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  assert.equal(fix.mission.skipHumanReview, true);
  const mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.deepEqual(stages, ["design", "development", "acceptance", "commit", "merge"]);
  assert.equal(mission.status, "已完成");
  assert.equal(mission.skipHumanReview, true);
  assert.equal(mission.reviews.length, 2);
  assert.ok(mission.reviews.every((review) => review.decision === "pass" && review.decisionSource === "automatic"));
  assert.equal(mission.reviews[0].markdown, "# Auto Plan\n\nShip it.");
  assert.equal(mission.reviews[1].tests, "auto tests passed");
  assert.equal(mission.reviews[1].acceptanceNote, "acceptance");
  assert.equal(mission.reviews[1].head, mission.approvedHead);
  for (const tree of [mission.paths.design, mission.paths.development, mission.paths.integration, ...mission.acceptanceTrees]) {
    assert.equal(fs.existsSync(tree), false);
  }
  assert.match(git(fix.repository, ["show", "delivery:app/example.js"]), /done auto/);
  const workflow = fix.workflow();
  assert.match(workflow.diff(id, mission.reviews[1].id), /done auto/);
  assert.deepEqual(workflow.snapshot(id, mission.reviews[1].id), ["app/example.js"]);
  assert.equal(workflow.snapshot(id, mission.reviews[1].id, "app/example.js"), "done auto\n");
  const dashboard = workflow.dashboard();
  assert.equal(dashboard.missions.find((item) => item.id === id).review, null);
  assert.equal(dashboard.missions.find((item) => item.id === id).skipHumanReview, true);
  assert.deepEqual(mission.completions.map((entry) => entry.kind).sort(), ["acceptance", "design", "development", "merge"]);
  assert.deepEqual(dashboard.counts, { se: 3, dev: 1 });
  assert.equal(mission.history.filter((entry) => entry.text.includes("免评审 · 自动通过")).length, 2);
  assert.equal(fix.events.filter((event) => event.text.includes("免评审 · 自动通过")).length, 2);
});

test("skipHumanReview still honors SE return and verified commit checks", async (t) => {
  let developmentCount = 0;
  let acceptanceCount = 0;
  const stages = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    stages.push(context.stage);
    if (context.stage === "design") {
      workflow.report(task.runId, { requestId: task.runId, action: "design", summary: "Plan", markdown: "# Plan" });
    } else if (context.stage === "development") {
      developmentCount++;
      fs.writeFileSync(path.join(task.cwd, "example.js"), `attempt ${developmentCount}\n`);
      workflow.report(task.runId, { requestId: task.runId, action: "development", summary: "Dev", tests: "pass" });
    } else if (context.stage === "acceptance") {
      acceptanceCount++;
      if (acceptanceCount === 1) {
        const state = workflow.report(task.runId, {
          requestId: task.runId, action: "acceptance", summary: "Needs fix", decision: "return",
        });
        assert.equal(state.status, "待开发");
        assert.equal(state.execution, "queued");
        assert.equal(workflow.get(context.id).stage, "development");
      } else {
        workflow.report(task.runId, {
          requestId: task.runId, action: "acceptance", summary: "Looks good", decision: "pass",
        });
      }
    } else if (context.stage === "commit") {
      fs.writeFileSync(path.join(task.cwd, "extra.txt"), "unexpected\n");
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Mismatched commit"]);
      assert.throws(() => workflow.report(task.runId, {
        requestId: task.runId, action: "commit", summary: "Commit",
      }), /提交内容或父提交与 SE 验收通过的候选不一致/);
      const mission = workflow.get(context.id);
      assert.equal(mission.stage, "commit");
      assert.equal(mission.reviews.length, 1);
      assert.equal(mission.approvedHead, undefined);
      workflow.report(task.runId, { requestId: task.runId + ":blocked", action: "blocked", summary: "Commit mismatch" });
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const mission = await waitFor(fix, fix.mission.id, (item) => item.execution === "blocked");
  assert.equal(developmentCount, 2);
  assert.equal(acceptanceCount, 2);
  assert.deepEqual(stages, ["design", "development", "acceptance", "development", "acceptance", "commit"]);
  assert.equal(mission.reviews.length, 1);
  assert.equal(mission.reviews[0].decisionSource, "automatic");
  assert.equal(mission.approvedHead, undefined);
  assert.deepEqual(mission.completions.map((entry) => entry.kind).sort(), ["acceptance", "design"]);
  assert.equal(fix.workflow().dashboard().missions.find((item) => item.id === mission.id).review, null);
});

test("review policy defaults to manual, loads legacy rows as off and persists changes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-policy-test-"));
  const repository = path.join(tmp, "repository");
  fs.mkdirSync(repository);
  fs.writeFileSync(path.join(repository, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Policy test"]);
  git(repository, ["config", "user.email", "policy@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  const storage = path.join(tmp, "missions.sqlite");
  const setup = () => createMissionWorkflow({
    storage,
    getRole: (id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined,
    openSession: () => {}, postEvent: () => {}, runRole: async () => ({}),
  });
  let workflow = setup();
  workflow.setSettings({ architect: "se", developer: "dev" });
  const published = workflow.publish({
    title: "Policy", requirement: "Change", criteria: "Done", directory: repository, branch: "main",
  });
  const id = published.id;
  assert.equal(published.skipHumanReview, false);
  workflow.close();
  workflow = null;
  const db = new DatabaseSync(storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
  const legacy = JSON.parse(row.data);
  delete legacy.skipHumanReview;
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(legacy), id);
  db.close();
  workflow = setup();
  assert.equal(workflow.get(id).skipHumanReview, false);
  assert.equal(workflow.dashboard().missions.find((item) => item.id === id).skipHumanReview, false);
  assert.throws(() => workflow.updateReviewPolicy(id, {}), /须为布尔值/);
  assert.throws(() => workflow.updateReviewPolicy(id, { skipHumanReview: "true" }), /须为布尔值/);
  assert.throws(() => workflow.updateReviewPolicy("missing", { skipHumanReview: true }), (error) => error.status === 404);
  const updated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(updated.skipHumanReview, true);
  const historyLength = updated.history.length;
  const repeated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(repeated.skipHumanReview, true);
  assert.equal(repeated.history.length, historyLength);
  assert.equal(repeated.updatedAt, updated.updatedAt);
  workflow.close();
  workflow = null;
  workflow = setup();
  assert.equal(workflow.get(id).skipHumanReview, true);
  assert.equal(workflow.get(id).history.length, historyLength);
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
  assert.equal(workflow.deleteDraft(b.id), true);
  throwsStatus(() => workflow.getDraft(b.id), 404);
  assert.equal(workflow.deleteDraft(b.id), false);
  assert.deepEqual(workflow.listDrafts().map((draft) => draft.id), [updatedA.id]);
  workflow.close();
  workflow = setup();
  throwsStatus(() => workflow.getDraft(b.id), 404);
  assert.deepEqual(workflow.listDrafts().map((draft) => draft.id), [updatedA.id]);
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
  assert.equal(workflow.deleteDraft(draft.id), true);
  assert.equal(workflow.deleteDraft(draft.id), false);
  assert.deepEqual(workflow.listDrafts(), []);
  assert.deepEqual(workflow.dashboard(), dashboardBefore);
  assert.deepEqual(workflow.settings(), settingsBefore);
  assert.deepEqual(workflow.get(fix.mission.id), missionBefore);
  assert.equal(fix.opened.size, 0);
  assert.equal(fix.events.length, 0);
  assert.equal(runs, 0);
});

test("review-policy PATCH auto-approves a pending design review and ignores repeats", async (t) => {
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    if (context.stage === "design") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "design", summary: "Plan", markdown: "# Pending plan",
      });
    }
    return {};
  });
  const workload = fix.workflow();
  const id = fix.mission.id;
  let mission = await waitFor(fix, id, (item) => item.status === "待方案评审");
  const reviewId = mission.reviews[0].id;
  assert.equal(workload.dashboard().missions.find((item) => item.id === id).review.id, reviewId);
  const updated = workload.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(updated.skipHumanReview, true);
  assert.equal(updated.stage, "development");
  assert.equal(updated.execution, "queued");
  assert.equal(updated.reviews.length, 1);
  assert.equal(updated.reviews[0].decision, "pass");
  assert.equal(updated.reviews[0].decisionSource, "automatic");
  assert.equal(updated.approvedDesign, reviewId);
  assert.equal(updated.completions.filter((entry) => entry.kind === "design").length, 1);
  assert.equal(workload.dashboard().missions.find((item) => item.id === id).review, null);
  assert.ok(updated.history.some((entry) => entry.text.includes("已开启免评审")));
  assert.equal(updated.history.filter((entry) => entry.text.includes("免评审 · 自动通过")).length, 1);
  assert.throws(() => workload.decide(id, reviewId, { decision: "pass" }), (error) => error.status === 409);
  assert.throws(() => workload.decide(id, reviewId, { decision: "return", comment: "late" }), (error) => error.status === 409);
  const historyLength = updated.history.length;
  const repeated = workload.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(repeated.history.length, historyLength);
  assert.equal(repeated.updatedAt, updated.updatedAt);
  assert.equal(repeated.reviews.length, 1);
  assert.equal(repeated.reviews[0].decisionSource, "automatic");
  assert.equal(repeated.completions.filter((entry) => entry.kind === "design").length, 1);
});

test("in-flight design report uses the review policy saved before submission", async (t) => {
  let release;
  let settled;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    if (context.stage === "design") {
      await new Promise((resolve) => { release = resolve; });
      const state = workflow.report(task.runId, {
        requestId: "design-latest", action: "design", summary: "Plan", markdown: "# Latest plan",
      });
      assert.equal(state.status, "待开发");
      assert.equal(state.execution, "queued");
      settled = workflow.get(context.id);
    } else {
      workflow.report(task.runId, { requestId: task.runId, action: "blocked", summary: "stop" });
    }
    return {};
  });
  const workflow = fix.workflow();
  const id = fix.mission.id;
  workflow.scan();
  for (let index = 0; index < 200 && !release; index++) await delay(10);
  assert.equal(typeof release, "function");
  assert.equal(workflow.get(id).execution, "running");
  const updated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(updated.execution, "running");
  assert.equal(updated.reviews.length, 0);
  release();
  const mission = await waitFor(fix, id, (item) => item.reviews.length === 1 && item.stage === "development");
  assert.equal(settled.reviews[0].decision, "pass");
  assert.equal(settled.reviews[0].decisionSource, "automatic");
  assert.equal(mission.reviews[0].decision, "pass");
  assert.equal(mission.reviews[0].decisionSource, "automatic");
  assert.equal(mission.approvedDesign, mission.reviews[0].id);
  assert.equal(mission.skipHumanReview, true);
});

test("turning skipHumanReview off later creates a pending review and a manual decision wins", async (t) => {
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    if (context.stage === "design") {
      workflow.report(task.runId, { requestId: task.runId, action: "design", summary: "Plan", markdown: "# Plan" });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done once\n");
      workflow.report(task.runId, { requestId: task.runId, action: "development", summary: "Dev", tests: "ok" });
    } else if (context.stage === "acceptance") {
      workflow.report(task.runId, { requestId: task.runId, action: "acceptance", summary: "Good", decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Commit once"]);
      const changed = workflow.updateReviewPolicy(context.id, { skipHumanReview: false });
      assert.equal(changed.skipHumanReview, false);
      const state = workflow.report(task.runId, { requestId: task.runId, action: "commit", summary: "Commit" });
      assert.equal(state.status, "完成待铲屎官验收");
      assert.equal(state.execution, "review");
      const mission = workflow.get(context.id);
      assert.equal(mission.reviews.length, 2);
      assert.equal(mission.reviews[1].decision, null);
      assert.equal(mission.reviews[1].decisionSource, undefined);
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.reviews.length === 2 && item.execution === "review");
  const workflow = fix.workflow();
  const finalReview = mission.reviews[1];
  assert.equal(finalReview.kind, "final");
  assert.equal(workflow.dashboard().missions.find((item) => item.id === id).review.id, finalReview.id);
  const decided = workflow.decide(id, finalReview.id, { decision: "pass" });
  assert.equal(decided.stage, "merge");
  assert.equal(decided.execution, "queued");
  assert.equal(decided.reviews[1].decision, "pass");
  assert.equal(decided.reviews[1].decisionSource, undefined);
  assert.equal(decided.approvedHead, finalReview.head);
  const historyLength = decided.history.length;
  const updated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(updated.skipHumanReview, true);
  assert.equal(updated.stage, "merge");
  assert.equal(updated.reviews.length, 2);
  assert.equal(updated.reviews[1].decision, "pass");
  assert.equal(updated.reviews[1].decisionSource, undefined);
  assert.equal(updated.approvedHead, finalReview.head);
  assert.equal(updated.history.length, historyLength + 1);
  assert.equal(updated.history.filter((entry) => entry.text.includes("免评审 · 自动通过")).length, 1);
  assert.equal(updated.history.filter((entry) => entry.text.includes("已关闭免评审")).length, 1);
  assert.equal(updated.history.filter((entry) => entry.text.includes("已开启免评审")).length, 1);
  assert.equal(updated.completions.filter((entry) => entry.kind === "design").length, 1);
});

test("review-policy PATCH auto-approves a pending final review and preserves artifacts", async (t) => {
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    if (context.stage === "design") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "design", summary: "Plan", markdown: "# Final Plan",
      });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done final\n");
      workflow.report(task.runId, {
        requestId: task.runId, action: "development", summary: "Dev", tests: "final tests",
      });
    } else if (context.stage === "acceptance") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "acceptance", summary: "Final acceptance note", decision: "pass",
      });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Commit final"]);
      workflow.report(task.runId, {
        requestId: task.runId, action: "commit", summary: "Commit final",
      });
    }
    return {};
  });
  const id = fix.mission.id;
  const pending = await waitFor(fix, id, (item) => item.status === "待方案评审");
  fix.workflow().decide(id, pending.reviews[0].id, { decision: "pass" });
  const mission = await waitFor(fix, id, (item) => item.reviews.length === 2 && item.execution === "review");
  const workflow = fix.workflow();
  const finalReview = mission.reviews[1];
  assert.equal(finalReview.kind, "final");
  assert.equal(finalReview.decision, null);
  assert.equal(workflow.dashboard().missions.find((item) => item.id === id).review.id, finalReview.id);
  const updated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(updated.status, "待合并");
  assert.equal(updated.execution, "queued");
  assert.equal(updated.stage, "merge");
  assert.equal(updated.approvedHead, finalReview.head);
  assert.equal(updated.reviews.length, 2);
  assert.equal(updated.reviews[1].decision, "pass");
  assert.equal(updated.reviews[1].decisionSource, "automatic");
  assert.equal(updated.reviews[1].tests, "final tests");
  assert.equal(updated.reviews[1].acceptanceNote, "Final acceptance note");
  assert.equal(updated.reviews[1].summary, "Commit final");
  assert.equal(workflow.dashboard().missions.find((item) => item.id === id).review, null);
  assert.throws(() => workflow.decide(id, finalReview.id, { decision: "pass" }), (error) => error.status === 409);
  assert.throws(() => workflow.decide(id, finalReview.id, { decision: "return", comment: "late" }), (error) => error.status === 409);
  assert.match(workflow.diff(id, finalReview.id), /done final/);
  assert.deepEqual(workflow.snapshot(id, finalReview.id), ["app/example.js"]);
  assert.equal(workflow.snapshot(id, finalReview.id, "app/example.js"), "done final\n");
  const historyLength = updated.history.length;
  const repeated = workflow.updateReviewPolicy(id, { skipHumanReview: true });
  assert.equal(repeated.history.length, historyLength);
  assert.equal(repeated.reviews.length, 2);
  assert.equal(repeated.completions.filter((entry) => entry.kind === "design").length, 1);
  assert.equal(repeated.completions.filter((entry) => entry.kind === "acceptance").length, 1);
  assert.equal(repeated.completions.filter((entry) => entry.kind === "development").length, 1);
});

function advanceBranch(fix, branch, mutate, message) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-target-"));
  const tree = path.join(temp, "tree");
  git(fix.repository, ["worktree", "add", tree, branch]);
  try {
    mutate(tree);
    git(tree, ["add", "-A"]);
    git(tree, ["commit", "-m", message]);
    return commit(fix.repository, branch);
  } finally {
    try { git(fix.repository, ["worktree", "remove", "--force", tree]); } catch { /* ignore */ }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function resetMergeState(tree, base) {
  git(tree, ["reset", "--hard", base]);
  git(tree, ["clean", "-fd"]);
  for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE"]) {
    const file = git(tree, ["rev-parse", "--path-format=absolute", "--git-path", name]).trim();
    fs.rmSync(file, { force: true });
  }
}

test("final approval merge conflict falls back to development and completes the resolved merge", async (t) => {
  let oldFinalReview;
  let oldApproved;
  let conflictTarget;
  let acceptanceRuns = 0;
  let devConflictRuns = 0;
  let commitRuns = 0;
  let releaseConflictRole;
  const stages = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    stages.push(context.stage);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.decision || fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Conflict plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        fs.writeFileSync(path.join(task.cwd, ".gitignore"), "target-extra.txt\n");
        report("development", { tests: "first development tests" });
      } else {
        devConflictRuns++;
        assert.equal(context.conflict.base, oldApproved);
        assert.equal(context.conflict.target, conflictTarget);
        assert.equal(context.conflict.branch, "delivery");
        assert.deepEqual(context.conflict.paths, ["app/example.js"]);
        if (devConflictRuns === 1) {
          await new Promise((resolve) => { releaseConflictRole = resolve; });
          let failed = false;
          try { git(task.tree, ["merge", "--no-ff", "--no-commit", context.conflict.target]); } catch { failed = true; }
          assert.equal(failed, true);
          assert.equal(git(task.tree, ["rev-parse", "--verify", "MERGE_HEAD"]).trim(), context.conflict.target);
          assert.throws(() => workflow.report(task.runId, {
            requestId: "unresolved-index", action: "development", summary: "Dev", tests: "unresolved",
          }), /未解决/);
          let mission = workflow.get(context.id);
          assert.equal(mission.stage, "development");
          assert.ok(mission.conflict);
          fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\n");
          git(task.tree, ["add", "-A"]);
          assert.equal(git(task.tree, ["ls-files", "--", "app/target-extra.txt"]).trim(), "app/target-extra.txt");
          const mergeHeadFile = git(task.tree, [
            "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD",
          ]).trim();
          const originalMergeHead = fs.readFileSync(mergeHeadFile, "utf8");
          fs.writeFileSync(mergeHeadFile, originalMergeHead.trimEnd() + "\n" + oldApproved + "\n");
          assert.throws(() => workflow.report(task.runId, {
            requestId: "multiple-merge-heads", action: "development", summary: "Dev", tests: "multi",
          }), /MERGE_HEAD/);
          const blockedMission = workflow.get(context.id);
          assert.equal(blockedMission.stage, "development");
          assert.ok(blockedMission.conflict);
          assert.equal(blockedMission.candidate, undefined);
          fs.writeFileSync(mergeHeadFile, originalMergeHead);
          const state = report("development", { tests: "resolved tests" });
          assert.equal(state.status, "待 SE 验收");
        } else {
          assert.equal(commit(task.tree, "HEAD"), oldApproved);
          assert.equal(git(task.tree, ["rev-parse", "--verify", "MERGE_HEAD"]).trim(), conflictTarget);
          assert.equal(fs.readFileSync(path.join(task.tree, "app", "example.js"), "utf8"), "feature v1 + target\n");
          fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target + se fix\n");
          git(task.tree, ["add", "-A"]);
          report("development", { tests: "se fix tests" });
        }
      }
    } else if (context.stage === "acceptance") {
      acceptanceRuns++;
      const mission = workflow.get(context.id);
      const candidate = mission.candidate;
      if (acceptanceRuns === 1) {
        assert.deepEqual(candidate.parents, undefined);
        assert.equal(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), "feature v1\n");
        report("acceptance", { decision: "pass", summary: "Initial acceptance" });
      } else {
        assert.deepEqual(candidate.parents, [oldApproved, conflictTarget]);
        const identity = git(task.tree, ["show", "-s", "--format=%T%n%P", "HEAD"]).trim();
        assert.equal(identity, candidate.tree + "\n" + [oldApproved, conflictTarget].join(" "));
        assert.ok(path.basename(task.tree).includes(candidate.tree));
        assert.ok(path.basename(task.tree).includes(oldApproved));
        assert.ok(path.basename(task.tree).includes(conflictTarget));
        if (acceptanceRuns === 2) {
          assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /feature v1 \+ target/);
          report("acceptance", { decision: "return", summary: "Need one more fix" });
        } else {
          assert.match(fs.readFileSync(path.join(task.cwd, "example.js"), "utf8"), /se fix/);
          assert.equal(fs.readFileSync(path.join(task.cwd, "target-extra.txt"), "utf8"), "target extra\n");
          assert.equal(git(task.tree, ["show", "HEAD:app/target-extra.txt"]), "target extra\n");
          report("acceptance", { decision: "pass", summary: "Looks good" });
        }
      }
    } else if (context.stage === "commit") {
      commitRuns++;
      if (commitRuns === 1) {
        assert.equal(context.conflict, undefined);
        git(task.tree, ["add", "-A"]);
        git(task.tree, ["commit", "-m", "Feature v1"]);
        const state = report("commit", { summary: "Feature commit" });
        assert.equal(state.status, "完成待铲屎官验收");
      } else {
        assert.ok(context.conflict);
        assert.equal(fs.readFileSync(path.join(task.tree, "app", "example.js"), "utf8"), "feature v1 + target + se fix\n");
        git(task.tree, ["commit", "-m", "Resolve target conflict"]);
        const head = commit(task.tree, "HEAD");
        const parents = git(task.tree, ["show", "-s", "--format=%P", "HEAD"]).trim();
        assert.equal(parents, oldApproved + " " + conflictTarget);
        const state = report("commit", { summary: "Merge commit" });
        assert.equal(state.status, "完成待铲屎官验收");
        const mission = workflow.get(context.id);
        assert.equal(mission.conflict, undefined);
        assert.equal(mission.reviews.at(-1).head, head);
        assert.equal(mission.reviews.at(-1).base, conflictTarget);
        assert.equal(mission.reviews.at(-1).roundBase, oldApproved);
      }
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      const state = report("merge");
      assert.equal(state.status, "已完成");
    }
    return {};
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  await waitFor(fix, id, (item) => item.status === "待方案评审");
  workflow.decide(id, workflow.get(id).reviews.at(-1).id, { decision: "pass" });
  let mission = await waitFor(fix, id, (item) => item.reviews.length === 2 && item.execution === "review");
  oldFinalReview = mission.reviews.at(-1);
  oldApproved = oldFinalReview.head;
  conflictTarget = advanceBranch(fix, "delivery", (tree) => {
    fs.writeFileSync(path.join(tree, "app", "example.js"), "target v1\n");
    fs.writeFileSync(path.join(tree, "app", "target-extra.txt"), "target extra\n");
  }, "Target conflicting change");
  assert.notEqual(conflictTarget, oldApproved);
  const decided = workflow.decide(id, oldFinalReview.id, { decision: "pass" });
  assert.equal(decided.stage, "merge");
  assert.equal(decided.approvedHead, oldApproved);
  mission = await waitFor(fix, id, (item) => item.conflict?.target === conflictTarget && item.stage === "development");
  assert.equal(mission.status, "待开发");
  assert.equal(mission.execution, "queued");
  assert.equal(commit(fix.repository, "delivery"), conflictTarget);
  assert.equal(mission.approvedHead, undefined);
  assert.equal(mission.deliveredHead, undefined);
  assert.equal(mission.candidate, undefined);
  assert.equal(mission.acceptanceNote, undefined);
  assert.equal(mission.roundBase, oldApproved);
  assert.equal(mission.devBase, conflictTarget);
  assert.equal(mission.conflict.base, oldApproved);
  assert.deepEqual(mission.conflict.paths, ["app/example.js"]);
  assert.equal(mission.integration, undefined);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
  const fallbackEvent = mission.history.find((entry) => entry.text.includes("合并冲突，已回退到开发阶段"));
  assert.match(fallbackEvent.text, /目标分支：delivery/);
  assert.match(fallbackEvent.text, new RegExp("基线：" + oldApproved));
  assert.match(fallbackEvent.text, /恢复原因：合并派发预检确认目标分支与获批提交冲突/);
  assert.ok(fallbackEvent.text.includes("app/example.js"));
  assert.match(workflow.diff(id, oldFinalReview.id), /feature v1/);
  assert.deepEqual(workflow.snapshot(id, oldFinalReview.id), ["app/.gitignore", "app/example.js"]);
  assert.equal(workflow.snapshot(id, oldFinalReview.id, "app/example.js"), "feature v1\n");
  mission = await waitFor(fix, id, (item) => item.status === "开发中");
  assert.equal(typeof releaseConflictRole, "function");
  const release = releaseConflictRole;
  releaseConflictRole = null;
  release();
  mission = await waitFor(fix, id, (item) => item.reviews.length === 3 && item.execution === "review");
  const newFinal = mission.reviews.at(-1);
  assert.equal(newFinal.kind, "final");
  assert.equal(newFinal.base, conflictTarget);
  assert.equal(newFinal.roundBase, oldApproved);
  assert.equal(mission.conflict, undefined);
  assert.equal(commit(fix.repository, "delivery"), conflictTarget);
  const newPass = workflow.decide(id, newFinal.id, { decision: "pass" });
  assert.equal(newPass.stage, "merge");
  assert.equal(newPass.approvedHead, newFinal.head);
  assert.equal(commit(fix.repository, "delivery"), conflictTarget);
  mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(mission.status, "已完成");
  assert.equal(devConflictRuns, 2);
  assert.equal(acceptanceRuns, 3);
  assert.equal(git(fix.repository, ["show", "delivery:app/example.js"]), "feature v1 + target + se fix\n");
  assert.equal(git(fix.repository, ["show", "delivery:app/target-extra.txt"]), "target extra\n");
  git(fix.repository, ["merge-base", "--is-ancestor", newFinal.head, "delivery"]);
  assert.equal(fs.existsSync(mission.paths.development), false);
  assert.equal(fs.existsSync(mission.paths.integration), false);
  assert.equal(fs.existsSync(mission.paths.design), false);
  assert.ok(mission.acceptanceTrees.every((tree) => !fs.existsSync(tree)));
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并失败恢复时确认目标分支冲突")).length, 0);
  assert.equal(mission.reviews.filter((review) => review.kind === "final").length, 2);
  assert.deepEqual(stages.slice(0, 4), ["design", "development", "acceptance", "commit"]);
});

test("merge conflict found while submitting merge result reuses integration worktree with new approval", async (t) => {
  let baseCommit;
  let firstApproved;
  let secondApproved;
  let targetHead;
  let integrationPath;
  let firstMergeHead;
  let commitRuns = 0;
  let acceptanceRuns = 0;
  let mergeRuns = 0;
  const stages = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    stages.push(context.stage);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        report("development", { tests: "dev1" });
      } else {
        assert.equal(context.conflict.base, firstApproved);
        assert.equal(context.conflict.target, targetHead);
        let failed = false;
        try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
        assert.equal(failed, true);
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1 + target\n");
        git(task.tree, ["add", "-A"]);
        report("development", { tests: "resolved" });
      }
    } else if (context.stage === "acceptance") {
      acceptanceRuns++;
      if (acceptanceRuns === 2) {
        const mission = workflow.get(context.id);
        assert.deepEqual(mission.candidate.parents, [firstApproved, targetHead]);
      }
      report("acceptance", { decision: "pass", summary: "pass " + acceptanceRuns });
    } else if (context.stage === "commit") {
      commitRuns++;
      git(task.tree, ["add", "-A"]);
      if (commitRuns === 1) git(task.tree, ["commit", "-m", "Feature v1"]);
      else git(task.tree, ["commit", "-m", "Merge target"]);
      report("commit", { summary: "commit " + commitRuns });
      const mission = workflow.get(context.id);
      const review = mission.reviews.at(-1);
      if (commitRuns === 1) firstApproved = review.head;
      else secondApproved = review.head;
      assert.equal(review.decisionSource, "automatic");
    } else if (context.stage === "merge") {
      mergeRuns++;
      if (mergeRuns === 1) {
        assert.equal(context.approvedHead, firstApproved);
        assert.equal(context.mergeBase, baseCommit);
        integrationPath = task.tree;
        git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
        firstMergeHead = commit(task.tree, "HEAD");
        assert.equal(git(task.tree, ["show", "-s", "--format=%P", "HEAD"]).trim(), baseCommit + " " + firstApproved);
        targetHead = advanceBranch(fix, "delivery", (tree) => {
          fs.writeFileSync(path.join(tree, "app", "example.js"), "target v1\n");
          fs.writeFileSync(path.join(tree, "app", "target-extra.txt"), "target extra\n");
        }, "Target conflicting change");
        const state = report("merge", { summary: "merge 1" });
        assert.equal(state.status, "待开发");
        assert.equal(state.execution, "queued");
        const mission = workflow.get(context.id);
        assert.equal(commit(fix.repository, "delivery"), targetHead);
        assert.equal(mission.conflict.base, firstApproved);
        assert.equal(mission.conflict.target, targetHead);
        assert.deepEqual(mission.integration, { base: baseCommit, head: firstApproved });
        assert.equal(commit(task.tree, "HEAD"), firstMergeHead);
        assert.equal(fs.existsSync(integrationPath), true);
        assert.equal(mission.approvedHead, undefined);
        assert.equal(mission.history.filter((entry) => entry.text.includes("合并角色提交结果时确认目标分支冲突")).length, 1);
      } else {
        assert.equal(context.approvedHead, secondApproved);
        assert.notEqual(secondApproved, firstApproved);
        assert.equal(context.mergeBase, targetHead);
        assert.equal(task.tree, integrationPath);
        assert.equal(commit(task.tree, "HEAD"), targetHead);
        git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
        const state = report("merge", { summary: "merge 2" });
        assert.equal(state.status, "已完成");
      }
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  baseCommit = fix.mission.repo.base;
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(mission.status, "已完成");
  assert.equal(mission.skipHumanReview, true);
  assert.equal(acceptanceRuns, 2);
  assert.equal(commitRuns, 2);
  assert.equal(mergeRuns, 2);
  assert.deepEqual(stages, ["design", "development", "acceptance", "commit", "merge", "development", "acceptance", "commit", "merge"]);
  const finals = mission.reviews.filter((review) => review.kind === "final");
  assert.equal(finals.length, 2);
  assert.ok(finals.every((review) => review.decisionSource === "automatic"));
  assert.equal(finals[0].head, firstApproved);
  assert.equal(finals[1].head, secondApproved);
  assert.equal(finals[1].base, targetHead);
  assert.equal(finals[1].roundBase, firstApproved);
  assert.equal(mission.approvedHead, secondApproved);
  assert.equal(mission.conflict, undefined);
  assert.equal(fs.existsSync(integrationPath), false);
  assert.equal(git(fix.repository, ["show", "delivery:app/example.js"]), "feature v1 + target\n");
  assert.equal(git(fix.repository, ["show", "delivery:app/target-extra.txt"]), "target extra\n");
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
});

test("conflict context survives restart and re-dispatch continues the same merge progress", async (t) => {
  let firstCommit;
  let targetHead;
  let devTreePath;
  let commitRuns = 0;
  let devConflictRuns = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Restart plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        report("development", { tests: "dev1" });
      } else {
        devConflictRuns++;
        assert.equal(context.conflict.base, firstCommit);
        assert.equal(context.conflict.target, targetHead);
        if (devTreePath) assert.equal(task.tree, devTreePath);
        devTreePath = task.tree;
        if (devConflictRuns === 1) {
          let failed = false;
          try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
          assert.equal(failed, true);
          fs.writeFileSync(path.join(task.tree, "app", "example.js"), "partial fix\n");
          throw new Error("fixture conflict dev crashed");
        }
        assert.equal(commit(task.tree, "HEAD"), firstCommit);
        assert.equal(git(task.tree, ["rev-parse", "--verify", "MERGE_HEAD"]).trim(), targetHead);
        assert.equal(fs.readFileSync(path.join(task.tree, "app", "example.js"), "utf8"), "partial fix\n");
        fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\n");
        git(task.tree, ["add", "-A"]);
        report("development", { tests: "continued tests" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      commitRuns++;
      git(task.tree, ["add", "-A"]);
      if (commitRuns === 1) {
        git(task.tree, ["commit", "-m", "Feature v1"]);
        firstCommit = commit(task.tree, "HEAD");
        targetHead = advanceBranch(fix, "delivery", (tree) => {
          fs.writeFileSync(path.join(tree, "app", "example.js"), "target v1\n");
          fs.writeFileSync(path.join(tree, "app", "target-extra.txt"), "target extra\n");
        }, "Target conflicting change");
        report("commit", { summary: "commit 1" });
      } else {
        git(task.tree, ["commit", "-m", "Merge target"]);
        report("commit", { summary: "commit 2" });
      }
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  let mission = await waitFor(fix, id, (item) => Boolean(item.conflict) && item.execution === "recover" && !item.active);
  assert.equal(mission.stage, "development");
  assert.equal(mission.conflict.base, firstCommit);
  assert.equal(mission.conflict.target, targetHead);
  assert.equal(mission.roundBase, firstCommit);
  assert.equal(mission.devBase, targetHead);
  assert.match(mission.error, /fixture conflict dev crashed/);
  assert.equal(fs.readFileSync(path.join(devTreePath, "app", "example.js"), "utf8"), "partial fix\n");
  assert.equal(git(devTreePath, ["rev-parse", "--verify", "MERGE_HEAD"]).trim(), targetHead);
  assert.ok(git(devTreePath, ["ls-files", "-u"]).trim().length > 0);
  const restartBase = firstCommit;
  const restartTarget = targetHead;
  const restartTree = devTreePath;
  const restored = fix.reload();
  mission = restored.get(id);
  assert.equal(mission.execution, "recover");
  assert.equal("active" in mission, false);
  assert.equal(mission.stage, "development");
  assert.equal(mission.conflict.base, restartBase);
  assert.equal(mission.conflict.target, restartTarget);
  assert.equal(mission.roundBase, restartBase);
  assert.equal(mission.devBase, restartTarget);
  assert.equal(fs.readFileSync(path.join(restartTree, "app", "example.js"), "utf8"), "partial fix\n");
  assert.equal(git(restartTree, ["rev-parse", "--verify", "MERGE_HEAD"]).trim(), restartTarget);
  restored.retry(id);
  mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(devConflictRuns, 2);
  assert.equal(commitRuns, 2);
  assert.equal(mission.status, "已完成");
  assert.equal(git(fix.repository, ["show", "delivery:app/example.js"]), "feature v1 + target\n");
  assert.equal(git(fix.repository, ["show", "delivery:app/target-extra.txt"]), "target extra\n");
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
  assert.ok(mission.history.some((entry) => entry.text.includes("开发中等待恢复")));
});

test("conflict commit verification rejects wrong parent order and mismatched tree", async (t) => {
  let firstApproved;
  let targetHead;
  let commitRuns = 0;
  let devConflictRuns = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Verify plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        report("development", { tests: "dev1" });
      } else {
        devConflictRuns++;
        let failed = false;
        try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
        assert.equal(failed, true);
        fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\n");
        git(task.tree, ["add", "-A"]);
        report("development", { tests: "resolved" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      commitRuns++;
      if (commitRuns === 1) {
        git(task.tree, ["add", "-A"]);
        git(task.tree, ["commit", "-m", "Feature v1"]);
        firstApproved = commit(task.tree, "HEAD");
        targetHead = advanceBranch(fix, "delivery", (tree) => {
          fs.writeFileSync(path.join(tree, "app", "example.js"), "target v1\n");
          fs.writeFileSync(path.join(tree, "app", "target-extra.txt"), "target extra\n");
        }, "Target conflicting change");
        report("commit", { summary: "commit 1" });
      } else {
        const mission = workflow.get(context.id);
        const candidate = mission.candidate;
        assert.deepEqual(candidate.parents, [firstApproved, targetHead]);
        const wrongParent = git(task.tree, [
          "commit-tree", candidate.tree, "-p", targetHead, "-p", firstApproved, "-m", "Wrong parent order",
        ]).trim();
        git(task.tree, ["reset", "--hard", wrongParent]);
        assert.throws(() => workflow.report(task.runId, {
          requestId: "wrong-parent", action: "commit", summary: "Wrong parent",
        }), /提交内容或父提交与 SE 验收通过的候选不一致/);
        let current = workflow.get(context.id);
        assert.equal(current.stage, "commit");
        assert.equal(current.reviews.length, 2);
        resetMergeState(task.tree, firstApproved);
        let failed = false;
        try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
        assert.equal(failed, true);
        fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\n");
        git(task.tree, ["add", "-A"]);
        fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\nwrong tree\n");
        git(task.tree, ["add", "-A"]);
        const wrongTree = git(task.tree, ["write-tree"]).trim();
        const wrongTreeCommit = git(task.tree, [
          "commit-tree", wrongTree, "-p", firstApproved, "-p", targetHead, "-m", "Wrong tree",
        ]).trim();
        git(task.tree, ["reset", "--hard", wrongTreeCommit]);
        assert.throws(() => workflow.report(task.runId, {
          requestId: "wrong-tree", action: "commit", summary: "Wrong tree",
        }), /提交内容或父提交与 SE 验收通过的候选不一致/);
        current = workflow.get(context.id);
        assert.equal(current.stage, "commit");
        assert.equal(current.reviews.length, 2);
        resetMergeState(task.tree, firstApproved);
        failed = false;
        try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
        assert.equal(failed, true);
        fs.writeFileSync(path.join(task.tree, "app", "example.js"), "feature v1 + target\n");
        git(task.tree, ["add", "-A"]);
        assert.equal(git(task.tree, ["write-tree"]).trim(), candidate.tree);
        git(task.tree, ["commit", "-m", "Merge target"]);
        const state = report("commit", { summary: "commit 2" });
        assert.equal(state.status, "待合并");
        assert.equal(state.execution, "queued");
      }
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(devConflictRuns, 1);
  assert.equal(commitRuns, 2);
  assert.equal(mission.status, "已完成");
  assert.equal(mission.conflict, undefined);
  const finals = mission.reviews.filter((review) => review.kind === "final");
  assert.equal(finals.length, 2);
  assert.equal(finals[1].base, targetHead);
  assert.equal(finals[1].roundBase, firstApproved);
  assert.equal(git(mission.repo.root, ["show", "-s", "--format=%P", finals[1].head]).trim(), firstApproved + " " + targetHead);
  assert.equal(git(fix.repository, ["show", "delivery:app/example.js"]), "feature v1 + target\n");
  assert.equal(git(fix.repository, ["show", "delivery:app/target-extra.txt"]), "target extra\n");
});

test("clean target advance does not fall back to development", async (t) => {
  let firstApproved;
  let targetHead;
  let commitRuns = 0;
  let mergeRuns = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Clean plan" });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "feature clean\n");
      report("development", { tests: "dev" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      commitRuns++;
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature clean"]);
      firstApproved = commit(task.tree, "HEAD");
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.writeFileSync(path.join(tree, "app", "other.txt"), "target clean\n");
      }, "Clean target advance");
      report("commit", { summary: "commit" });
    } else if (context.stage === "merge") {
      mergeRuns++;
      assert.equal(context.approvedHead, firstApproved);
      assert.equal(context.mergeBase, targetHead);
      const mission = workflow.get(context.id);
      assert.deepEqual(mission.integration, { base: targetHead, head: firstApproved });
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  assert.equal(commitRuns, 1);
  assert.equal(mergeRuns, 1);
  assert.equal(mission.status, "已完成");
  assert.equal(mission.conflict, undefined);
  assert.equal(mission.approvedHead, firstApproved);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 0);
  assert.equal(git(fix.repository, ["show", "delivery:app/example.js"]), "feature clean\n");
  assert.equal(git(fix.repository, ["show", "delivery:app/other.txt"]), "target clean\n");
  assert.equal(fs.existsSync(mission.paths.integration), false);
});

test("target branch checked out remains an ordinary merge failure without conflict fallback", async (t) => {
  let firstApproved;
  let targetHead;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + (fields.summary || action),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Checked out plan" });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
      report("development", { tests: "dev" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature v1"]);
      firstApproved = commit(task.tree, "HEAD");
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.writeFileSync(path.join(tree, "app", "example.js"), "target v1\n");
      }, "Target conflicting change");
      git(fix.repository, ["switch", "delivery"]);
      report("commit", { summary: "commit" });
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const workflow = fix.workflow();
  workflow.setSettings({ architect: "se", developer: "dev", retries: 0 });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  assert.equal(mission.stage, "merge");
  assert.equal(mission.execution, "blocked");
  assert.match(mission.error, /目标分支已在其他工作树检出/);
  assert.equal(mission.conflict, undefined);
  assert.equal(mission.approvedHead, firstApproved);
  assert.equal(commit(fix.repository, "delivery"), targetHead);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 0);
});

test("merge role blocked report falls back when server confirms target conflict", async (t) => {
  let firstApproved;
  let targetHead;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + task.runId + action + (fields.summary || ""),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Blocked plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        report("development", { tests: "dev" });
      } else {
        report("blocked", { summary: "Stop after fallback" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature v1"]);
      firstApproved = commit(task.tree, "HEAD");
      report("commit", { summary: "commit" });
    } else if (context.stage === "merge") {
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.writeFileSync(path.join(tree, "app", "example.js"), "target blocked conflict\n");
      }, "Target conflicting change");
      const state = report("blocked", { summary: "Merge blocked" });
      assert.equal(state.status, "待开发");
      assert.equal(state.execution, "queued");
      const mission = workflow.get(context.id);
      assert.equal(mission.conflict.base, firstApproved);
      assert.equal(mission.conflict.target, targetHead);
      assert.equal(mission.approvedHead, undefined);
      assert.equal(commit(fix.repository, "delivery"), targetHead);
      assert.ok(!mission.history.some((entry) => entry.text.startsWith("执行阻塞")));
      assert.ok(mission.history.some((entry) => entry.text.includes("合并角色报告阻塞时确认目标分支冲突")));
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) =>
    item.execution === "blocked" && item.stage === "development" && item.conflict?.target === targetHead);
  assert.equal(mission.error, "Stop after fallback");
  assert.equal(mission.conflict.base, firstApproved);
  assert.equal(commit(fix.repository, "delivery"), targetHead);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
});

test("merge role blocked report without conflict preserves blocked semantics", async (t) => {
  let firstApproved;
  let targetBase;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + task.runId + action + (fields.summary || ""),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Manual blocked plan" });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
      report("development", { tests: "dev" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature v1"]);
      firstApproved = commit(task.tree, "HEAD");
      report("commit", { summary: "commit" });
    } else if (context.stage === "merge") {
      const state = report("blocked", { summary: "Manual merge issue" });
      assert.equal(state.execution, "blocked");
      const mission = workflow.get(context.id);
      assert.equal(mission.approvedHead, firstApproved);
      assert.equal(mission.conflict, undefined);
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  targetBase = fix.mission.repo.base;
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked" && item.stage === "merge");
  assert.equal(mission.error, "Manual merge issue");
  assert.equal(mission.conflict, undefined);
  assert.equal(mission.approvedHead, firstApproved);
  assert.equal(commit(fix.repository, "delivery"), targetBase);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 0);
  assert.ok(mission.history.some((entry) => entry.text.includes("执行阻塞")));
});

test("merge failure recovery returns to development when target conflicts", async (t) => {
  let firstApproved;
  let targetHead;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action + ":" + task.runId + action + (fields.summary || ""),
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Recovery plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        fs.writeFileSync(path.join(task.cwd, "example.js"), "feature v1\n");
        report("development", { tests: "dev" });
      } else {
        report("blocked", { summary: "Stop after recovery fallback" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature v1"]);
      firstApproved = commit(task.tree, "HEAD");
      report("commit", { summary: "commit" });
    } else if (context.stage === "merge") {
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.writeFileSync(path.join(tree, "app", "example.js"), "target recovery conflict\n");
      }, "Target conflicting change");
      throw new Error("fixture merge crashed");
    }
    return {};
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) =>
    item.execution === "blocked" && item.stage === "development" && item.conflict?.target === targetHead);
  assert.equal(mission.error, "Stop after recovery fallback");
  assert.equal(mission.conflict.base, firstApproved);
  assert.equal(mission.conflict.target, targetHead);
  assert.equal(commit(fix.repository, "delivery"), targetHead);
  const fallback = mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段"));
  assert.equal(fallback.length, 1);
  assert.match(fallback[0].text, /恢复原因：合并失败恢复时确认目标分支冲突/);
  assert.ok(!mission.history.some((entry) => entry.text.includes("合并中等待恢复")));
});

test("directory rename split conflict returns to development and keeps target ref", async (t) => {
  let firstApproved;
  let targetHead;
  let commitRuns = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action,
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Directory split plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        const directory = path.join(task.cwd, "x");
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, "c"), "feature c\n");
        report("development", { tests: "dev" });
      } else {
        assert.equal(context.conflict.base, firstApproved);
        assert.equal(context.conflict.target, targetHead);
        assert.ok(context.conflict.paths.includes("app/x"));
        assert.equal(commit(fix.repository, "delivery"), targetHead);
        let failed = false;
        try { git(task.tree, ["merge", "--no-ff", "--no-commit", targetHead]); } catch { failed = true; }
        assert.equal(failed, true);
        assert.equal(fs.existsSync(path.join(task.tree, "app", "x", "c")), true);
        assert.equal(git(task.tree, ["ls-files", "-u"]).trim(), "");
        report("blocked", { summary: "Stop after directory split fallback" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      commitRuns++;
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Add x/c"]);
      firstApproved = commit(task.tree, "HEAD");
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.mkdirSync(path.join(tree, "app", "y"), { recursive: true });
        fs.mkdirSync(path.join(tree, "app", "z"), { recursive: true });
        git(tree, ["mv", "app/x/a", "app/y/a"]);
        git(tree, ["mv", "app/x/b", "app/z/b"]);
        fs.rmSync(path.join(tree, "app", "x"), { recursive: true, force: true });
      }, "Split x directory");
      report("commit", { summary: "commit" });
    }
    return {};
  }, {
    publish: { skipHumanReview: true },
    init(_repository, subdir) {
      fs.mkdirSync(path.join(subdir, "x"), { recursive: true });
      fs.writeFileSync(path.join(subdir, "x", "a"), "a\n");
      fs.writeFileSync(path.join(subdir, "x", "b"), "b\n");
    },
  });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) =>
    item.execution === "blocked" && item.stage === "development" && item.conflict?.target === targetHead);
  assert.equal(commitRuns, 1);
  assert.equal(mission.error, "Stop after directory split fallback");
  assert.equal(mission.conflict.base, firstApproved);
  assert.equal(mission.conflict.target, targetHead);
  assert.ok(mission.conflict.paths.includes("app/x"));
  assert.equal(commit(fix.repository, "delivery"), targetHead);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
  assert.ok(mission.history.some((entry) => entry.text.includes("恢复原因：合并派发预检确认目标分支与获批提交冲突")));
  assert.equal(mission.approvedHead, undefined);
});

test("mixed rename and directory split conflict reports only real conflict paths", async (t) => {
  let firstApproved;
  let targetHead;
  let commitRuns = 0;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action,
      action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Mixed conflict plan" });
    } else if (context.stage === "development") {
      if (!context.conflict) {
        git(task.tree, ["mv", "app/a-old", "app/a-feature"]);
        fs.writeFileSync(path.join(task.cwd, "x", "c"), "feature c\n");
        fs.writeFileSync(path.join(task.cwd, "clean.txt"), "line1\nline2\nfeature3\n");
        report("development", { tests: "dev" });
      } else {
        assert.equal(context.conflict.base, firstApproved);
        assert.equal(context.conflict.target, targetHead);
        assert.ok(context.conflict.paths.includes("app/x"));
        assert.ok(!context.conflict.paths.includes("app/clean.txt"));
        assert.deepEqual(
          [...context.conflict.paths].sort(),
          ["app/a-feature", "app/a-old", "app/a-target", "app/x"],
        );
        for (const conflictPath of context.conflict.paths) {
          assert.ok(!conflictPath.includes("CONFLICT"));
          assert.ok(!conflictPath.includes("\n"));
          assert.ok(!conflictPath.includes(" renamed "));
        }
        assert.equal(commit(fix.repository, "delivery"), targetHead);
        report("blocked", { summary: "Stop after mixed conflict fallback" });
      }
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass", summary: "Accepted" });
    } else if (context.stage === "commit") {
      commitRuns++;
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "Feature rename and add x/c"]);
      firstApproved = commit(task.tree, "HEAD");
      targetHead = advanceBranch(fix, "delivery", (tree) => {
        fs.mkdirSync(path.join(tree, "app", "y"), { recursive: true });
        fs.mkdirSync(path.join(tree, "app", "z"), { recursive: true });
        git(tree, ["mv", "app/a-old", "app/a-target"]);
        git(tree, ["mv", "app/x/a", "app/y/a"]);
        git(tree, ["mv", "app/x/b", "app/z/b"]);
        fs.rmSync(path.join(tree, "app", "x"), { recursive: true, force: true });
        fs.writeFileSync(path.join(tree, "app", "clean.txt"), "target1\nline2\nline3\n");
      }, "Rename a-old and split x directory");
      report("commit", { summary: "commit" });
    }
    return {};
  }, {
    publish: { skipHumanReview: true },
    init(_repository, subdir) {
      fs.writeFileSync(path.join(subdir, "a-old"), "old\n");
      fs.mkdirSync(path.join(subdir, "x"), { recursive: true });
      fs.writeFileSync(path.join(subdir, "x", "a"), "a\n");
      fs.writeFileSync(path.join(subdir, "x", "b"), "b\n");
      fs.writeFileSync(path.join(subdir, "clean.txt"), "line1\nline2\nline3\n");
    },
  });
  const id = fix.mission.id;
  const mission = await waitFor(fix, id, (item) =>
    item.execution === "blocked" && item.stage === "development" && item.conflict?.target === targetHead);
  assert.equal(commitRuns, 1);
  assert.equal(mission.error, "Stop after mixed conflict fallback");
  assert.equal(mission.conflict.base, firstApproved);
  assert.equal(mission.conflict.target, targetHead);
  assert.deepEqual(
    [...mission.conflict.paths].sort(),
    ["app/a-feature", "app/a-old", "app/a-target", "app/x"],
  );
  assert.equal(commit(fix.repository, "delivery"), targetHead);
  assert.equal(mission.history.filter((entry) => entry.text.includes("合并冲突，已回退到开发阶段")).length, 1);
  assert.ok(mission.history.some((entry) => entry.text.includes("冲突路径：") && entry.text.includes("app/x")));
  assert.equal(mission.approvedHead, undefined);
});

function environment(t, runRole) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-dependency-test-"));
  const repository = path.join(tmp, "repository");
  fs.mkdirSync(repository, { recursive: true });
  fs.writeFileSync(path.join(repository, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Workflow test"]);
  git(repository, ["config", "user.email", "workflow@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  git(repository, ["branch", "delivery"]);
  const storage = path.join(tmp, "missions.sqlite");
  const opened = new Set();
  let workflow;
  const setup = () => createMissionWorkflow({
    storage,
    getRole: (id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined,
    openSession: (mission) => opened.add(mission.sessionId),
    postEvent: () => {},
    runRole: (task) => runRole(workflow, task),
  });
  workflow = setup();
  t.after(() => {
    try { workflow.close(); } catch {}
    fs.rmSync(tmp, { force: true, recursive: true });
  });
  workflow.setSettings({ architect: "se", developer: "dev" });
  return {
    tmp, repository, storage, opened,
    workflow: () => workflow,
    reload() { workflow.close(); workflow = setup(); return workflow; },
    publish(overrides = {}) {
      return workflow.publish({
        title: "Mission", requirement: "Change example.js", criteria: "done",
        directory: repository, branch: "delivery", ...overrides,
      });
    },
  };
}

function autoRunner(log) {
  return async (workflow, task) => {
    task.onSpawn(0, false);
    log.push({ id: task.missionId, stage: task.context.stage, title: task.context.title, number: task.context.number });
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId, action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Plan\n\nChange example.js." });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done " + task.missionId + "\n");
      report("development", { tests: "fixture assertions passed" });
    } else if (context.stage === "acceptance") {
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
  };
}

async function finishMission(fix, id) {
  let mission = await waitFor(fix, id, (item) => item.status === "待方案评审" || item.execution === "done");
  if (mission.execution === "done") return mission;
  fix.workflow().decide(id, mission.reviews.at(-1).id, { decision: "pass" });
  mission = await waitFor(fix, id, (item) => item.status === "完成待铲屎官验收" || item.execution === "done");
  if (mission.execution === "done") return mission;
  fix.workflow().decide(id, mission.reviews.at(-1).id, { decision: "pass" });
  return waitFor(fix, id, (item) => item.execution === "done");
}

test("dependency input validation, dedupe, summaries and legacy records", async (t) => {
  const log = [];
  const fix = environment(t, autoRunner(log));
  const workflow = fix.workflow();
  const root = fix.publish({ title: "Root mission" });
  assert.equal(root.number, 1);
  assert.deepEqual(root.dependencyIds, []);
  assert.deepEqual(root.dependencies, []);

  const base = {
    title: "Invalid dependency", requirement: "Change example.js", criteria: "done",
    directory: fix.repository, branch: "delivery",
  };
  for (const [dependencyIds, pattern] of [
    ["root", /dependencyIds 须为字符串数组/],
    [[root.id, 42], /前置 Mission ID 须为非空字符串/],
    [[""], /前置 Mission ID 须为非空字符串/],
    [["missing-mission"], /前置 Mission 不存在/],
  ]) {
    assert.throws(() => workflow.publish({ ...base, dependencyIds }), pattern);
    try {
      workflow.publish({ ...base, dependencyIds });
    } catch (error) {
      assert.equal(error.status, 400);
    }
  }
  assert.equal(workflow.dashboard().missions.length, 1);

  const child = fix.publish({ title: "Child mission", dependencyIds: [root.id, root.id] });
  assert.equal(child.number, 2);
  assert.deepEqual(child.dependencyIds, [root.id]);
  assert.deepEqual(child.dependencies, [{
    id: root.id, title: "Root mission", status: "待设计", execution: "queued", number: 1,
  }]);
  const detail = workflow.get(child.id);
  assert.deepEqual(detail.dependencyIds, [root.id]);
  assert.deepEqual(detail.dependencies, child.dependencies);
  const summary = workflow.dashboard().missions.find((mission) => mission.id === child.id);
  assert.deepEqual(summary.dependencyIds, [root.id]);
  assert.deepEqual(summary.dependencies, child.dependencies);

  const db = new DatabaseSync(fix.storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(root.id);
  const legacy = JSON.parse(row.data);
  delete legacy.dependencyIds;
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(legacy), root.id);
  db.close();
  const restored = fix.reload();
  assert.deepEqual(restored.get(root.id).dependencyIds, []);
  assert.deepEqual(restored.get(root.id).dependencies, []);
  assert.equal(restored.get(root.id).number, 1);
  assert.equal(restored.get(child.id).number, 2);
  assert.deepEqual(restored.get(child.id).dependencies, [{
    id: root.id, title: "Root mission", status: "待设计", execution: "queued", number: 1,
  }]);
  const legacyDashboard = restored.dashboard().missions.find((mission) => mission.id === root.id);
  assert.deepEqual(legacyDashboard.dependencyIds, []);
  assert.deepEqual(legacyDashboard.dependencies, []);
});

test("missions wait for every prerequisite, skip without claiming resources, and release once", async (t) => {
  const log = [];
  const baseRunner = autoRunner(log);
  let releaseMerge;
  const mergeGate = new Promise((resolve) => { releaseMerge = resolve; });
  let mergeHeld = false;
  const fix = environment(t, async (workflow, task) => {
    if (task.context.title === "D2" && task.context.stage === "merge") {
      mergeHeld = true;
      await mergeGate;
    }
    return baseRunner(workflow, task);
  });
  const workflow = fix.workflow();
  const d1 = fix.publish({ title: "D1" });
  const d2 = fix.publish({ title: "D2" });
  const waiting = fix.publish({ title: "Waiting", dependencyIds: [d1.id, d2.id] });
  const independent = fix.publish({ title: "Independent" });
  const waitingDesign = waiting.paths.design;

  await finishMission(fix, d1.id);
  let current = workflow.get(waiting.id);
  assert.equal(current.execution, "queued");
  assert.equal(current.sessionId, null);
  assert.equal(current.attempts, 0);
  assert.equal(fs.existsSync(waitingDesign), false);
  assert.ok(workflow.get(independent.id).sessionId, "independent queued mission should run while dependency waits");
  assert.ok(log.some((entry) => entry.id === independent.id && entry.stage === "design"));

  const d1Done = workflow.get(d1.id);
  assert.equal(d1Done.execution, "done");
  let mission = await waitFor(fix, waiting.id, () => {
    const d2State = workflow.get(d2.id);
    return d2State.status === "待方案评审" || d2State.execution === "done";
  });
  assert.equal(mission.sessionId, null);
  if (workflow.get(d2.id).execution !== "done") {
    workflow.decide(d2.id, workflow.get(d2.id).reviews.at(-1).id, { decision: "pass" });
  }
  mission = await waitFor(fix, waiting.id, () => workflow.get(d2.id).status === "完成待铲屎官验收" || workflow.get(d2.id).execution === "done");
  if (workflow.get(d2.id).execution !== "done") {
    workflow.decide(d2.id, workflow.get(d2.id).reviews.at(-1).id, { decision: "pass" });
  }
  assert.equal(workflow.get(d2.id).stage, "merge");
  assert.notEqual(workflow.get(d2.id).execution, "done");
  assert.equal(workflow.get(waiting.id).sessionId, null);
  assert.equal(workflow.get(waiting.id).attempts, 0);

  for (let index = 0; index < 200 && !mergeHeld; index++) {
    workflow.scan();
    await delay(25);
  }
  assert.equal(mergeHeld, true, "merge stage should start");
  assert.notEqual(workflow.get(d2.id).execution, "done");
  workflow.scan();
  workflow.scan();
  current = workflow.get(waiting.id);
  assert.equal(current.execution, "queued");
  assert.equal(current.sessionId, null);
  assert.equal(current.attempts, 0);
  assert.equal(fs.existsSync(waitingDesign), false);

  releaseMerge();
  mission = await waitFor(fix, waiting.id, (item) => item.status === "待方案评审");
  assert.ok(mission.sessionId);
  assert.equal(mission.attempts, 1);
  assert.equal(mission.dependencyIds.length, 2);
  assert.ok(mission.dependencies.every((dependency) => dependency.execution === "done"));
  assert.deepEqual(mission.dependencies.map((dependency) => dependency.number), [d1.number, d2.number]);
  assert.ok(log.some((entry) => entry.id === d1.id && entry.stage === "design"));
  assert.ok(log.some((entry) => entry.id === d2.id && entry.stage === "design"));
  assert.equal(log.find((entry) => entry.id === waiting.id && entry.stage === "design").number, waiting.number);
  workflow.scan();
  workflow.scan();
  await delay(10);
  assert.equal(log.filter((entry) => entry.id === waiting.id && entry.stage === "design").length, 1);
  assert.equal(log.filter((entry) => entry.id === independent.id && entry.stage === "design").length, 1);
});

test("dependency waiting survives pause, retry and restart before prerequisites finish", async (t) => {
  const log = [];
  const fix = environment(t, autoRunner(log));
  let workflow = fix.workflow();

  const dependency = fix.publish({ title: "Pause dependency" });
  const paused = fix.publish({ title: "Paused waiter", dependencyIds: [dependency.id] });
  workflow.pause(paused.id);
  assert.equal(workflow.get(paused.id).execution, "paused");
  await finishMission(fix, dependency.id);
  for (let index = 0; index < 5; index++) {
    workflow.scan();
    await delay(10);
  }
  let mission = workflow.get(paused.id);
  assert.equal(mission.execution, "paused");
  assert.equal(mission.sessionId, null);
  assert.equal(mission.attempts, 0);
  workflow.retry(paused.id);
  mission = await waitFor(fix, paused.id, (item) => item.status === "待方案评审");
  assert.ok(mission.sessionId);
  assert.equal(mission.attempts, 1);

  const dependency2 = fix.publish({ title: "Retry dependency" });
  const retried = fix.publish({ title: "Retried waiter", dependencyIds: [dependency2.id] });
  workflow.pause(retried.id);
  workflow.retry(retried.id);
  workflow.scan();
  await delay(20);
  mission = workflow.get(retried.id);
  assert.equal(mission.execution, "queued");
  assert.equal(mission.sessionId, null);
  assert.equal(mission.attempts, 0);
  assert.equal(fs.existsSync(retried.paths.design), false);

  workflow = fix.reload();
  workflow.scan();
  workflow.scan();
  await delay(20);
  mission = workflow.get(retried.id);
  assert.equal(mission.execution, "queued");
  assert.equal(mission.sessionId, null);
  assert.equal(mission.attempts, 0);
  assert.equal(fs.existsSync(retried.paths.design), false);

  await finishMission(fix, dependency2.id);
  mission = await waitFor(fix, retried.id, (item) => item.status === "待方案评审");
  assert.ok(mission.sessionId);
  assert.equal(mission.attempts, 1);
  assert.equal(log.filter((entry) => entry.id === retried.id && entry.stage === "design").length, 1);
});

test("final acceptance waits for merge and dependency releases while cleanup is still pending", async (t) => {
  const log = [];
  const baseRunner = autoRunner(log);
  const fix = environment(t, async (workflow, task) => {
    const context = workflow.info(task.runId);
    if (context.stage === "merge" && context.title === "Merge dependency") {
      fs.writeFileSync(path.join(task.tree, "untracked.txt"), "dirty\n");
    }
    return baseRunner(workflow, task);
  });
  const workflow = fix.workflow();
  const dependency = fix.publish({ title: "Merge dependency" });
  const waiter = fix.publish({ title: "Cleanup waiter", dependencyIds: [dependency.id] });
  await finishMission(fix, dependency.id);
  const finished = await waitFor(fix, dependency.id, (item) => item.execution === "done" && item.cleanup === "清理待处理");
  assert.equal(finished.status, "已完成");
  assert.match(git(fix.repository, ["show", "delivery:example.js"]), /done/);

  const mission = await waitFor(fix, waiter.id, (item) => item.status === "待方案评审");
  assert.ok(mission.sessionId);
  assert.equal(mission.attempts, 1);
  assert.ok(mission.dependencies.every((summary) => summary.execution === "done"));
  assert.equal(log.filter((entry) => entry.id === waiter.id && entry.stage === "design").length, 1);
});

test("mission numbers backfill legacy rows in insert order and continue across restarts", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-number-test-"));
  const repository = path.join(tmp, "repository");
  fs.mkdirSync(repository);
  fs.writeFileSync(path.join(repository, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Number test"]);
  git(repository, ["config", "user.email", "number@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  const storage = path.join(tmp, "missions.sqlite");
  const legacy = new DatabaseSync(storage);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE mission (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, version INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE mission_setting (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
  `);
  const legacyMission = (id, title) => ({
    id, sessionId: null, version: 0, title, requirement: "旧需求", criteria: "旧标准",
    repo: {
      root: repository, commonDir: repository, directory: repository, subdir: "",
      branch: "main", ref: "refs/heads/main", base: git(repository, ["rev-parse", "main"]).trim(),
    },
    roles: { architect: "se", developer: "dev" }, active: null, history: [], outbox: [], reviews: [], completions: [],
    acceptanceTrees: [], contexts: {}, createdAt: 1, updatedAt: 2, stage: "design", status: "待设计",
    execution: "paused", attempts: 0, nextAt: 0, error: null,
    paths: { design: "d", development: "dev", integration: "i", feature: "f" },
  });
  for (const [id, title] of [["legacy-b", "B"], ["legacy-a", "A"], ["legacy-c", "C"]]) {
    legacy.prepare("INSERT INTO mission VALUES (?, ?, ?, ?)").run(id, null, 0, JSON.stringify(legacyMission(id, title)));
  }
  legacy.close();

  let workflow;
  const setup = () => createMissionWorkflow({
    storage,
    getRole: (id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined,
    openSession: () => {}, postEvent: () => {}, runRole: async () => ({}),
  });
  t.after(() => {
    try { workflow?.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const numbers = () => Object.fromEntries(workflow.dashboard().missions.map((mission) => [mission.id, mission.number]));
  const expected = { "legacy-b": 1, "legacy-a": 2, "legacy-c": 3 };

  workflow = setup();
  workflow.setSettings({ architect: "se", developer: "dev" });
  assert.deepEqual(numbers(), expected);
  for (const [id, number] of Object.entries(expected)) {
    assert.equal(workflow.get(id).number, number);
  }
  workflow.close();
  workflow = null;
  const afterMigration = new DatabaseSync(storage);
  assert.deepEqual(
    afterMigration.prepare("SELECT mission_id, number FROM mission_number ORDER BY number").all()
      .map((row) => [row.mission_id, row.number]),
    [["legacy-b", 1], ["legacy-a", 2], ["legacy-c", 3]],
  );
  afterMigration.close();

  workflow = setup();
  assert.deepEqual(numbers(), expected);
  const published = workflow.publish({
    title: "Legacy published", requirement: "Change example.js", criteria: "done",
    directory: repository, branch: "main",
  });
  assert.equal(published.number, 4);
  assert.equal(workflow.get(published.id).number, 4);
  assert.equal(workflow.dashboard().missions.find((mission) => mission.id === published.id).number, 4);
  workflow.close();
  workflow = null;

  const inspection = new DatabaseSync(storage);
  const stored = JSON.parse(inspection.prepare("SELECT data FROM mission WHERE id = ?").get(published.id).data);
  assert.ok(!Object.prototype.hasOwnProperty.call(stored, "number"));
  assert.equal(inspection.prepare("SELECT number FROM mission_number WHERE mission_id = ?").get(published.id).number, 4);
  inspection.exec("PRAGMA foreign_keys = ON");
  inspection.prepare("DELETE FROM mission WHERE id = ?").run(published.id);
  assert.equal(inspection.prepare("SELECT number FROM mission_number WHERE mission_id = ?").get(published.id), undefined);
  inspection.close();

  workflow = setup();
  const next = workflow.publish({
    title: "After deletion", requirement: "Change example.js", criteria: "done",
    directory: repository, branch: "main",
  });
  assert.equal(next.number, 5);
  assert.equal(workflow.get(next.id).number, 5);
});

test("drafts and failed publishes do not consume mission numbers", async (t) => {
  const log = [];
  const fix = environment(t, autoRunner(log));
  const workflow = fix.workflow();
  const first = fix.publish({ title: "First numbered" });
  assert.equal(first.number, 1);
  const draft = workflow.createDraft({
    title: "Number draft", requirement: "draft", criteria: "draft", directory: fix.repository, branch: "delivery",
  });
  const updated = workflow.updateDraft(draft.id, {
    title: "Number draft", requirement: "draft updated", criteria: "draft", directory: fix.repository, branch: "delivery",
    version: draft.version,
  });
  assert.equal(updated.version, 2);
  assert.equal(workflow.dashboard().missions.find((mission) => mission.id === first.id).number, 1);
  const base = {
    title: "Invalid publish", requirement: "Change example.js", criteria: "done",
    directory: fix.repository, branch: "delivery",
  };
  for (const payload of [
    { ...base, title: "" },
    { ...base, dependencyIds: ["missing-mission"] },
    { ...base, branch: "missing-branch" },
  ]) {
    assert.throws(() => workflow.publish(payload));
  }
  assert.equal(workflow.dashboard().missions.length, 1);
  const second = fix.publish({ title: "Second numbered" });
  assert.equal(second.number, 2);
  const third = fix.publish({ title: "Third numbered" });
  assert.equal(third.number, 3);
  const db = new DatabaseSync(fix.storage);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mission_number").get().count, 3);
  db.close();
});

test("human messages discuss during a blocked stage without changing Mission and manual retry passes recent messages", async (t) => {
  const stages = [];
  const discussions = [];
  let blockedOnce = false;
  let retryContext = null;
  const firstText = "按方案 A 处理\n保留字面 @所有人";
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    stages.push({ stage: info.stage, cwd: task.cwd, tree: task.tree });
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-design", action: "blocked", summary: "需要人工确认方案" });
      return { sessionId: "se-design-1" };
    }
    if (info.stage === "design") {
      retryContext = info;
      workflow.report(task.runId, { requestId: "retry-design", action: "design", summary: "按确认继续设计", markdown: "# Plan" });
      return { sessionId: "se-design-2" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    runDiscussion(_workflow, task) {
      discussions.push(task);
      return { sessionId: "discussion-" + discussions.length, usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  let mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const sessionId = mission.sessionId;
  assert.ok(sessionId);
  assert.equal(mission.stage, "design");
  assert.equal(mission.error, "需要人工确认方案");
  const designTree = mission.paths.design;
  const rawState = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    const raw = JSON.parse(row.data);
    return {
      execution: raw.execution, status: raw.status, stage: raw.stage, error: raw.error,
      attempts: raw.attempts, nextAt: raw.nextAt, active: raw.active, updatedAt: raw.updatedAt,
      completions: raw.completions, reviews: raw.reviews,
    };
  };
  const before = rawState();

  const first = workflow.sendHumanMessage(sessionId, { text: firstText, requestId: "req-1" });
  assert.equal(first.resumed, false);
  assert.deepEqual(first.mentions, []);
  assert.match(first.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(typeof first.timestamp, "number");
  assert.ok(fix.events.some((entry) => entry.id === first.messageId && entry.text === firstText && entry.source === "human"));
  assert.ok(!fix.events.some((entry) => entry.text.includes("人工恢复")));
  mission = workflow.get(id);
  assert.equal(mission.execution, "blocked");
  assert.equal(mission.status, before.status);
  assert.equal(mission.stage, "design");
  assert.equal(mission.error, "需要人工确认方案");
  assert.equal(mission.attempts, before.attempts);
  assert.equal(mission.nextAt, before.nextAt);
  assert.equal(mission.active, undefined);
  assert.equal(mission.recovery, undefined);
  assert.equal(mission.updatedAt, before.updatedAt);
  const humanHistory = mission.history.find((entry) => entry.id === first.messageId);
  assert.equal(humanHistory.source, "human");
  assert.equal(humanHistory.text, firstText);
  assert.equal(humanHistory.stage, "design");
  assert.equal(humanHistory.revision, 1);
  assert.equal(mission.humanMessages[0].requestId, "req-1");
  assert.equal(mission.humanMessages[0].revision, 1);
  assert.equal(mission.humanMessages[0].stage, "design");
  assert.equal(mission.humanMessages[0].roleId, "se");
  assert.equal(mission.humanMessages[0].blockedReason, "需要人工确认方案");
  assert.equal(mission.humanMessages[0].discussionStatus, "pending");

  const historyLength = mission.history.length;
  assert.deepEqual(workflow.sendHumanMessage(sessionId, { text: firstText, requestId: "req-1" }), first);
  assert.equal(workflow.get(id).history.length, historyLength);
  throwsStatus(() => workflow.sendHumanMessage(sessionId, { text: "不同内容", requestId: "req-1" }), 409);
  assert.equal(workflow.get(id).history.length, historyLength);

  const extras = ["补充一", "补充二", "补充三", "补充四", "补充五"];
  for (const [index, text] of extras.entries()) {
    const receipt = workflow.sendHumanMessage(sessionId, { text, requestId: "req-" + (index + 2) });
    assert.equal(receipt.resumed, false);
    assert.deepEqual(receipt.mentions, []);
  }
  mission = await waitFor(fix, id, (item) =>
    item.execution === "blocked" && item.discussions.length === 6
    && item.discussions.every((entry) => entry.status === "completed"));
  assert.equal(mission.humanMessages.length, 6);
  assert.equal(mission.history.length, historyLength + extras.length);
  assert.equal(discussions.length, 6);
  assert.ok(mission.discussions.every((entry) => entry.stage === "design"
    && entry.revision === 1 && entry.roleId === "se" && entry.blockedReason === "需要人工确认方案"));
  assert.ok(discussions.every((task) => task.kind === "discussion" && task.discussion === true
    && task.stage === "design" && task.blockedReason === "需要人工确认方案"
    && task.requirementRevision === 1 && task.roleId === "se"
    && task.context.message.blockedReason === "需要人工确认方案"));
  assert.ok(mission.humanMessages.every((entry) => entry.discussionStatus === "completed"));
  const afterDiscussions = rawState();
  assert.deepEqual(afterDiscussions, before, "discussion must not change Mission business state");

  const restored = fix.reload();
  assert.equal(restored.get(id).humanMessages.length, 6);
  assert.deepEqual(restored.sendHumanMessage(sessionId, { text: firstText, requestId: "req-1" }), first);
  assert.equal(restored.get(id).history.length, historyLength + extras.length);

  restored.retry(id);
  mission = await waitFor(fix, id, (item) => item.status === "待方案评审");
  assert.equal(stages.length, 2);
  assert.equal(stages[1].stage, "design");
  assert.equal(stages[1].cwd, stages[0].cwd);
  assert.equal(stages[1].tree, stages[0].tree);
  assert.equal(mission.paths.design, designTree);
  assert.equal(mission.attempts, 1);
  assert.equal(mission.recovery, undefined);
  assert.equal(retryContext.humanMessages.length, 5);
  assert.deepEqual(retryContext.humanMessages.map((entry) => entry.text), extras);
  assert.ok(retryContext.humanMessages.every((entry) =>
    entry.stage === "design" && typeof entry.timestamp === "number"));
  const prompt = missionPrompt(retryContext);
  assert.match(prompt, /补充五/);
  assert.match(prompt, /design/);
});

test("discussion errors keep saved message and blocked state, and interrupted claims can be followed by new messages", async (t) => {
  const discussions = [];
  let failDiscussion = true;
  let blockedOnce = false;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-discussion", action: "blocked", summary: "等待讨论" });
      return { sessionId: "se-discussion" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    runDiscussion(_workflow, task) {
      discussions.push(task);
      if (failDiscussion) throw new Error("CLI 启动失败");
      return { sessionId: "discussion-ok", usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  let mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const sessionId = mission.sessionId;
  const before = {
    execution: mission.execution, status: mission.status, stage: mission.stage,
    error: mission.error, attempts: mission.attempts, nextAt: mission.nextAt,
  };
  const first = workflow.sendHumanMessage(sessionId, { text: "第一轮问题", requestId: "discuss-1" });
  mission = await waitFor(fix, id, (item) => item.discussions[0]?.status === "error");
  assert.equal(discussions.length, 1);
  assert.equal(mission.execution, before.execution);
  assert.equal(mission.status, before.status);
  assert.equal(mission.stage, before.stage);
  assert.equal(mission.error, before.error);
  assert.equal(mission.attempts, before.attempts);
  assert.equal(mission.nextAt, before.nextAt);
  assert.equal(mission.active, undefined);
  assert.equal(mission.humanMessages[0].text, "第一轮问题");
  assert.equal(mission.humanMessages[0].discussionStatus, "error");
  assert.ok(fix.events.some((entry) => entry.source === "discussion-error"
    && entry.replyTo === first.messageId && entry.error.includes("CLI 启动失败")));

  failDiscussion = false;
  const second = workflow.sendHumanMessage(sessionId, { text: "第二轮问题", requestId: "discuss-2" });
  mission = await waitFor(fix, id, (item) => item.discussions[1]?.status === "completed");
  assert.equal(mission.discussions[0].status, "error");
  assert.equal(mission.discussions[1].status, "completed");
  assert.equal(mission.humanMessages[1].discussionStatus, "completed");
  assert.notEqual(second.messageId, first.messageId);
  assert.equal(mission.execution, "blocked");

  // 模拟已领取但服务重启后无法确认回复：记为中断，不覆盖已保存正文与阻塞状态。
  const third = workflow.sendHumanMessage(sessionId, { text: "中断消息", requestId: "discuss-3" });
  const db = new DatabaseSync(fix.storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
  const raw = JSON.parse(row.data);
  raw.outbox = [];
  const pending = raw.discussions.find((entry) => entry.messageId === third.messageId);
  pending.status = "claimed";
  pending.runId = "stale-run";
  pending.claimedAt = Date.now();
  raw.humanMessages.find((entry) => entry.id === third.messageId).discussionStatus = "claimed";
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(raw), id);
  db.close();
  const reloaded = fix.reload();
  mission = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === third.messageId)?.status === "interrupted");
  assert.equal(mission.humanMessages.find((entry) => entry.id === third.messageId).text, "中断消息");
  assert.ok(fix.events.some((entry) => entry.source === "discussion-error"
    && entry.replyTo === third.messageId && entry.error.includes("中断")));
  assert.equal(mission.execution, "blocked");
  assert.equal(mission.stage, "design");
  assert.equal(mission.error, "等待讨论");
  const fourth = reloaded.sendHumanMessage(sessionId, { text: "新问题", requestId: "discuss-4" });
  mission = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === fourth.messageId)?.status === "completed");
  assert.equal(mission.discussions.find((entry) => entry.messageId === third.messageId).status, "interrupted");
});

test("discussion send counter alone cannot complete a discussion when reply probe finds no saved reply", async (t) => {
  let blockedOnce = false;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-no-saved-reply", action: "blocked", summary: "阻塞" });
      return { sessionId: "se-no-saved" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    readMessages: () => [],
    runDiscussion() {
      return { sessionId: "discussion-flag-only", usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const receipt = workflow.sendHumanMessage(mission.sessionId, { text: "回复未落盘", requestId: "no-saved-reply" });
  const failed = await waitFor(fix, id, (item) => item.discussions[0]?.status === "error");
  assert.equal(failed.humanMessages[0].discussionStatus, "error");
  assert.ok(fix.events.some((entry) => entry.source === "discussion-error"
    && entry.replyTo === receipt.messageId && entry.error.includes("未回复")));
  assert.equal(failed.execution, "blocked");
  assert.equal(failed.error, "阻塞");
});

test("discussion replies already present via replyTo are recognized after restart", async (t) => {
  let blockedOnce = false;
  let called = 0;
  let firstMessageId = null;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-known-reply", action: "blocked", summary: "阻塞" });
      return { sessionId: "se-known" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    runDiscussion() {
      called += 1;
      return { sessionId: "discussion", usedMcpSendMessage: true };
    },
    readMessages(_sessionId, messageId) {
      if (messageId && messageId === firstMessageId) {
        return [{ id: "reply-existing", role: "assistant", replyTo: messageId, text: "已有回复" }];
      }
      return [];
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const receipt = workflow.sendHumanMessage(mission.sessionId, { text: "已有回复的问题", requestId: "known-reply" });
  firstMessageId = receipt.messageId;
  const db = new DatabaseSync(fix.storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
  const raw = JSON.parse(row.data);
  raw.outbox = [];
  raw.discussions[0].status = "claimed";
  raw.discussions[0].runId = "previous-run";
  raw.discussions[0].claimedAt = Date.now();
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(raw), id);
  db.close();
  const reloaded = fix.reload();
  const restored = await waitFor(fix, id, (item) => item.discussions[0]?.status === "completed");
  assert.equal(restored.humanMessages[0].discussionStatus, "completed");
  assert.equal(called, 0);
  assert.ok(!fix.events.some((entry) => entry.source === "discussion-error"));
  assert.equal(reloaded.get(id).execution, "blocked");
});

test("failed discussion outbox delivery keeps pending status and scan retries delivery before claiming once", async (t) => {
  let failHuman = true;
  let blockedOnce = false;
  const discussions = [];
  const deliveries = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-outbox-chat", action: "blocked", summary: "等待讨论" });
      return { sessionId: "se-outbox-chat" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    postEvent(_id, entry, events) {
      if (failHuman && entry.source === "human") throw new Error("disk full");
      if (entry.source === "human") deliveries.push(entry.id);
      events.push({ id: _id, ...entry });
    },
    runDiscussion(_workflow, task) {
      discussions.push(task);
      return { sessionId: "discussion-outbox", usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const before = { execution: mission.execution, status: mission.status, error: mission.error, attempts: mission.attempts };
  const receipt = workflow.sendHumanMessage(mission.sessionId, { text: "补投消息", requestId: "outbox-chat-1" });
  workflow.scan();
  workflow.scan();
  assert.equal(discussions.length, 0);
  assert.equal(rawMission().discussions[0].status, "pending");
  assert.ok(rawMission().outbox.some((entry) => entry.id === receipt.messageId));
  assert.ok(!fix.events.some((entry) => entry.id === receipt.messageId));
  failHuman = false;
  const completed = await waitFor(fix, id, (item) => item.discussions[0]?.status === "completed");
  assert.equal(discussions.length, 1);
  assert.deepEqual(deliveries, [receipt.messageId]);
  assert.equal(completed.execution, before.execution);
  assert.equal(completed.status, before.status);
  assert.equal(completed.error, before.error);
  assert.equal(completed.attempts, before.attempts);
  assert.ok(!rawMission().outbox.some((entry) => entry.id === receipt.messageId));
});

test("pending discussions survive restart and stale requirement revisions end with a prompt to re-ask", async (t) => {
  const discussions = [];
  let blockedOnce = false;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-restart", action: "blocked", summary: "等待重启讨论" });
      return { sessionId: "se-restart" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    runDiscussion(_workflow, task) {
      discussions.push(task);
      return { sessionId: "discussion-restart", usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const first = workflow.sendHumanMessage(mission.sessionId, { text: "重启前的问题", requestId: "restart-1" });
  assert.equal(workflow.get(id).discussions[0].status, "pending");
  assert.equal(discussions.length, 0);
  const restored = fix.reload();
  let current = await waitFor(fix, id, (item) => item.discussions[0]?.status === "completed");
  assert.equal(discussions.length, 1);
  assert.equal(discussions[0].messageId, first.messageId);
  assert.equal(current.humanMessages.length, 1);
  assert.equal(current.execution, "blocked");
  assert.deepEqual(restored.sendHumanMessage(mission.sessionId, { text: "重启前的问题", requestId: "restart-1" }), first);

  const stale = restored.sendHumanMessage(mission.sessionId, { text: "旧版本问题", requestId: "stale-rev" });
  restored.republish(id, {
    requirement: "New requirement", criteria: "New criteria", expectedRevision: 1,
  });
  restored.pause(id);
  const superseded = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === stale.messageId)?.status === "superseded");
  assert.equal(superseded.humanMessages.find((entry) => entry.id === stale.messageId).text, "旧版本问题");
  assert.ok(fix.events.some((entry) => entry.source === "discussion-error"
    && entry.replyTo === stale.messageId && entry.error.includes("按新版本提问")));
  assert.equal(discussions.length, 1);
  const v2 = restored.sendHumanMessage(mission.sessionId, { text: "新版本问题", requestId: "new-rev" });
  const done = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === v2.messageId)?.status === "completed");
  assert.equal(discussions.length, 2);
  assert.equal(discussions[1].requirementRevision, 2);
  assert.equal(done.execution, "paused");
});

test("mission discussion prompt bounds long Chinese history while preserving current question and blocked reason", () => {
  const longQuestion = "问".repeat(3500);
  const longReply = "答".repeat(4500);
  const recentQa = Array.from({ length: 3 }, (_, index) => ({
    id: "q-" + index,
    text: longQuestion,
    timestamp: 1000 + index,
    stage: "design",
    blockedReason: "需要人工确认方案",
    roleId: "se",
    replies: [{ id: "a-" + index, character: "SE", text: longReply, timestamp: 2000 + index }],
  }));
  const currentText = "最后的短追问";
  recentQa.push({
    id: "q-current", text: currentText, timestamp: 9000, stage: "design",
    blockedReason: "需要人工确认方案", roleId: "se", replies: [],
  });
  const context = {
    id: "mission-long", number: 1, title: "长历史讨论",
    requirement: "需求".repeat(1000), criteria: "标准".repeat(1000),
    requirementRevision: 1, sessionId: "session-long", status: "阻塞",
    stage: "design", execution: "blocked", blockedReason: "需要人工确认方案",
    error: "需要人工确认方案", roleId: "se", roleName: "SE",
    message: {
      id: "q-current", text: currentText, timestamp: 9000, stage: "design",
      blockedReason: "需要人工确认方案", revision: 1, roleId: "se", roleName: "SE",
    },
    recentQa,
  };
  const prompt = missionDiscussionPrompt(context);
  assert.ok(Buffer.byteLength(prompt, "utf8") <= 80_000);
  assert.match(prompt, /最后的短追问/);
  assert.match(prompt, /需要人工确认方案/);
  assert.ok(!prompt.includes(longReply));
  assert.equal(prompt.split(longQuestion.slice(0, 2000)).length - 1, 3);
  const jsonStart = prompt.lastIndexOf("\n\n{\n");
  assert.ok(jsonStart >= 0);
  const parsed = JSON.parse(prompt.slice(jsonStart + 2));
  assert.equal(parsed.message.text, currentText);
  assert.equal(parsed.message.blockedReason, "需要人工确认方案");
  assert.ok(parsed.recentQa.some((entry) => entry.id === "q-current"));

  const currentLong = "追".repeat(3900);
  const longCurrentContext = {
    ...context,
    message: { ...context.message, id: "q-current-long", text: currentLong },
    recentQa: [...recentQa.slice(0, -1), {
      id: "q-current-long", text: currentLong, timestamp: 9000, stage: "design",
      blockedReason: "需要人工确认方案", roleId: "se", replies: [],
    }],
  };
  const longCurrentPrompt = missionDiscussionPrompt(longCurrentContext);
  assert.ok(Buffer.byteLength(longCurrentPrompt, "utf8") <= 80_000);
  assert.ok(longCurrentPrompt.includes(currentLong));
  assert.ok(longCurrentPrompt.includes("需要人工确认方案"));
});

test("mission discussion prompt keeps recent short Q&A when blocked reason is very long", () => {
  const blockedReason = "阻".repeat(12000);
  const recentQa = [
    {
      id: "q-prev", text: "上一轮短问题", timestamp: 1000, stage: "design",
      blockedReason, roleId: "se",
      replies: [{ id: "a-prev", character: "SE", text: "上一轮短答复", timestamp: 1100 }],
    },
    {
      id: "q-current", text: "短追问", timestamp: 2000, stage: "design",
      blockedReason, roleId: "se", replies: [],
    },
  ];
  const prompt = missionDiscussionPrompt({
    id: "mission-blocked-reason", number: 1, title: "长阻塞原因讨论",
    requirement: "需求", criteria: "标准", requirementRevision: 1,
    sessionId: "session-blocked-reason", status: "阻塞", stage: "design",
    execution: "blocked", blockedReason, error: blockedReason,
    roleId: "se", roleName: "SE",
    message: {
      id: "q-current", text: "短追问", timestamp: 2000, stage: "design",
      blockedReason, revision: 1, roleId: "se", roleName: "SE",
    },
    recentQa,
  });
  assert.ok(Buffer.byteLength(prompt, "utf8") <= 80_000);
  assert.ok(prompt.includes("短追问"));
  assert.ok(prompt.includes(blockedReason));
  assert.ok(prompt.includes("上一轮短问题"));
  assert.ok(prompt.includes("上一轮短答复"));
  const parsed = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n{\n") + 2));
  assert.equal(parsed.recentQa.length, 2);
  assert.ok(parsed.recentQa.every((entry) => !Object.prototype.hasOwnProperty.call(entry, "blockedReason")));
});

test("mission discussion prompt dedupes long blocked reason and preserves boundary Q&A", () => {
  const blockedReason8000 = "阻".repeat(8000);
  const longCurrent = "追".repeat(2000);
  const baseContext = {
    id: "mission-dedupe", number: 1, title: "阻塞原因去重",
    requirement: "需求", criteria: "标准", requirementRevision: 1,
    sessionId: "session-dedupe", status: "阻塞", stage: "design",
    execution: "blocked", roleId: "se", roleName: "SE",
  };
  const prompt8000 = missionDiscussionPrompt({
    ...baseContext,
    blockedReason: blockedReason8000,
    error: blockedReason8000,
    message: {
      id: "q-current", text: longCurrent, timestamp: 3000, stage: "design",
      blockedReason: blockedReason8000, revision: 1, roleId: "se", roleName: "SE",
    },
    recentQa: [
      {
        id: "q-prev", text: "上一轮短问题", timestamp: 1000, stage: "design",
        blockedReason: blockedReason8000, roleId: "se",
        replies: [{ id: "a-prev", character: "SE", text: "上一轮短答复", timestamp: 1100 }],
      },
      {
        id: "q-current", text: longCurrent, timestamp: 3000, stage: "design",
        blockedReason: blockedReason8000, roleId: "se", replies: [],
      },
    ],
  });
  assert.ok(Buffer.byteLength(prompt8000, "utf8") <= 80_000);
  assert.equal(prompt8000.split(blockedReason8000).length - 1, 1);
  assert.ok(prompt8000.includes("上一轮短问题"));
  assert.ok(prompt8000.includes("上一轮短答复"));
  assert.ok(prompt8000.includes(longCurrent));
  const parsed8000 = JSON.parse(prompt8000.slice(prompt8000.lastIndexOf("\n\n{\n") + 2));
  assert.equal(parsed8000.message.blockedReason, blockedReason8000);
  assert.equal(parsed8000.recentQa.length, 2);
  assert.equal(parsed8000.recentQa.at(-1).text, longCurrent);

  const blockedReason8500 = "阻".repeat(8500);
  const previousQuestion = "旧问" + "问".repeat(1898);
  const previousReply = "旧答" + "答".repeat(1898);
  const prompt8500 = missionDiscussionPrompt({
    ...baseContext,
    blockedReason: blockedReason8500,
    error: blockedReason8500,
    message: {
      id: "q-short", text: "短追问", timestamp: 4000, stage: "design",
      blockedReason: blockedReason8500, revision: 1, roleId: "se", roleName: "SE",
    },
    recentQa: [
      {
        id: "q-old", text: previousQuestion, timestamp: 2000, stage: "design",
        blockedReason: blockedReason8500, roleId: "se",
        replies: [{ id: "a-old", character: "SE", text: previousReply, timestamp: 2100 }],
      },
      {
        id: "q-short", text: "短追问", timestamp: 4000, stage: "design",
        blockedReason: blockedReason8500, roleId: "se", replies: [],
      },
    ],
  });
  assert.ok(Buffer.byteLength(prompt8500, "utf8") <= 80_000);
  const parsed8500 = JSON.parse(prompt8500.slice(prompt8500.lastIndexOf("\n\n{\n") + 2));
  assert.equal(parsed8500.message.blockedReason, blockedReason8500);
  assert.equal(parsed8500.recentQa.length, 2);
  assert.equal(parsed8500.recentQa[0].text, previousQuestion);
  assert.equal(parsed8500.recentQa[0].replies[0].text, previousReply);
  assert.equal(parsed8500.recentQa[1].text, "短追问");
});

test("mission stage prompt bounds long retry prompt while keeping recent human messages", () => {
  const humanMessages = Array.from({ length: 5 }, (_, index) => ({
    id: "human-" + index,
    text: `第${index}条人工消息` + "问".repeat(3990),
    timestamp: 1000 + index,
    stage: "design",
  }));
  const context = {
    id: "mission-stage-long", number: 1, title: "长讨论后重试",
    requirement: "需".repeat(5000), criteria: "Target contains delivered",
    requirementRevision: 1, sessionId: "session-stage-long",
    status: "阻塞", stage: "design", execution: "blocked",
    error: "执行阻塞", previousAttempt: "执行阻塞",
    roleId: "se", directory: "/tmp/work", worktree: "/tmp/work",
    feature: "feature/test", branch: "delivery",
    comments: [], humanMessages, recovery: null,
    allowedActions: ["design", "blocked"],
  };
  const prompt = missionPrompt(context);
  assert.ok(Buffer.byteLength(prompt, "utf8") <= 80_000);
  assert.ok(prompt.includes("需".repeat(1000)));
  for (let index = 0; index < 5; index += 1) {
    assert.ok(prompt.includes(`第${index}条人工消息`));
  }
  assert.ok(!prompt.includes("问".repeat(4000)));
});

test("discussion target resolution uses active stage role, configured roles, and rejects unavailable roles", async (t) => {
  const discussions = [];
  let blockedOnce = false;
  let archivedSe = false;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const info = workflow.info(task.runId);
    if (info.stage === "design" && !blockedOnce) {
      blockedOnce = true;
      workflow.report(task.runId, { requestId: "blocked-target", action: "blocked", summary: "等待选择角色" });
      return { sessionId: "se-target" };
    }
    throw new Error("unexpected stage " + info.stage);
  }, {
    getRole: (id) => ["se", "dev"].includes(id)
      ? { id, name: id === "se" ? "SE" : "Dev", cli: "test", archived: id === "se" ? archivedSe : false }
      : undefined,
    runDiscussion(_workflow, task) {
      discussions.push(task);
      return { sessionId: "discussion-target", usedMcpSendMessage: true };
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  let mission = await waitFor(fix, id, (item) => item.execution === "blocked");
  const beforeCount = mission.humanMessages.length;
  // Fixture 中的 getRole 需要显式覆盖才能模拟归档角色。
  assert.ok(mission.roles);
  assert.deepEqual(workflow.sessionRoles(mission.sessionId), ["se", "dev"]);
  throwsStatus(() => workflow.sendHumanMessage(mission.sessionId, { text: "@Nobody 你好", requestId: "bad-1" }), 400, /未找到|可用角色/);
  assert.equal(workflow.get(id).humanMessages.length, beforeCount);

  archivedSe = true;
  throwsStatus(() => workflow.sendHumanMessage(mission.sessionId, { text: "默认角色不可用", requestId: "bad-2" }), 400, /不可用|可用角色/);
  assert.equal(workflow.get(id).humanMessages.length, beforeCount);
  const explicitDev = workflow.sendHumanMessage(mission.sessionId, { text: "@Dev 请解释阻塞", requestId: "target-dev" });
  assert.equal(explicitDev.resumed, false);
  mission = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === explicitDev.messageId)?.status === "completed");
  assert.equal(mission.humanMessages.at(-1).roleId, "dev");
  assert.equal(discussions.at(-1).roleId, "dev");
  assert.equal(discussions.at(-1).role.name, "Dev");

  archivedSe = false;
  const defaultTarget = workflow.sendHumanMessage(mission.sessionId, { text: "默认应路由到阶段角色", requestId: "target-default" });
  mission = await waitFor(fix, id, (item) =>
    item.discussions.find((entry) => entry.messageId === defaultTarget.messageId)?.status === "completed");
  assert.equal(mission.humanMessages.at(-1).roleId, "se");
  assert.equal(discussions.at(-1).roleId, "se");
  assert.equal(mission.execution, "blocked");
  assert.equal(mission.error, "等待选择角色");
});

test("scan retries failed outbox delivery while the role is still active and delivers once", async (t) => {
  let releaseRun;
  let failHuman = true;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    await new Promise((resolve) => { releaseRun = resolve; });
    workflow.report(task.runId, {
      requestId: "active-outbox-design", action: "design", summary: "ok", markdown: "# OK",
    });
    return { sessionId: "se-active-outbox" };
  }, {
    postEvent(_id, entry, events) {
      if (failHuman && entry.source === "human") throw new Error("temporary delivery failure");
      events.push({ id: _id, ...entry });
    },
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  const running = await waitFor(fix, id, (item) =>
    item.execution === "running" && typeof releaseRun === "function");
  const receipt = workflow.sendHumanMessage(running.sessionId, {
    text: "运行中人工消息", requestId: "active-outbox-msg",
  });
  assert.equal(receipt.resumed, false);
  assert.ok(!fix.events.some((entry) => entry.id === receipt.messageId));
  assert.ok(rawMission().outbox.some((entry) => entry.id === receipt.messageId));

  failHuman = false;
  workflow.scan();
  workflow.scan();
  const deliveries = fix.events.filter((entry) => entry.id === receipt.messageId);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].text, "运行中人工消息");
  assert.ok(!rawMission().outbox.some((entry) => entry.id === receipt.messageId));

  releaseRun();
  await waitFor(fix, id, (item) => item.status === "待方案评审");
});

test("scan retries outbox while waiting for pre-restart live process and delivers once", async (t) => {
  let keepAlive;
  let failHuman = true;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(process.pid, false);
    await new Promise((resolve) => { keepAlive = resolve; });
    return { sessionId: "se-old-process" };
  }, {
    postEvent(_id, entry, events) {
      if (failHuman && entry.source === "human") throw new Error("temporary delivery failure");
      events.push({ id: _id, ...entry });
    },
  });
  const id = fix.mission.id;
  const activeMission = await waitFor(fix, id, (item) =>
    item.execution === "running" && typeof keepAlive === "function");
  const restored = fix.reload();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  const changed = rawMission();
  changed.active.leaseUntil = Date.now() - 1000;
  const db = new DatabaseSync(fix.storage);
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(changed), id);
  db.close();

  const receipt = restored.sendHumanMessage(activeMission.sessionId, {
    text: "重开后人工消息", requestId: "remote-active-msg",
  });
  assert.equal(receipt.resumed, false);
  assert.ok(!fix.events.some((entry) => entry.id === receipt.messageId));

  restored.scan();
  let raw = rawMission();
  assert.equal(raw.active.unconfirmed, true);
  assert.ok(raw.outbox.some((entry) => entry.id === receipt.messageId));

  failHuman = false;
  restored.scan();
  restored.scan();
  const deliveries = fix.events.filter((entry) => entry.id === receipt.messageId);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].text, "重开后人工消息");
  assert.equal(fix.events.filter((entry) => entry.text?.includes("服务重启后原进程仍存活")).length, 1);
  raw = rawMission();
  assert.ok(!raw.outbox.some((entry) => entry.id === receipt.messageId));
});

test("republish in review versions worktrees, archives pending review and isolates human context", async (t) => {
  const seen = [];
  const runIds = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    seen.push({ context, tree: task.tree, cwd: task.cwd });
    runIds.push(task.runId);
    if (context.stage === "design") {
      workflow.report(task.runId, {
        requestId: task.runId,
        action: "design",
        summary: "plan rev " + context.requirementRevision,
        markdown: "# Plan v" + context.requirementRevision,
      });
      return { sessionId: "se-v" + context.requirementRevision };
    }
    throw new Error("unexpected stage " + context.stage);
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  const waitInactive = async () => {
    for (let index = 0; index < 200; index++) {
      workflow.scan();
      if (!rawMission().active) return;
      await delay(25);
    }
    assert.fail("role did not finish");
  };
  let mission = await waitFor(fix, id, (item) => item.status === "待方案评审");
  await waitInactive();
  const v1Paths = { ...mission.paths };
  const oldReview = mission.reviews.at(-1);
  assert.equal(mission.requirementRevision, 1);
  assert.equal(mission.requirementHistory.length, 0);
  assert.equal(oldReview.revision, 1);
  fs.writeFileSync(path.join(v1Paths.design, "old-uncommitted.txt"), "keep v1\n");
  const oldNote = workflow.sendHumanMessage(mission.sessionId, { text: "old note", requestId: "old-note" });
  assert.equal(workflow.get(id).humanMessages[0].revision, 1);

  throwsStatus(() => workflow.republish("missing", {
    requirement: "New requirement", criteria: "New criteria", expectedRevision: 1,
  }), 404);
  for (const payload of [
    null, [], {}, { requirement: "x", criteria: "y", expectedRevision: 0 },
    { requirement: "x", criteria: "y", expectedRevision: "1" },
    { requirement: "", criteria: "y", expectedRevision: 1 },
    { requirement: "x".repeat(12_001), criteria: "y", expectedRevision: 1 },
  ]) {
    throwsStatus(() => workflow.republish(id, payload), 400);
  }
  throwsStatus(() => workflow.republish(id, {
    requirement: "Change example.js", criteria: "File contains done", expectedRevision: 1,
  }), 409, /未变化/);
  throwsStatus(() => workflow.republish(id, {
    requirement: "New requirement", criteria: "New criteria", expectedRevision: 2,
  }), 409, /版本/);

  const republished = workflow.republish(id, {
    requirement: "New requirement", criteria: "New criteria", expectedRevision: 1,
  });
  assert.equal(republished.id, id);
  assert.equal(republished.requirementRevision, 2);
  assert.equal(republished.requirement, "New requirement");
  assert.equal(republished.criteria, "New criteria");
  assert.equal(republished.number, mission.number);
  assert.equal(republished.sessionId, mission.sessionId);
  assert.equal(republished.title, mission.title);
  assert.deepEqual(republished.dependencyIds, mission.dependencyIds);
  assert.notEqual(republished.paths.design, v1Paths.design);
  assert.notEqual(republished.paths.development, v1Paths.development);
  assert.notEqual(republished.paths.integration, v1Paths.integration);
  assert.notEqual(republished.paths.feature, v1Paths.feature);
  assert.match(republished.paths.feature, /-v2$/);
  const archived = republished.requirementHistory[0];
  assert.equal(archived.revision, 1);
  assert.equal(archived.requirement, "Change example.js");
  assert.equal(archived.criteria, "File contains done");
  assert.deepEqual(archived.paths, v1Paths);
  const superseded = republished.reviews.find((review) => review.id === oldReview.id);
  assert.equal(superseded.revision, 1);
  assert.equal(superseded.decision, null);
  assert.equal(superseded.superseded, true);
  assert.equal(superseded.supersededByRevision, 2);
  assert.equal(workflow.dashboard().missions.find((item) => item.id === id).review, null);
  assert.equal(workflow.get(id).reviews.at(-1).id, oldReview.id);
  assert.ok(fs.existsSync(path.join(v1Paths.design, "old-uncommitted.txt")));
  throwsStatus(() => workflow.decide(id, oldReview.id, { decision: "pass" }), 409, /评审已失效/);

  const duplicateOld = workflow.sendHumanMessage(mission.sessionId, { text: "old note", requestId: "old-note" });
  assert.equal(duplicateOld.messageId, oldNote.messageId);
  assert.equal(workflow.get(id).humanMessages.length, 1);
  const newNote = workflow.sendHumanMessage(mission.sessionId, { text: "v2 note", requestId: "v2-note" });
  assert.notEqual(newNote.messageId, oldNote.messageId);
  assert.equal(workflow.get(id).humanMessages.length, 2);

  mission = await waitFor(fix, id, (item) => item.requirementRevision === 2 && item.status === "待方案评审");
  const v2 = seen.find((entry) => entry.context.requirementRevision === 2);
  assert.ok(v2);
  assert.equal(v2.context.requirement, "New requirement");
  assert.equal(v2.context.criteria, "New criteria");
  assert.deepEqual(v2.context.humanMessages.map((entry) => entry.text), ["v2 note"]);
  assert.notEqual(v2.tree, v1Paths.design);
  assert.notEqual(v2.cwd, seen[0].cwd);
  assert.ok(fs.existsSync(path.join(v1Paths.design, "old-uncommitted.txt")));
  const newReview = workflow.get(id).reviews.at(-1);
  assert.notEqual(newReview.id, oldReview.id);
  assert.equal(newReview.revision, 2);
  assert.equal(newReview.decision, null);
  throwsStatus(() => workflow.report(runIds[0], {
    requestId: "late-design", action: "design", summary: "late", markdown: "# Late",
  }), 403, /凭证无效/);
  assert.ok(fix.events.some((entry) => entry.text?.includes("第 2 版")
    && entry.text.includes("New requirement") && entry.text.includes("New criteria")));
});

test("queued republish keeps prerequisites and waits before creating a new worktree", async (t) => {
  const log = [];
  const base = autoRunner(log);
  const fix = environment(t, async (workflow, task) => {
    const context = workflow.info(task.runId);
    log.push({
      id: task.missionId, stage: context.stage, requirement: context.requirement,
      requirementRevision: context.requirementRevision,
    });
    return base(workflow, task);
  });
  const workflow = fix.workflow();
  const dependency = fix.publish({ title: "Prerequisite" });
  workflow.pause(dependency.id);
  const waiting = fix.publish({
    title: "Dependent", requirement: "Old waiting requirement", criteria: "Old waiting criteria",
    dependencyIds: [dependency.id],
  });
  const republished = workflow.republish(waiting.id, {
    requirement: "New waiting requirement", criteria: "New waiting criteria", expectedRevision: 1,
  });
  assert.equal(republished.id, waiting.id);
  assert.equal(republished.requirementRevision, 2);
  assert.deepEqual(republished.dependencyIds, [dependency.id]);
  assert.equal(republished.sessionId, null);
  workflow.scan();
  await delay(20);
  let current = workflow.get(waiting.id);
  assert.equal(current.execution, "queued");
  assert.equal(current.sessionId, null);
  assert.equal(current.attempts, 0);
  assert.equal(fs.existsSync(current.paths.design), false);
  throwsStatus(() => workflow.republish(waiting.id, {
    requirement: "Another", criteria: "Another criteria", expectedRevision: 1,
  }), 409, /版本/);

  workflow.retry(dependency.id);
  await finishMission(fix, dependency.id);
  current = await waitFor(fix, waiting.id, (item) => item.status === "待方案评审");
  assert.equal(current.requirementRevision, 2);
  assert.ok(current.dependencies.every((entry) => entry.execution === "done"));
  assert.ok(log.some((entry) => entry.id === waiting.id && entry.stage === "design"
    && entry.requirement === "New waiting requirement" && entry.requirementRevision === 2));
});

test("republish waits for paused active role slot and rejects its stale report", async (t) => {
  let releaseRun;
  const gate = new Promise((resolve) => { releaseRun = resolve; });
  const seen = [];
  const runIds = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    seen.push({ context, tree: task.tree, cwd: task.cwd });
    runIds.push(task.runId);
    if (context.requirementRevision === 1) {
      await gate;
      return {};
    }
    if (context.stage === "design") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "design", summary: "v2 plan", markdown: "# V2",
      });
      return { sessionId: "se-v2" };
    }
    throw new Error("unexpected stage " + context.stage);
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  await waitFor(fix, id, (item) => item.execution === "running");
  assert.equal(seen.length, 1);
  const v1Paths = { ...workflow.get(id).paths };
  fs.writeFileSync(path.join(v1Paths.design, "paused-dirty.txt"), "dirty v1\n");
  workflow.pause(id);
  assert.equal(workflow.get(id).execution, "paused");
  assert.ok(rawMission().active);
  throwsStatus(() => workflow.republish(id, {
    requirement: "New paused requirement", criteria: "New paused criteria", expectedRevision: 1,
  }), 409, /角色仍在运行|收尾/);
  releaseRun();
  for (let index = 0; index < 200; index++) {
    workflow.scan();
    if (!rawMission().active) break;
    await delay(25);
  }
  assert.equal(rawMission().active, null);
  assert.equal(workflow.get(id).execution, "paused");
  throwsStatus(() => workflow.report(runIds[0], {
    requestId: "late-paused", action: "design", summary: "late", markdown: "# Late",
  }), 403, /凭证无效/);
  const republished = workflow.republish(id, {
    requirement: "New paused requirement", criteria: "New paused criteria", expectedRevision: 1,
  });
  assert.equal(republished.id, id);
  assert.equal(republished.requirementRevision, 2);
  assert.equal(republished.execution, "queued");
  assert.equal(republished.stage, "design");
  assert.notEqual(republished.paths.design, v1Paths.design);
  assert.ok(fs.existsSync(path.join(v1Paths.design, "paused-dirty.txt")));
  const mission = await waitFor(fix, id, (item) => item.requirementRevision === 2 && item.status === "待方案评审");
  assert.equal(mission.requirement, "New paused requirement");
  const v2 = seen.find((entry) => entry.context.requirementRevision === 2);
  assert.ok(v2);
  assert.equal(v2.context.criteria, "New paused criteria");
  assert.notEqual(v2.tree, v1Paths.design);
  assert.notEqual(v2.cwd, seen[0].cwd);
  assert.equal(fs.readFileSync(path.join(v1Paths.design, "paused-dirty.txt"), "utf8"), "dirty v1\n");
});

test("republish isolates feature branches and keeps old review artifacts through dirty cleanup retry", async (t) => {
  const stages = [];
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    stages.push({
      stage: context.stage, revision: context.requirementRevision, tree: task.tree, cwd: task.cwd,
      feature: context.feature, requirement: context.requirement,
    });
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action, action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Plan v" + context.requirementRevision });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done v" + context.requirementRevision + "\n");
      report("development", { tests: "passed" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "v" + context.requirementRevision]);
      report("commit");
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return { sessionId: context.stage + "-v" + context.requirementRevision };
  });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  const waitInactive = async () => {
    for (let index = 0; index < 300; index++) {
      workflow.scan();
      if (!rawMission().active) return;
      await delay(25);
    }
    assert.fail("role did not finish");
  };
  let mission = await waitFor(fix, id, (item) => item.status === "待方案评审");
  const v1DesignReview = mission.reviews.at(-1);
  workflow.decide(id, v1DesignReview.id, { decision: "pass" });
  mission = await waitFor(fix, id, (item) => item.status === "完成待铲屎官验收");
  await waitInactive();
  mission = workflow.get(id);
  const v1Paths = { ...mission.paths };
  const v1Final = mission.reviews.at(-1);
  assert.equal(v1Final.revision, 1);
  assert.ok(mission.candidate?.tree);
  assert.ok(mission.acceptanceTrees.length > 0);
  assert.ok(git(fix.repository, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n")
    .includes(v1Paths.feature));
  assert.ok(git(fix.repository, ["rev-parse", "--verify", "refs/ai-agent-missions/" + id]));
  fs.writeFileSync(path.join(v1Paths.development, "old-untracked.txt"), "old dirty\n");
  assert.match(workflow.diff(id, v1Final.id), /done v1/);
  assert.deepEqual(workflow.snapshot(id, v1Final.id), ["app/example.js"]);

  const republished = workflow.republish(id, {
    requirement: "Second requirement", criteria: "Second criteria", expectedRevision: 1,
  });
  assert.equal(republished.id, id);
  assert.equal(republished.requirementRevision, 2);
  assert.equal(republished.approvedDesign, undefined);
  assert.equal(republished.candidate, undefined);
  assert.equal(republished.deliveredHead, undefined);
  assert.equal(republished.acceptanceNote, undefined);
  assert.deepEqual(republished.acceptanceTrees, []);
  assert.deepEqual(rawMission().contexts, {});
  const archived = republished.requirementHistory[0];
  assert.equal(archived.revision, 1);
  assert.ok(archived.acceptanceTrees.length > 0);
  assert.equal(archived.paths.feature, v1Paths.feature);
  const oldFinal = republished.reviews.find((review) => review.id === v1Final.id);
  assert.equal(oldFinal.superseded, true);
  assert.equal(oldFinal.revision, 1);
  assert.match(workflow.diff(id, v1Final.id), /done v1/);
  assert.equal(workflow.snapshot(id, v1Final.id, "app/example.js"), "done v1\n");

  mission = await waitFor(fix, id, (item) => item.requirementRevision === 2 && item.status === "待方案评审");
  const v2Design = mission.reviews.at(-1);
  assert.equal(v2Design.revision, 2);
  assert.match(v2Design.markdown, /Plan v2/);
  workflow.decide(id, v2Design.id, { decision: "pass" });
  mission = await waitFor(fix, id, (item) =>
    item.requirementRevision === 2 && item.status === "完成待铲屎官验收");
  await waitInactive();
  mission = workflow.get(id);
  const v2Paths = { ...mission.paths };
  assert.notEqual(v2Paths.feature, v1Paths.feature);
  assert.match(v2Paths.feature, /-v2$/);
  assert.notEqual(v2Paths.development, v1Paths.development);
  const v2Development = stages.find((entry) => entry.revision === 2 && entry.stage === "development");
  const v1Development = stages.find((entry) => entry.revision === 1 && entry.stage === "development");
  assert.ok(v2Development && v1Development);
  assert.notEqual(v2Development.tree, v1Development.tree);
  assert.notEqual(v2Development.cwd, v1Development.cwd);
  assert.equal(v2Development.feature, v2Paths.feature);
  assert.equal(v2Development.requirement, "Second requirement");
  assert.equal(fs.readFileSync(path.join(v1Paths.development, "old-untracked.txt"), "utf8"), "old dirty\n");

  const v2Final = mission.reviews.at(-1);
  workflow.decide(id, v2Final.id, { decision: "pass" });
  mission = await waitFor(fix, id, (item) => item.execution === "done" && item.cleanup === "清理待处理");
  assert.match(mission.cleanupError, /未提交|未跟踪/);
  assert.ok(fs.existsSync(path.join(v1Paths.development, "old-untracked.txt")));
  fs.rmSync(path.join(v1Paths.development, "old-untracked.txt"));
  workflow.retryCleanup(id);
  mission = await waitFor(fix, id, (item) => item.cleanup === "已清理");
  const allTrees = [
    v1Paths.design, v1Paths.development, v1Paths.integration,
    v2Paths.design, v2Paths.development, v2Paths.integration,
    ...archived.acceptanceTrees, ...mission.acceptanceTrees,
  ];
  for (const tree of allTrees) assert.equal(fs.existsSync(tree), false, tree);
  assert.match(workflow.diff(id, v1Final.id), /done v1/);
  assert.equal(workflow.snapshot(id, v1Final.id, "app/example.js"), "done v1\n");
  assert.match(git(fix.repository, ["show", "delivery:app/example.js"]), /done v2/);
});

test("legacy mission rows load as requirement revision 1 and can be republished", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-legacy-republish-"));
  const repository = path.join(tmp, "repository");
  fs.mkdirSync(repository);
  fs.writeFileSync(path.join(repository, "example.js"), "base\n");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Legacy test"]);
  git(repository, ["config", "user.email", "legacy@example.test"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "base"]);
  const storage = path.join(tmp, "missions.sqlite");
  const setup = () => createMissionWorkflow({
    storage,
    getRole: (id) => ["se", "dev"].includes(id) ? { id, name: id, cli: "test" } : undefined,
    openSession: () => {}, postEvent: () => {}, runRole: async () => ({}),
  });
  let workflow = setup();
  t.after(() => {
    try { workflow?.close(); } catch {}
    fs.rmSync(tmp, { force: true, recursive: true });
  });
  workflow.setSettings({ architect: "se", developer: "dev" });
  const published = workflow.publish({
    title: "Legacy", requirement: "Old requirement", criteria: "Old criteria",
    directory: repository, branch: "main",
  });
  const id = published.id;
  workflow.close();
  workflow = null;
  const db = new DatabaseSync(storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
  const legacy = JSON.parse(row.data);
  delete legacy.requirementRevision;
  delete legacy.requirementHistory;
  delete legacy.followUpMissionId;
  delete legacy.previousMissionId;
  legacy.outbox = [];
  legacy.execution = "review";
  legacy.status = "待方案评审";
  legacy.reviews = [{
    id: "legacy-review", kind: "design", roleId: "se", markdown: "# Legacy plan",
    summary: "Legacy", createdAt: 1, decision: null,
  }];
  db.prepare("UPDATE mission SET data = ? WHERE id = ?").run(JSON.stringify(legacy), id);
  db.close();
  workflow = setup();
  const loaded = workflow.get(id);
  assert.equal(loaded.requirementRevision, 1);
  assert.deepEqual(loaded.requirementHistory, []);
  assert.equal(loaded.reviews[0].revision, 1);
  assert.equal(loaded.canRepublish, true);
  const dashboardEntry = workflow.dashboard().missions.find((item) => item.id === id);
  assert.equal(dashboardEntry.requirementRevision, 1);
  assert.equal(dashboardEntry.review.id, "legacy-review");
  const republished = workflow.republish(id, {
    requirement: "Updated requirement", criteria: "Updated criteria", expectedRevision: 1,
  });
  assert.equal(republished.requirementRevision, 2);
  assert.equal(republished.requirement, "Updated requirement");
  assert.equal(republished.requirementHistory[0].revision, 1);
  assert.equal(republished.reviews[0].superseded, true);
});

test("completed mission publishes one linked follow-up and preserves downstream dependencies", async (t) => {
  const log = [];
  const base = autoRunner(log);
  const fix = environment(t, async (workflow, task) => {
    const context = workflow.info(task.runId);
    log.push({
      id: task.missionId, stage: context.stage, title: context.title, number: context.number,
      requirement: context.requirement, requirementRevision: context.requirementRevision,
    });
    return base(workflow, task);
  });
  const workflow = fix.workflow();
  const original = fix.publish({
    title: "Follow source", requirement: "Original requirement", criteria: "Original criteria",
  });
  const downstream = fix.publish({
    title: "Downstream", requirement: "Downstream requirement", criteria: "Downstream criteria",
    dependencyIds: [original.id],
  });
  const originalDone = await finishMission(fix, original.id);
  assert.equal(originalDone.execution, "done");
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(original.id);
    db.close();
    return JSON.parse(row.data);
  };
  for (let index = 0; index < 200; index++) {
    workflow.scan();
    if (!rawMission().active) break;
    await delay(25);
  }
  assert.equal(rawMission().active, null);
  assert.match(git(fix.repository, ["show", "delivery:example.js"]), /done/);

  const follow = workflow.republish(original.id, {
    requirement: "Follow-up requirement", criteria: "Follow-up criteria", expectedRevision: 1,
  });
  assert.notEqual(follow.id, original.id);
  assert.equal(follow.number, 3);
  assert.equal(follow.previousMissionId, original.id);
  assert.equal(follow.followUpMissionId, null);
  assert.equal(follow.requirementRevision, 1);
  assert.equal(follow.requirement, "Follow-up requirement");
  assert.equal(follow.criteria, "Follow-up criteria");
  assert.equal(follow.title, original.title);
  assert.equal(follow.repo.branch, original.repo.branch);
  assert.deepEqual(follow.roles, original.roles);
  assert.deepEqual(follow.dependencyIds, original.dependencyIds);
  assert.equal(follow.skipHumanReview, original.skipHumanReview);
  const source = workflow.get(original.id);
  assert.equal(source.followUpMissionId, follow.id);
  assert.equal(source.execution, "done");
  assert.equal(source.status, "已完成");
  assert.equal(source.mergedHead, originalDone.mergedHead);
  assert.equal(source.requirement, "Original requirement");
  assert.equal(source.requirementRevision, 1);
  assert.equal(source.canRepublish, false);
  assert.match(source.republishBlockedReason, /后续 Mission/);
  const dashboard = workflow.dashboard();
  assert.equal(dashboard.missions.find((item) => item.id === original.id).followUpMissionId, follow.id);
  assert.equal(dashboard.missions.find((item) => item.id === follow.id).previousMissionId, original.id);
  throwsStatus(() => workflow.republish(original.id, {
    requirement: "Another requirement", criteria: "Another criteria", expectedRevision: 1,
  }), 409, /后续 Mission/);
  throwsStatus(() => workflow.republish(original.id, {
    requirement: "Follow-up requirement", criteria: "Follow-up criteria", expectedRevision: 1,
  }), 409, /后续 Mission/);
  assert.equal(workflow.dashboard().missions.filter((item) => item.previousMissionId === original.id).length, 1);

  const downstreamDone = await finishMission(fix, downstream.id);
  assert.equal(downstreamDone.execution, "done");
  assert.deepEqual(downstreamDone.dependencyIds, [original.id]);
  assert.ok(downstreamDone.dependencies.every((entry) => entry.execution === "done"));
  assert.equal(workflow.get(original.id).execution, "done");
  const followDone = await finishMission(fix, follow.id);
  assert.equal(followDone.execution, "done");
  assert.ok(log.some((entry) => entry.id === follow.id && entry.stage === "design"
    && entry.requirement === "Follow-up requirement" && entry.requirementRevision === 1));
  assert.match(git(fix.repository, ["show", "delivery:example.js"]), /done/);
});

test("republish during incomplete merge confirms target already merged before follow-up", async (t) => {
  let releaseMerge;
  const mergeGate = new Promise((resolve) => { releaseMerge = resolve; });
  let mergeTask = null;
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    if (context.stage === "design") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "design", summary: "plan", markdown: "# Plan",
      });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done merged\n");
      workflow.report(task.runId, {
        requestId: task.runId, action: "development", summary: "dev", tests: "ok",
      });
    } else if (context.stage === "acceptance") {
      workflow.report(task.runId, {
        requestId: task.runId, action: "acceptance", summary: "ok", decision: "pass",
      });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "impl"]);
      workflow.report(task.runId, { requestId: task.runId, action: "commit", summary: "commit" });
    } else if (context.stage === "merge") {
      mergeTask = task;
      await mergeGate;
      return {};
    }
    return { sessionId: context.stage };
  }, { publish: { skipHumanReview: true } });
  const id = fix.mission.id;
  const workflow = fix.workflow();
  const rawMission = () => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  await waitFor(fix, id, (item) => item.stage === "merge" && item.execution === "running");
  assert.ok(mergeTask);
  const before = workflow.get(id);
  assert.ok(before.approvedHead);
  git(fix.repository, ["update-ref", "refs/heads/delivery", before.approvedHead]);
  workflow.pause(id);
  assert.equal(workflow.get(id).execution, "paused");
  releaseMerge();
  for (let index = 0; index < 200; index++) {
    workflow.scan();
    if (!rawMission().active) break;
    await delay(25);
  }
  assert.equal(rawMission().active, null);
  assert.equal(workflow.get(id).stage, "merge");

  const missionGit = require("../lib/mission-git");
  const originalIncludes = missionGit.includes;
  const historyBeforeFailure = workflow.get(id).history.length;
  missionGit.includes = () => { throw new Error("git ancestry unavailable"); };
  try {
    throwsStatus(() => workflow.republish(id, {
      requirement: "Merged follow-up", criteria: "Merged criteria", expectedRevision: 1,
    }), 409, /合并状态/);
  } finally {
    missionGit.includes = originalIncludes;
  }
  const untouched = workflow.get(id);
  assert.equal(untouched.requirementRevision, 1);
  assert.equal(untouched.requirement, "Change example.js");
  assert.equal(untouched.criteria, "File contains done");
  assert.equal(untouched.stage, "merge");
  assert.equal(untouched.execution, "paused");
  assert.equal(untouched.approvedHead, before.approvedHead);
  assert.equal(untouched.followUpMissionId, null);
  assert.equal(untouched.history.length, historyBeforeFailure);
  assert.equal(rawMission().mergedHead, undefined);

  const follow = workflow.republish(id, {
    requirement: "Merged follow-up", criteria: "Merged criteria", expectedRevision: 1,
  });
  assert.notEqual(follow.id, id);
  assert.equal(follow.previousMissionId, id);
  assert.equal(follow.requirement, "Merged follow-up");
  assert.equal(follow.repo.base, before.approvedHead);
  const source = workflow.get(id);
  assert.equal(source.execution, "done");
  assert.equal(source.status, "已完成");
  assert.equal(source.mergedHead, before.approvedHead);
  assert.equal(source.followUpMissionId, follow.id);
  assert.equal(source.cleanup, "待清理");
});

test("republish rejects repository identity changes on unfinished and follow-up paths", async (t) => {
  const fix = fixture(t, async (workflow, task) => {
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action, action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Plan\n\n" + context.requirement });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done " + context.requirement + "\n");
      report("development", { tests: "ok" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "impl " + context.title]);
      report("commit");
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return { sessionId: context.stage };
  });
  const workflow = fix.workflow();
  const completed = await finishMission(fix, fix.mission.id);
  assert.equal(completed.execution, "done");
  const completedFinal = workflow.get(completed.id).reviews.filter((review) => review.kind === "final").at(-1);
  assert.ok(completedFinal);
  assert.match(workflow.diff(completed.id, completedFinal.id), /done Change example\.js/);
  assert.equal(workflow.snapshot(completed.id, completedFinal.id, "app/example.js"), "done Change example.js\n");

  const subdir = path.join(fix.repository, "app");
  const unfinished = workflow.publish({
    title: "Unfinished repo", requirement: "Unfinished old requirement",
    criteria: "Unfinished old criteria", directory: subdir, branch: "delivery",
  });
  await waitFor(fix, unfinished.id, (item) => item.status === "待方案评审");
  const rawMission = (id) => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  for (let index = 0; index < 200; index++) {
    workflow.scan();
    if (!rawMission(unfinished.id).active) break;
    await delay(25);
  }
  assert.equal(rawMission(unfinished.id).active, null);
  const unfinishedBefore = workflow.get(unfinished.id);
  const oldReviewId = unfinishedBefore.reviews.at(-1).id;
  const missionCountBefore = workflow.dashboard().missions.length;

  git(subdir, ["init", "-b", "delivery"]);
  git(subdir, ["config", "user.name", "Nested test"]);
  git(subdir, ["config", "user.email", "nested@example.test"]);
  fs.writeFileSync(path.join(subdir, "nested.txt"), "nested repo\n");
  git(subdir, ["add", "."]);
  git(subdir, ["commit", "-m", "nested base"]);

  throwsStatus(() => workflow.republish(unfinished.id, {
    requirement: "Unfinished new requirement", criteria: "Unfinished new criteria", expectedRevision: 1,
  }), 409, /仓库/);
  const unfinishedAfter = workflow.get(unfinished.id);
  assert.equal(unfinishedAfter.requirementRevision, 1);
  assert.equal(unfinishedAfter.requirement, "Unfinished old requirement");
  assert.equal(unfinishedAfter.criteria, "Unfinished old criteria");
  assert.deepEqual(unfinishedAfter.repo, unfinishedBefore.repo);
  assert.deepEqual(unfinishedAfter.paths, unfinishedBefore.paths);
  assert.equal(unfinishedAfter.stage, "design");
  assert.equal(unfinishedAfter.execution, "review");
  assert.equal(unfinishedAfter.reviews.at(-1).id, oldReviewId);
  assert.equal(unfinishedAfter.reviews.at(-1).superseded, undefined);
  assert.equal(unfinishedAfter.history.length, unfinishedBefore.history.length);

  throwsStatus(() => workflow.republish(completed.id, {
    requirement: "Follow-up new requirement", criteria: "Follow-up new criteria", expectedRevision: 1,
  }), 409, /仓库/);
  const completedAfter = workflow.get(completed.id);
  assert.equal(completedAfter.requirementRevision, 1);
  assert.equal(completedAfter.requirement, "Change example.js");
  assert.equal(completedAfter.followUpMissionId, null);
  assert.deepEqual(completedAfter.repo, completed.repo);
  assert.equal(workflow.dashboard().missions.length, missionCountBefore);
  assert.match(workflow.diff(completed.id, completedFinal.id), /done Change example\.js/);
  assert.equal(workflow.snapshot(completed.id, completedFinal.id, "app/example.js"), "done Change example.js\n");
});

test("first dispatch after republish or follow-up rejects repository identity change", async (t) => {
  const started = [];
  const fix = fixture(t, async (workflow, task) => {
    started.push(task.missionId);
    task.onSpawn(0, false);
    const context = workflow.info(task.runId);
    const report = (action, fields = {}) => workflow.report(task.runId, {
      requestId: task.runId + ":" + action, action, summary: action, ...fields,
    });
    if (context.stage === "design") {
      report("design", { markdown: "# Plan\n\n" + context.requirement });
    } else if (context.stage === "development") {
      fs.writeFileSync(path.join(task.cwd, "example.js"), "done " + context.requirement + "\n");
      report("development", { tests: "ok" });
    } else if (context.stage === "acceptance") {
      report("acceptance", { decision: "pass" });
    } else if (context.stage === "commit") {
      git(task.tree, ["add", "-A"]);
      git(task.tree, ["commit", "-m", "impl " + context.title]);
      report("commit");
    } else if (context.stage === "merge") {
      git(task.tree, ["merge", "--no-ff", "--no-edit", context.approvedHead]);
      report("merge");
    }
    return { sessionId: context.stage };
  });
  const workflow = fix.workflow();
  const completed = await finishMission(fix, fix.mission.id);
  assert.equal(completed.execution, "done");
  const rawMission = (id) => {
    const db = new DatabaseSync(fix.storage);
    const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
    db.close();
    return JSON.parse(row.data);
  };
  for (let index = 0; index < 200; index++) {
    workflow.scan();
    if (!rawMission(completed.id).active) break;
    await delay(25);
  }
  assert.equal(rawMission(completed.id).active, null);

  const subdir = path.join(fix.repository, "app");
  const queued = workflow.publish({
    title: "Queued republish target", requirement: "Old queued requirement",
    criteria: "Old queued criteria", directory: subdir, branch: "delivery",
  });
  const queuedRepublished = workflow.republish(queued.id, {
    requirement: "New queued requirement", criteria: "New queued criteria", expectedRevision: 1,
  });
  assert.equal(queuedRepublished.sessionId, null);
  assert.equal(queuedRepublished.requirementRevision, 2);
  const follow = workflow.republish(completed.id, {
    requirement: "Follow requirement", criteria: "Follow criteria", expectedRevision: 1,
  });
  assert.equal(follow.sessionId, null);
  const queuedBefore = {
    repo: queuedRepublished.repo, paths: queuedRepublished.paths, historyLength: queuedRepublished.history.length,
  };
  const followBefore = { repo: follow.repo, paths: follow.paths, historyLength: follow.history.length };
  const startedBefore = started.length;

  git(subdir, ["init", "-b", "delivery"]);
  git(subdir, ["config", "user.name", "Nested dispatch test"]);
  git(subdir, ["config", "user.email", "nested-dispatch@example.test"]);
  fs.writeFileSync(path.join(subdir, "nested.txt"), "nested repo\n");
  git(subdir, ["add", "."]);
  git(subdir, ["commit", "-m", "nested base"]);

  workflow.scan();
  await delay(20);
  assert.equal(started.length, startedBefore);
  assert.ok(!started.includes(queued.id));
  assert.ok(!started.includes(follow.id));
  for (const [id, before, revision] of [
    [queued.id, queuedBefore, 2],
    [follow.id, followBefore, 1],
  ]) {
    const mission = workflow.get(id);
    assert.equal(mission.sessionId, null);
    assert.deepEqual(mission.repo, before.repo);
    assert.deepEqual(mission.paths, before.paths);
    assert.equal(mission.requirementRevision, revision);
    assert.equal(mission.execution, "blocked");
    assert.match(mission.error, /仓库/);
    assert.equal(mission.attempts, 0);
    assert.equal(fs.existsSync(mission.paths.design), false);
    assert.equal(mission.history.length, before.historyLength + 1);
  }
});

test("codexThreadId distinguishes ordinary sessions, missions without threads and other CLIs", (t) => {
  const fix = fixture(t, async () => ({}));
  const id = fix.mission.id;
  const db = new DatabaseSync(fix.storage);
  const row = db.prepare("SELECT data FROM mission WHERE id = ?").get(id);
  const data = JSON.parse(row.data);
  data.sessionId = "mission-session";
  data.contexts = {
    codexRole: { key: "codex:/worktree", id: "codex-thread" },
    claudeRole: { key: "claude:/worktree", id: "claude-thread" },
    legacyRole: { id: "legacy-thread" },
  };
  db.prepare("UPDATE mission SET session_id = ?, data = ? WHERE id = ?")
    .run("mission-session", JSON.stringify(data), id);
  db.close();
  const workflow = fix.reload();
  assert.equal(workflow.codexThreadId("ordinary-session", "codexRole"), undefined);
  assert.equal(workflow.codexThreadId("", "codexRole"), undefined);
  assert.equal(workflow.codexThreadId("mission-session", "codexRole"), "codex-thread");
  assert.equal(workflow.codexThreadId("mission-session", "legacyRole"), "legacy-thread");
  assert.equal(workflow.codexThreadId("mission-session", "claudeRole"), null);
  assert.equal(workflow.codexThreadId("mission-session", "missingRole"), null);
});
