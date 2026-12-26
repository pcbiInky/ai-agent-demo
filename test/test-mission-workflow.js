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
    log.push({ id: task.missionId, stage: task.context.stage, title: task.context.title });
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
  assert.deepEqual(child.dependencyIds, [root.id]);
  assert.deepEqual(child.dependencies, [{
    id: root.id, title: "Root mission", status: "待设计", execution: "queued",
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
  assert.deepEqual(restored.get(child.id).dependencies, [{
    id: root.id, title: "Root mission", status: "待设计", execution: "queued",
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
  assert.ok(log.some((entry) => entry.id === d1.id && entry.stage === "design"));
  assert.ok(log.some((entry) => entry.id === d2.id && entry.stage === "design"));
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
