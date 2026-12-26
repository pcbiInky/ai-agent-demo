"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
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
