"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { randomUUID } = require("node:crypto");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { git } = require("../../lib/mission-git");

function extractDiscussionPrompt() {
  const args = process.argv.slice(2);
  const prompt = args[args.length - 1] || "";
  const jsonStart = prompt.lastIndexOf("\n\n{\n");
  if (jsonStart >= 0) {
    try { return { prompt, context: JSON.parse(prompt.slice(jsonStart + 2)) }; } catch { /* ignore */ }
  }
  return { prompt, context: null };
}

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
  const discussionMode = process.env.PERMISSION_DISCUSSION === "1";
  if (discussionMode) {
    if (process.env.PERMISSION_MISSION_RUN || process.env.PERMISSION_MISSION_TREE) {
      throw new Error("讨论进程不应获得阶段凭证或 worktree");
    }
  } else if (!process.env.PERMISSION_MISSION_RUN) {
    throw new Error("Mission 的 MCP 执行凭证缺失");
  }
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
    if (discussionMode) {
      const listed = await client.listTools();
      assert.ok(listed.tools.some((item) => item.name === "SendMessage"), "讨论应提供 SendMessage");
      for (const forbidden of ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "MissionGet", "MissionUpdateStatus"]) {
        assert.ok(!listed.tools.some((item) => item.name === forbidden), `讨论不应提供 ${forbidden}`);
      }
      const { context } = extractDiscussionPrompt();
      if (!context || !context.message) throw new Error("讨论提示缺少问题上下文");
      if (/\[wait\]/.test(context.message.text || "")) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      const stageText = context.message.stage || "";
      const reasonText = context.message.blockedReason || "无阻塞";
      const prior = Array.isArray(context.recentQa)
        ? context.recentQa.slice(0, -1).map((entry) => entry.text).join("|")
        : "";
      const longReplyChars = Number(process.env.MISSION_FIXTURE_DISCUSSION_REPLY_CHARS) || 0;
      const reply = longReplyChars > 0
        ? "答".repeat(longReplyChars)
        : `讨论回复（${stageText}·${reasonText}）${prior ? `[含历史:${prior}]` : ""}：${context.message.text}`;
      await tool("SendMessage", { text: reply, atTargets: [] });
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: randomUUID() }) + "\n");
      return;
    }
    const info = JSON.parse((await tool("MissionGet", {})).content[0].text);
    assert.equal(fs.realpathSync(info.directory), fs.realpathSync(process.cwd()));
    const blockDir = process.env.MISSION_FIXTURE_BLOCK_ONCE_DIR;
    if (blockDir && info.id) {
      const marker = path.join(blockDir, "blocked-" + info.id);
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, "1");
        const summary = "Fixture blocked";
        await tool("MissionUpdateStatus", { action: "blocked", summary, requestId: randomUUID() });
        await tool("SendMessage", { text: summary, atTargets: [] });
        process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: randomUUID() }) + "\n");
        return;
      }
    }
    const result = { action: info.stage, summary: "Fixture " + info.stage, requestId: randomUUID() };
    switch (info.stage) {
      case "design": {
        const recent = Array.isArray(info.humanMessages) ? info.humanMessages.map((entry) => entry.text) : [];
        result.markdown = "# Fixture plan" + (recent.length ? "\n\n人工消息：" + recent.join(" | ") : "");
        break;
      }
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
