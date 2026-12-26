"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { git } = require("../../lib/mission-git");

async function main() {
  if (!process.env.PERMISSION_MISSION_RUN) throw new Error("Mission 的 MCP 执行凭证缺失");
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
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: randomUUID() }) + "\n");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
