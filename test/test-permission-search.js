const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const projectRoot = path.resolve(__dirname, "..");

test("permission MCP searches Windows-style paths and registers no WebFetch tool", async (t) => {
  const directory = await fs.mkdtemp(path.join(projectRoot, ".permission-search-test-"));
  const nested = path.join(directory, "sub dir");
  const file = path.join(nested, "sample.js");
  const otherFile = path.join(directory, "sample.txt");

  t.after(async () => {
    await fs.rm(file, { force: true });
    await fs.rm(otherFile, { force: true });
    await fs.rmdir(nested).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    await fs.rmdir(directory);
  });

  await fs.mkdir(nested);
  await fs.writeFile(file, "header\r\nmatch   me\r\nmatch\tme\r\n-token\r\n");
  await fs.writeFile(otherFile, "match me\n");

  const approvals = http.createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ behavior: "allow" }));
  });
  await new Promise((resolve) => approvals.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "permission-search-test", version: "1.0.0" });

  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(projectRoot, "permission-server.js")],
      env: {
        ...process.env,
        PERMISSION_SERVER_HOST: "127.0.0.1",
        PERMISSION_SERVER_PORT: String(approvals.address().port),
        PERMISSION_WORKING_DIRECTORY: directory,
      },
      stderr: "pipe",
    }));

    async function runTool(name, args) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError ?? false, false, result.content[0]?.text);
      return result.content[0].text;
    }

    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name);
    assert.ok(names.includes("WebSearch"));
    assert.ok(!names.includes("WebFetch"));

    for (const pattern of ["*.js", "**/*.js", path.join("sub dir", "*.js")]) {
      assert.equal(await runTool("Glob", { pattern }), file);
    }
    assert.equal(await runTool("Glob", { pattern: "../*.js" }), "(未找到匹配文件)");

    const relativeFile = path.relative(directory, file);
    const pattern = "^match\\s+me$";
    assert.equal(await runTool("Grep", { path: relativeFile, pattern }), "2:match   me\n3:match\tme");
    assert.equal(await runTool("Grep", { path: file, pattern: "-token" }), "4:-token");
    assert.equal(await runTool("Grep", { pattern, glob: "*.js", output_mode: "files_with_matches" }), file);
    assert.equal(await runTool("Grep", { pattern, glob: "*.js", output_mode: "count" }), file + ":2");
    assert.equal(await runTool("Grep", { path: file, pattern: "no-match" }), "(未找到匹配)");
    const invalidRegex = await client.callTool({ name: "Grep", arguments: { path: file, pattern: "[" } });
    assert.equal(invalidRegex.isError, true);
  } finally {
    await client.close();
    await new Promise((resolve) => approvals.close(resolve));
  }
});
