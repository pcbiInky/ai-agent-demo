const { execFile } = require("node:child_process");
const { promises: fs } = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");

const runFile = promisify(execFile);

function normalizeGlob(pattern) {
  return process.platform === "win32" ? pattern.replaceAll("\\", "/") : pattern;
}

async function* walkFiles(directory, signal) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    signal.throwIfAborted();
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walkFiles(file, signal);
    else if (entry.isFile()) yield file;
  }
}

async function globFiles(directory, pattern) {
  const normalized = normalizeGlob(pattern);
  const matchRelativePath = normalized.includes("/");
  const matches = [];
  for await (const file of walkFiles(directory, AbortSignal.timeout(10_000))) {
    const candidate = matchRelativePath
      ? normalizeGlob(path.relative(directory, file))
      : path.basename(file);
    if (!path.matchesGlob(candidate, normalized)) continue;
    matches.push(file);
    if (matches.length === 200) break;
  }
  return matches.join("\n") || "(未找到匹配文件)";
}

function formatGrepResults(stdout) {
  return stdout.trimEnd().split(/\r?\n/, 500).join("\n") || "(未找到匹配)";
}

async function grepFiles(searchPath, pattern, globFilter, outputMode) {
  const args = ["--no-config", "--color", "never", "--crlf"];
  if (outputMode === "files_with_matches") args.push("--files-with-matches");
  else if (outputMode === "count") args.push("--count");
  else args.push("--no-heading", "--line-number");
  if (globFilter) args.push("--glob", normalizeGlob(globFilter));
  args.push("--", pattern, searchPath);

  try {
    const { stdout } = await runFile("rg", args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    return formatGrepResults(stdout);
  } catch (err) {
    if (err.code === 1) return "(未找到匹配)";
    if (err.code === "ENOENT") throw new Error("找不到 ripgrep (rg)，请确认它已加入 PATH");
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && err.stdout) {
      return formatGrepResults(err.stdout);
    }
    throw new Error(err.stderr?.trim() || err.message);
  }
}

module.exports = { globFiles, grepFiles };
