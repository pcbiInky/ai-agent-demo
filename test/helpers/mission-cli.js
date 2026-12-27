"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { randomUUID } = require("node:crypto");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { git } = require("../../lib/mission-git");

function runAppServer() {
  if (process.env.MISSION_CLI_APP_SERVER_STARTED_FILE) {
    fs.writeFileSync(process.env.MISSION_CLI_APP_SERVER_STARTED_FILE, String(process.pid));
  }
  const delayMs = Number(process.env.MISSION_CLI_APP_SERVER_DELAY_MS) || 0;
  const rl = readline.createInterface({ input: process.stdin });
  const respondRateLimits = (id) => process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: {
      rateLimits: {
        primary: { usedPercent: 25, resetsAt: 1800000000 },
        secondary: { usedPercent: 50, resetsAt: 1803600000 },
      },
    },
  }) + "\n");
  rl.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === undefined) return;
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n");
      return;
    }
    if (message.method === "account/rateLimits/read") {
      if (delayMs > 0) setTimeout(() => respondRateLimits(message.id), delayMs);
      else respondRateLimits(message.id);
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n");
  });
  rl.on("close", () => process.exit(0));
}

function writeCodexRollout(threadId, stage) {
  const codexHome = process.env.CODEX_HOME;
  if (!codexHome) return;
  const usage = stage === "design"
    ? { contextTokens: 1200, totalTokens: 3000 }
    : { contextTokens: 3400, totalTokens: 9000 };
  const directory = path.join(codexHome, "sessions", "2026", "01", "01");
  fs.mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const entry = {
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: usage.contextTokens },
        total_token_usage: { total_tokens: usage.totalTokens },
        model_context_window: 200000,
      },
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(entry) + "\n");
}

async function main() {
  if (!process.env.PERMISSION_MISSION_RUN) throw new Error("Mission 的 MCP 执行凭证缺失");
  const args = process.argv.slice(2);
  const resumedThreadId = args[0] === "exec" && args[1] === "resume" ? args[3] : null;
  const client = new Client({ name: "mission-fixture", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "../../permission-server.js")],
    env: { ...process.env },
  });
  try {
    await client.connect(transport);
    async function tool(name, args) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result;
    }
    const info = JSON.parse((await tool("MissionGet", {})).content[0].text);
    assert.equal(fs.realpathSync(info.directory), fs.realpathSync(process.cwd()));
    const result = { action: info.stage, summary: "Fixture " + info.stage, requestId: randomUUID() };
    switch (info.stage) {
      case "design":
        result.markdown = "# Fixture plan";
        break;
      case "development":
        fs.writeFileSync(path.join(process.cwd(), "tracked.txt"), "delivered\n");
        result.tests = "fixture";
        break;
      case "acceptance":
        assert.equal(fs.readFileSync("tracked.txt", "utf8"), "delivered\n");
        result.decision = "pass";
        break;
      case "commit":
        git(process.cwd(), ["add", "-A"]);
        git(process.cwd(), ["commit", "-m", "Fixture feature"]);
        break;
      case "merge":
        git(process.cwd(), ["merge", "--no-ff", "--no-edit", info.approvedHead]);
        break;
      default:
        throw new Error("Unexpected stage " + info.stage);
    }
    await tool("MissionUpdateStatus", result);
    await tool("SendMessage", { text: result.summary, atTargets: [] });
    const threadId = resumedThreadId || randomUUID();
    writeCodexRollout(threadId, info.stage);
    if (!resumedThreadId) {
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\n");
    }
  } finally {
    await client.close();
  }
}

if (process.argv[2] === "app-server") {
  runAppServer();
} else {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
