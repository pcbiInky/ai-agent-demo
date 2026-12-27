"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync, spawnSync } = require("node:child_process");

function git(cwd, args, extraEnv) {
  try {
    return execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  }
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function commit(cwd, ref) {
  return git(cwd, ["rev-parse", "--verify", ref + "^{commit}"]).trim();
}

function repository(directory) {
  if (typeof directory !== "string" || !directory.trim()) throw new Error("请选择目标代码目录");
  const resolved = fs.realpathSync(directory);
  const root = fs.realpathSync(git(resolved, ["rev-parse", "--show-toplevel"]).trim());
  const commonDir = fs.realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
  if (!isInside(root, resolved)) throw new Error("目标代码目录必须在 Git 仓库内");
  return { root, commonDir, directory: resolved, subdir: path.relative(root, resolved).split(path.sep).join("/") };
}

function branches(directory) {
  const repo = repository(directory);
  const names = git(repo.root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"])
    .trim().split("\n").filter(Boolean);
  const current = git(repo.root, ["branch", "--show-current"]).trim();
  return { root: repo.root, names, current };
}

function target(directory, branch) {
  const repo = repository(directory);
  if (typeof branch !== "string" || !branch || branch.startsWith("-")) throw new Error("请选择本地目标分支");
  const ref = "refs/heads/" + branch;
  git(repo.root, ["check-ref-format", ref]);
  const base = commit(repo.root, ref);
  if (repo.subdir && git(repo.root, ["cat-file", "-t", base + ":" + repo.subdir]).trim() !== "tree") {
    throw new Error("目标分支中找不到该代码目录");
  }
  return { ...repo, branch, ref, base };
}

function checkRepository(repo) {
  if (repository(repo.root).commonDir !== repo.commonDir) throw new Error("目标仓库已变更");
}

function worktrees(repo) {
  return git(repo.root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0")
    .filter(Boolean).map((entry) => {
      const fields = entry.split("\0");
      return { path: path.resolve(fields[0].slice(9)), branch: fields.find((field) => field.startsWith("branch "))?.slice(7) };
    });
}

function revisionSuffix(revision) {
  return Number.isInteger(revision) && revision > 1 ? "-v" + revision : "";
}

function missionPaths(repo, id, revision = 1) {
  const folder = path.join(repo.commonDir, "ai-agent-missions", id);
  const suffix = revisionSuffix(revision);
  return {
    design: path.join(folder, "design" + suffix),
    development: path.join(folder, "development" + suffix),
    integration: path.join(folder, "integration" + suffix),
    feature: "feature/mission-" + id + suffix,
  };
}

function ensureTree(repo, directory, base, branch) {
  checkRepository(repo);
  const expected = path.resolve(directory);
  const registered = worktrees(repo).find((item) => item.path === expected);
  if (registered) {
    if (!fs.existsSync(directory) || registered.branch !== (branch ? "refs/heads/" + branch : undefined)) {
      throw new Error("已登记的 Mission worktree 缺失或分支不匹配");
    }
    assertTree(repo, directory);
    return;
  }
  if (fs.existsSync(directory)) throw new Error("Mission worktree 路径已被占用");
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  if (!isInside(repo.commonDir, fs.realpathSync(path.dirname(directory)))) throw new Error("Mission worktree 路径无效");

  let args = ["--detach", directory, base];
  if (branch) {
    const ref = "refs/heads/" + branch;
    const exists = git(repo.root, ["for-each-ref", "--format=%(refname)", ref]).split("\n").includes(ref);
    if (exists) throw new Error("Mission feature 分支已存在，待核对 worktree");
    args = ["-b", branch, directory, base];
  }
  git(repo.root, ["worktree", "add", ...args]);
}

function assertTree(repo, directory) {
  const actual = repository(directory);
  if (actual.root !== path.resolve(directory) || actual.commonDir !== repo.commonDir) {
    throw new Error("Mission worktree 归属校验失败");
  }
}

function workDirectory(repo, tree) {
  assertTree(repo, tree);
  const directory = fs.realpathSync(path.join(tree, repo.subdir));
  if (!isInside(tree, directory) || !fs.statSync(directory).isDirectory()) throw new Error("Mission 代码目录不可用");
  return directory;
}

function checkDevelopment(repo, directory, feature) {
  assertTree(repo, directory);
  if (git(directory, ["symbolic-ref", "HEAD"]).trim() !== "refs/heads/" + feature) {
    throw new Error("Mission 开发 worktree 的 feature 分支已变更");
  }
}

function keepCandidate(repo, id, tree, revision = 1) {
  git(repo.root, ["update-ref", "refs/ai-agent-missions/" + id + revisionSuffix(revision), tree]);
}

function prepareAcceptance(repo, id, tree, parents, revision = 1) {
  const list = Array.isArray(parents) ? parents : [parents];
  const directory = path.join(
    repo.commonDir, "ai-agent-missions", id,
    "acceptance" + revisionSuffix(revision) + "-" + [tree, ...list].join("-"),
  );
  const snapshot = fs.existsSync(directory)
    ? commit(directory, "HEAD")
    : git(repo.root, [
      "-c", "user.name=Mission", "-c", "user.email=mission@localhost",
      "commit-tree", tree, ...list.flatMap((parent) => ["-p", parent]), "-m", "Mission acceptance snapshot",
    ]).trim();
  ensureTree(repo, directory, snapshot);
  const identity = git(directory, ["show", "-s", "--format=%T%n%P", "HEAD"]).trim();
  if (identity !== tree + "\n" + list.join(" ")) throw new Error("SE 验收快照与候选代码不匹配");
  return directory;
}

function designText(tree, input) {
  if (typeof input.markdown === "string" && input.markdown.trim()) return input.markdown.trim();
  if (typeof input.path !== "string" || !input.path) throw new Error("请提交方案 Markdown 或设计 worktree 内的文档路径");
  const requested = fs.realpathSync(path.resolve(tree, input.path));
  if (!isInside(tree, requested)) throw new Error("方案文件须位于设计 worktree 中");
  const candidate = fs.statSync(requested).isDirectory() ? path.join(requested, "README.md") : requested;
  const file = fs.realpathSync(candidate);
  if (!isInside(tree, file) || !fs.statSync(file).isFile() || fs.statSync(file).size > 512_000) {
    throw new Error("方案入口须为 worktree 内 512 KB 以内的文档");
  }
  return fs.readFileSync(file, "utf8").trim();
}

function candidateTree(repo, directory, base, feature) {
  assertTree(repo, directory);
  if (git(directory, ["symbolic-ref", "HEAD"]).trim() !== "refs/heads/" + feature || commit(directory, "HEAD") !== base) {
    throw new Error("请在指定 feature worktree 保留待提交代码，SE 通过后再提交");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mission-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, "index") };
    git(directory, ["read-tree", base], env);
    git(directory, ["add", "-A", "--", "."], env);
    return git(directory, ["write-tree"], env).trim();
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function verifiedCommit(repo, directory, { tree, base, parents, feature }) {
  assertTree(repo, directory);
  if (git(directory, ["symbolic-ref", "HEAD"]).trim() !== "refs/heads/" + feature) throw new Error("提交须在 Mission feature 分支");
  const head = commit(directory, "HEAD");
  const [actual, parent] = git(directory, ["show", "-s", "--format=%T%n%P", head]).trim().split("\n");
  const expected = (Array.isArray(parents) && parents.length ? parents : [base]).join(" ");
  if (actual !== tree || parent !== expected) throw new Error("提交内容或父提交与 SE 验收通过的候选不一致");
  return head;
}

function checkConflictDevelopment(repo, directory, { base, target, feature }) {
  assertTree(repo, directory);
  if (git(directory, ["symbolic-ref", "HEAD"]).trim() !== "refs/heads/" + feature) {
    throw new Error("Mission 开发 worktree 的 feature 分支已变更");
  }
  if (commit(directory, "HEAD") !== base) throw new Error("冲突合并须从记录的旧获批提交继续，SE 通过后再提交");
  let mergeHeadFile;
  try {
    mergeHeadFile = git(directory, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]).trim();
  } catch {
    throw new Error("当前 worktree 没有与冲突上下文对应的合并过程");
  }
  if (!mergeHeadFile || !fs.existsSync(mergeHeadFile)) throw new Error("当前 worktree 没有与冲突上下文对应的合并过程");
  const mergeHead = fs.readFileSync(mergeHeadFile, "utf8").trim();
  const parents = mergeHead ? mergeHead.split(/\r?\n/).map((line) => line.trim()) : [];
  if (parents.length !== 1 || parents[0] !== target) throw new Error("MERGE_HEAD 与记录的冲突目标提交不一致");
  if (git(directory, ["ls-files", "-u"]).trim()) throw new Error("仍存在未解决的冲突条目，请解决并暂存后再交付");
  return git(directory, ["write-tree"]).trim();
}

function diff(repo, base, head) {
  return git(repo.root, ["diff", "--no-ext-diff", "--no-textconv", "--binary", base, head, "--"]);
}

function snapshot(repo, head, file) {
  checkRepository(repo);
  const args = ["ls-tree", "-r", "--name-only", "-z", head, "--"];
  if (repo.subdir) args.push(repo.subdir + "/");
  const files = git(repo.root, args).split("\0").filter(Boolean);
  if (file === undefined) return files.slice(0, 3000);
  if (typeof file !== "string" || !files.includes(file)) throw new Error("归档中找不到该文件");
  const blob = head + ":" + file;
  if (git(repo.root, ["cat-file", "-t", blob]).trim() !== "blob" || Number(git(repo.root, ["cat-file", "-s", blob])) > 250_000) {
    throw new Error("该文件不支持文本预览");
  }
  const text = git(repo.root, ["show", blob]);
  if (text.includes("\0")) throw new Error("二进制文件不支持文本预览");
  return text;
}

function includes(repo, ancestor, head) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, head], { cwd: repo.root, timeout: 30_000 });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(result.error?.message || result.stderr?.toString().trim() || "无法验证 Git 引用");
}

function mergeTree(repo, base, head) {
  const result = spawnSync("git", ["merge-tree", "--write-tree", "-z", "--name-only", base, head], {
    cwd: repo.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stderr = (result.stderr || "").trim();
  if (result.error || result.status === null) throw new Error(stderr || result.error?.message || "git merge-tree 执行异常");
  const stdout = result.stdout || "";
  const fields = stdout.split("\0");
  const tree = fields[0] || "";
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) {
    throw new Error(stderr || "无法解析 git merge-tree 输出");
  }
  if (result.status === 0) return { clean: true, tree, conflicts: [] };
  if (result.status === 1) {
    const separator = fields.indexOf("", 1);
    if (separator === -1) throw new Error(stderr || "无法解析 git merge-tree 冲突输出");
    const conflicts = fields.slice(1, separator).filter(Boolean);
    let cursor = separator + 1;
    while (cursor < fields.length - 1) {
      const countText = fields[cursor];
      if (!/^\d+$/.test(countText)) throw new Error(stderr || "无法解析 git merge-tree 冲突输出");
      const count = Number(countText);
      const next = cursor + count + 3;
      if (next > fields.length - 1) throw new Error(stderr || "无法解析 git merge-tree 冲突输出");
      const type = fields[cursor + count + 1] || "";
      if (/^CONFLICT(?:\s|\(|$)/.test(type)) {
        for (let index = cursor + 1; index <= cursor + count; index++) {
          if (fields[index]) conflicts.push(fields[index]);
        }
      }
      cursor = next;
    }
    return { clean: false, tree, conflicts: [...new Set(conflicts)] };
  }
  throw new Error(stderr || `git merge-tree 退出码 ${result.status}`);
}

function checkTargetAvailable(repo) {
  if (worktrees(repo).some((item) => item.branch === repo.ref)) {
    throw new Error("目标分支已在其他工作树检出，请切离目标分支后重试");
  }
}

function prepareIntegration(repo, directory, base, head, previous) {
  checkTargetAvailable(repo);
  const current = commit(directory, "HEAD");
  if (current === base) return base;
  const parents = git(directory, ["show", "-s", "--format=%P", current]).trim();
  if (parents === base + " " + head) return base;
  const previousBase = typeof previous === "string" ? previous : previous?.base;
  const previousHead = typeof previous === "string" ? head : previous?.head;
  const matchesPrevious = previousBase && (
    current === previousBase || (previousHead && parents === previousBase + " " + previousHead)
  );
  if (!matchesPrevious || git(directory, ["status", "--porcelain", "--untracked-files=all"]).trim()) {
    throw new Error("集成 worktree 中有待核对的修改");
  }
  git(directory, ["switch", "--detach", base]);
  return base;
}

function finishMerge(repo, directory, { base, head, merge }) {
  assertTree(repo, directory);
  const [tree, parents] = git(directory, ["show", "-s", "--format=%T%n%P", merge]).trim().split("\n");
  const expected = mergeTree(repo, base, head);
  if (parents !== base + " " + head || !expected.clean || tree !== expected.tree) {
    throw new Error("合并结果与获批提交及目标基线不匹配");
  }
  checkTargetAvailable(repo);
  git(repo.root, ["update-ref", repo.ref, merge, base]);
  return merge;
}

function removeTree(repo, directory, branch) {
  checkRepository(repo);
  const registered = worktrees(repo).find((item) => item.path === directory);
  if (!registered && !fs.existsSync(directory)) return;
  if (!registered || registered.branch !== (branch ? "refs/heads/" + branch : undefined)) {
    throw new Error("无法确认待清理工作树归属");
  }
  assertTree(repo, directory);
  if (git(directory, ["status", "--porcelain", "--untracked-files=all", "--ignored"]).trim()) {
    throw new Error("worktree 有未提交或未跟踪文件");
  }
  git(repo.root, ["worktree", "remove", directory]);
}

module.exports = {
  git, branches, target, checkRepository, missionPaths, ensureTree, workDirectory, checkDevelopment, designText,
  candidateTree, keepCandidate, prepareAcceptance, verifiedCommit, checkConflictDevelopment,
  diff, snapshot, commit, includes, mergeTree, checkTargetAvailable, prepareIntegration, finishMerge, removeTree,
};
