"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mission-metrics-test-"));
const fakeCodex = path.join(temp, "fake-codex.js");
fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

if (process.argv[2] === "app-server") {
  if (process.env.FAKE_APPSERVER_MARKER) fs.writeFileSync(process.env.FAKE_APPSERVER_MARKER, "called");
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === undefined) return;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: message.method === "account/rateLimits/read" ? { rateLimits: null } : {},
    }) + "\\n");
  });
  rl.on("close", () => process.exit(0));
  return;
}

const args = process.argv.slice(2);
const resumedThreadId = args[0] === "exec" && args[1] === "resume" ? args[3] : null;
const mode = process.env.FAKE_CODEX_MODE || "zero";
const threadId = resumedThreadId || randomUUID();
const codexHome = process.env.CODEX_HOME;

function writeRollout(lines) {
  const directory = path.join(codexHome, "sessions", "2026", "01", "01");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "rollout-2026-01-01T00-00-00-" + threadId + ".jsonl"), lines);
}

function tokenCount(contextTokens, totalTokens, modelContextWindow) {
  return JSON.stringify({
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: contextTokens },
        total_token_usage: { total_tokens: totalTokens },
        model_context_window: modelContextWindow,
      },
    },
  }) + "\\n";
}

if (mode === "empty") writeRollout("");
if (mode === "malformed") writeRollout("{not json\\n");
if (mode === "zero") writeRollout(tokenCount(0, 0, 200000));
if (mode === "resume") writeRollout(tokenCount(4321, 6000, 100000));

if (mode !== "nothread" && !(mode === "resume" && resumedThreadId)) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\\n");
}
`, { mode: 0o700 });

const codexHome = path.join(temp, "codex-home");
fs.mkdirSync(codexHome, { recursive: true });
process.env.CODEX_HOME = codexHome;
process.env.CODEX_SQLITE_HOME = codexHome;
process.env.CODEX_CLI_COMMAND = fakeCodex;

const { invoke } = require("../invoke");

test("Mission Codex close metrics cover empty, zero and resumed threads without quota lookup", async (t) => {
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const appServerMarker = path.join(temp, "app-server-called");
  process.env.FAKE_APPSERVER_MARKER = appServerMarker;
  delete process.env.FAKE_CODEX_MODE;

  async function run(mode, sessionId) {
    process.env.FAKE_CODEX_MODE = mode;
    const events = [];
    const result = await invoke("codex", "hello", sessionId, {
      workingDirectory: temp,
      missionRun: { onSpawn() {} },
      onRuntimeEvent: (event) => events.push(event),
    });
    return { result, metrics: events.filter((event) => event.type === "metrics") };
  }

  const empty = await run("empty");
  assert.equal(empty.metrics.length, 0);
  const malformed = await run("malformed");
  assert.equal(malformed.metrics.length, 0);
  const noThread = await run("nothread");
  assert.equal(noThread.metrics.length, 0);

  const zero = await run("zero");
  assert.equal(zero.metrics.length, 1);
  assert.equal(zero.metrics[0].data.contextTokens, 0);
  assert.equal(zero.metrics[0].data.totalTokens, 0);
  assert.equal(zero.metrics[0].data.modelContextWindow, 200000);
  assert.ok(!Object.values(zero.metrics[0].data).includes(null));

  const resumed = await run("resume", "resume-thread");
  assert.equal(resumed.result.sessionId, "resume-thread");
  assert.equal(resumed.metrics.length, 1);
  assert.equal(resumed.metrics[0].data.contextTokens, 4321);
  assert.equal(resumed.metrics[0].data.totalTokens, 6000);
  assert.equal(resumed.metrics[0].data.modelContextWindow, 100000);
  assert.equal(fs.existsSync(appServerMarker), false, "Mission close path must not query rate limits");
});
