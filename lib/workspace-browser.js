/**
 * 工作目录浏览器：只读列出运行服务机器上的目录，供网页端「选择工作目录」使用。
 *
 * 允许浏览的范围由平台默认根目录或 WORKSPACE_BROWSER_ROOTS 决定。
 * 请求路径与解析符号链接后的真实路径都必须落在同一根目录内，
 * 因此根目录外部的符号链接既不会出现在列表里，也不能通过 path 参数直接访问。
 */
const fs = require("fs");
const path = require("path");

class WorkspaceBrowserError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "WorkspaceBrowserError";
    this.status = status;
  }
}

function normalizeForCompare(target) {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(target, root) {
  if (typeof target !== "string" || typeof root !== "string" || !target || !root) return false;
  const normTarget = normalizeForCompare(target);
  const normRoot = normalizeForCompare(root);
  const rel = path.relative(normRoot, normTarget);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSamePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

// 精确命中某个根时使用该根（显式切到嵌套子根）；否则选包含目标的最深根
function findMatchingRoot(roots, targetPath) {
  const exact = roots.find((root) => isSamePath(root.path, targetPath));
  if (exact) return exact;
  let best = null;
  for (const root of roots) {
    if (!isWithinRoot(targetPath, root.path)) continue;
    if (!best || normalizeForCompare(root.path).length > normalizeForCompare(best.path).length) {
      best = root;
    }
  }
  return best;
}

async function resolveAvailableRoot(root) {
  try {
    const realRoot = await fs.promises.realpath(root.path);
    const stat = await fs.promises.stat(realRoot);
    if (!stat.isDirectory()) return null;
    return { root, realRoot };
  } catch {
    return null;
  }
}

// 由服务端按平台路径分隔符生成面包屑，避免 Linux 目录名里的反斜杠被误拆成多级
function buildBreadcrumbs(root, current) {
  const crumbs = [{ name: root.name || root.path, path: root.path }];
  if (isSamePath(current, root.path)) return crumbs;
  const rel = path.relative(root.path, current);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return crumbs;
  }
  let acc = root.path;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    acc = path.join(acc, part);
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

/**
 * 解析可浏览根目录列表。
 * 未配置 WORKSPACE_BROWSER_ROOTS 时，Linux 使用 /，其他平台使用服务启动工作目录；
 * 配置时按平台路径分隔符（Linux/macOS 为 ":"，Windows 为 ";"）拆分。
 */
function resolveWorkspaceRoots({ envRoots, cwd = process.cwd() } = {}) {
  const configured = typeof envRoots === "string"
    ? envRoots.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean)
    : [];
  const defaultRoot = process.platform === "linux" ? "/" : cwd;
  const entries = configured.length > 0 ? configured : [defaultRoot];
  const roots = [];
  const seen = new Set();
  for (const entry of entries) {
    const resolved = path.resolve(entry);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ name: path.basename(resolved) || resolved, path: resolved });
  }
  return roots;
}

function compareDirectoryNames(a, b) {
  const byLocale = a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
  if (byLocale !== 0) return byLocale;
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

async function listWorkspaceDirectories({ roots, requestedPath = "" } = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new WorkspaceBrowserError(500, "未配置可浏览的根目录");
  }

  // 不 trim：Linux 下目录名可以包含首尾空格，选中的有效路径要按原值访问
  const rawRequest = typeof requestedPath === "string" ? requestedPath : "";
  let current;
  let matchedRoot;
  let realRoot;
  let realCurrent;
  let entries = null;

  if (rawRequest === "") {
    // 默认根以实际能列出目录为准：未挂载或当前账号无列目录权限时继续尝试其他配置根
    let resolved = null;
    for (const root of roots) {
      const available = await resolveAvailableRoot(root);
      if (!available) continue;
      try {
        const rootEntries = await fs.promises.readdir(available.realRoot, { withFileTypes: true });
        resolved = { ...available, entries: rootEntries };
        break;
      } catch {
        // 根存在但无法读取目录内容，尝试下一个配置根
      }
    }
    if (!resolved) {
      throw new WorkspaceBrowserError(400, "目录不存在或无法访问");
    }
    matchedRoot = resolved.root;
    current = matchedRoot.path;
    realRoot = resolved.realRoot;
    realCurrent = realRoot;
    entries = resolved.entries;
  } else {
    current = path.resolve(rawRequest);
    matchedRoot = findMatchingRoot(roots, current);
    if (!matchedRoot) {
      throw new WorkspaceBrowserError(403, "目录不在允许浏览的范围内");
    }
    try {
      realRoot = await fs.promises.realpath(matchedRoot.path);
      realCurrent = await fs.promises.realpath(current);
    } catch {
      throw new WorkspaceBrowserError(400, "目录不存在或无法访问");
    }
    if (!isWithinRoot(realCurrent, realRoot)) {
      throw new WorkspaceBrowserError(403, "目录不在允许浏览的范围内");
    }
  }

  let currentStat;
  try {
    currentStat = await fs.promises.stat(realCurrent);
  } catch {
    throw new WorkspaceBrowserError(400, "目录不存在或无法访问");
  }
  if (!currentStat.isDirectory()) {
    throw new WorkspaceBrowserError(400, "只能浏览目录");
  }

  // 使用已完成根边界校验的真实路径读取目录（默认根在选根阶段已读取）
  if (!entries) {
    try {
      entries = await fs.promises.readdir(realCurrent, { withFileTypes: true });
    } catch {
      throw new WorkspaceBrowserError(500, "读取目录失败");
    }
  }

  const directories = [];
  for (const entry of entries) {
    const entryPath = path.join(current, entry.name);
    let browsable = false;
    if (entry.isDirectory()) {
      browsable = true;
    } else if (entry.isSymbolicLink()) {
      // 只列出指向根目录范围内的目录链接；根外链接与失效链接不展示、不可进入
      try {
        const realEntry = await fs.promises.realpath(entryPath);
        if (isWithinRoot(realEntry, realRoot)) {
          const entryStat = await fs.promises.stat(realEntry);
          browsable = entryStat.isDirectory();
        }
      } catch {
        browsable = false;
      }
    }
    if (browsable) {
      directories.push({ name: entry.name, path: entryPath });
    }
  }
  directories.sort(compareDirectoryNames);

  const parent = isSamePath(current, matchedRoot.path)
    ? null
    : (isWithinRoot(path.dirname(current), matchedRoot.path) ? path.dirname(current) : null);

  return {
    roots: roots.map((root) => ({ name: root.name, path: root.path })),
    root: matchedRoot.path,
    current,
    parent,
    breadcrumbs: buildBreadcrumbs(matchedRoot, current),
    directories,
  };
}

function createWorkspaceDirectoriesHandler({ roots }) {
  return async function workspaceDirectoriesHandler(req, res) {
    const requestedPath = typeof req.query?.path === "string" ? req.query.path : "";
    try {
      const payload = await listWorkspaceDirectories({ roots, requestedPath });
      res.json(payload);
    } catch (err) {
      if (err instanceof WorkspaceBrowserError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      // 不向客户端暴露底层错误详情（路径、errno 等）
      res.status(500).json({ error: "读取目录失败" });
    }
  };
}

module.exports = {
  WorkspaceBrowserError,
  isWithinRoot,
  resolveWorkspaceRoots,
  listWorkspaceDirectories,
  createWorkspaceDirectoriesHandler,
};
