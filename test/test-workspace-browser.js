#!/usr/bin/env node
// 工作目录浏览器回归测试
// 覆盖：根目录配置解析、目录列表排序与状态、根目录边界与根外符号链接、
//      只读接口与访问门禁、新建会话工作目录校验与持久化、旧原生选择路由移除
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");

const {
  resolveWorkspaceRoots,
  listWorkspaceDirectories,
  createWorkspaceDirectoriesHandler,
} = require("../lib/workspace-browser");
const { createAccessGate } = require("../lib/access-gate");

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`✅ ${label}`);
    passed += 1;
    return;
  }
  console.error(`❌ ${label}`);
  failed += 1;
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const instance = http.createServer(app);
    instance.once("error", reject);
    instance.listen(0, "127.0.0.1", () => resolve({ instance, port: instance.address().port }));
  });
}

async function expectError(fn, status, label) {
  try {
    await fn();
    assert(false, `${label}（未抛出错误）`);
  } catch (err) {
    assert(err.status === status, `${label}（status=${err.status}）`);
    return err;
  }
  return null;
}

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-browser-test-"));
  const rootA = path.join(tmpBase, "项目 A");
  const rootB = path.join(tmpBase, "root-b");
  const outside = path.join(tmpBase, "outside");
  fs.mkdirSync(path.join(rootA, "alpha"), { recursive: true });
  fs.mkdirSync(path.join(rootA, "alpha", "尾部空格 "), { recursive: true });
  fs.mkdirSync(path.join(rootA, "alpha", '含"引号'), { recursive: true });
  if (process.platform !== "win32") {
    fs.mkdirSync(path.join(rootA, "alpha", "反\\斜杠"), { recursive: true });
  }
  fs.mkdirSync(path.join(rootA, "beta", "nested"), { recursive: true });
  fs.mkdirSync(path.join(rootA, "empty"), { recursive: true });
  fs.writeFileSync(path.join(rootA, "file.txt"), "x");
  fs.mkdirSync(path.join(rootB, "gamma"), { recursive: true });
  fs.mkdirSync(path.join(outside, "secret"), { recursive: true });
  fs.symlinkSync(outside, path.join(rootA, "outside-link"));
  fs.symlinkSync(path.join(rootA, "alpha"), path.join(rootA, "inside-link"));

  try {
    // ── 根目录配置 ─────────────────────────────────────────
    const isLinux = process.platform === "linux";
    const defaultRoots = resolveWorkspaceRoots({ envRoots: "", cwd: rootA });
    assert(
      defaultRoots.length === 1 && defaultRoots[0].path === (isLinux ? "/" : rootA),
      "未配置环境变量时 Linux 默认根为 /，其他平台为启动工作目录",
    );
    const envRoots = resolveWorkspaceRoots({
      envRoots: `${rootA}${path.delimiter}${rootB}${path.delimiter}${rootA}`,
      cwd: tmpBase,
    });
    assert(envRoots.length === 2 && envRoots[0].path === rootA && envRoots[1].path === rootB, "WORKSPACE_BROWSER_ROOTS 按分隔符拆分配置根并去重");
    const roots = envRoots;

    // ── 列表内容与排序 ─────────────────────────────────────
    const top = await listWorkspaceDirectories({ roots, requestedPath: "" });
    assert(top.current === rootA && top.root === rootA, "空 path 默认返回第一个根目录");
    assert(top.parent === null, "根目录的上一级为 null");
    assert(top.roots.length === 2 && top.roots[0].path === rootA, "响应包含配置的根目录列表");
    const topNames = top.directories.map((d) => d.name);
    assert(
      JSON.stringify(topNames) === JSON.stringify(["alpha", "beta", "empty", "inside-link"]),
      `只返回目录并按名称排序、排除文件和根外链接（实际 ${topNames.join(",")}）`,
    );
    assert(top.directories.every((d) => path.isAbsolute(d.path)), "返回的直接子目录带绝对路径");

    const beta = await listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "beta") });
    assert(beta.parent === rootA, "子目录的上一级是父目录");
    assert(beta.directories.length === 1 && beta.directories[0].name === "nested", "可进入子目录并列出内容");
    assert(beta.directories[0].path === path.join(rootA, "beta", "nested"), "子目录路径拼接正确");

    const empty = await listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "empty") });
    assert(empty.current === path.join(rootA, "empty") && empty.directories.length === 0, "空目录返回空的 directories，仍可选中");

    const insideLink = await listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "inside-link") });
    assert(insideLink.current === path.join(rootA, "inside-link"), "指向根目录内的符号链接可浏览");

    const secondRoot = await listWorkspaceDirectories({ roots, requestedPath: path.join(rootB, "gamma") });
    assert(secondRoot.root === rootB && secondRoot.parent === rootB, "可切换到其他配置根目录下的子目录");

    // ── 多根：首个根不可用顺延、嵌套根精确归属 ──────────────
    const missingRoot = path.join(tmpBase, "未挂载");
    const rootsWithMissing = resolveWorkspaceRoots({
      envRoots: [missingRoot, rootB].join(path.delimiter),
      cwd: tmpBase,
    });
    const fallbackDefault = await listWorkspaceDirectories({ roots: rootsWithMissing });
    assert(fallbackDefault.current === rootB && fallbackDefault.root === rootB, "首个配置根不可用时默认请求顺延到下一个可用根");
    assert(
      fallbackDefault.roots.length === 2 && fallbackDefault.roots[0].path === missingRoot && fallbackDefault.roots[1].path === rootB,
      "响应仍保留全部配置根供面板切换",
    );
    await expectError(
      () => listWorkspaceDirectories({ roots: rootsWithMissing, requestedPath: missingRoot }),
      400,
      "显式请求不可用根返回 400",
    );

    // ── 首根存在但无列目录权限（EACCES）：默认选根顺延、显式报错 ──
    const realRootA = fs.realpathSync(rootA);
    const originalReaddir = fs.promises.readdir;
    fs.promises.readdir = async (directory, ...args) => {
      if (path.resolve(String(directory)) === realRootA) {
        const error = new Error("simulated EACCES");
        error.code = "EACCES";
        throw error;
      }
      return originalReaddir.call(fs.promises, directory, ...args);
    };
    try {
      const twoRoots = [
        { name: "first", path: rootA },
        { name: "second", path: rootB },
      ];
      const unreadableFallback = await listWorkspaceDirectories({ roots: twoRoots });
      assert(
        unreadableFallback.current === rootB && unreadableFallback.root === rootB,
        "首个根存在但无列目录权限时默认请求顺延到可读根",
      );
      assert(
        unreadableFallback.roots.length === 2 &&
          unreadableFallback.roots[0].path === rootA &&
          unreadableFallback.directories.some((entry) => entry.name === "gamma"),
        "顺延到可读根后正常返回全部根与子目录",
      );
      const denied = await expectError(
        () => listWorkspaceDirectories({ roots: twoRoots, requestedPath: rootA }),
        500,
        "显式选择无列目录权限的根返回 500",
      );
      assert(
        denied && denied.message === "读取目录失败" && !denied.message.includes("EACCES"),
        "不可读根错误文案不暴露底层错误",
      );
      const explicitOther = await listWorkspaceDirectories({ roots: twoRoots, requestedPath: rootB });
      assert(explicitOther.current === rootB, "不可读首根不影响显式选择其他根");
    } finally {
      fs.promises.readdir = originalReaddir;
    }

    const childRoot = path.join(rootA, "beta");
    const nestedRoots = resolveWorkspaceRoots({
      envRoots: [rootA, childRoot].join(path.delimiter),
      cwd: tmpBase,
    });
    const childExact = await listWorkspaceDirectories({ roots: nestedRoots, requestedPath: childRoot });
    assert(childExact.root === childRoot && childExact.parent === null, "显式切到嵌套子根时以点选的子根为当前根");
    assert(
      childExact.breadcrumbs.length === 1 && childExact.breadcrumbs[0].path === childRoot,
      "显式切根后服务端面包屑从点选根开始",
    );
    const childNested = await listWorkspaceDirectories({ roots: nestedRoots, requestedPath: path.join(childRoot, "nested") });
    assert(childNested.root === childRoot, "嵌套根内子目录归属最深的匹配根");
    assert(
      childNested.breadcrumbs.length === 2 &&
        childNested.breadcrumbs[0].path === childRoot &&
        childNested.breadcrumbs[1].path === path.join(childRoot, "nested"),
      "嵌套根内面包屑路径正确",
    );
    const parentExact = await listWorkspaceDirectories({ roots: nestedRoots, requestedPath: rootA });
    assert(parentExact.root === rootA && parentExact.parent === null, "显式切回父根时当前根为父根");

    // ── 特殊目录名：尾随空格、双引号、反斜杠 ────────────────
    const specialAlpha = await listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "alpha") });
    const alphaNames = specialAlpha.directories.map((entry) => entry.name);
    const trailingPath = path.join(rootA, "alpha", "尾部空格 ");
    const quotedPath = path.join(rootA, "alpha", '含"引号');
    assert(alphaNames.includes("尾部空格 "), "列表保留末尾带空格的目录名");
    assert(alphaNames.includes('含"引号'), "列表保留含双引号的目录名");
    if (process.platform !== "win32") {
      assert(alphaNames.includes("反\\斜杠"), "列表保留含反斜杠的目录名");
    }

    const trailingResult = await listWorkspaceDirectories({ roots, requestedPath: trailingPath });
    assert(trailingResult.current === trailingPath, "末尾带空格的目录按原值浏览成功");
    assert(trailingResult.directories.length === 0, "末尾带空格的目录内容可读取");
    assert(
      trailingResult.breadcrumbs.at(-1).name === "尾部空格 " && trailingResult.breadcrumbs.at(-1).path === trailingPath,
      "服务端面包屑保留目录名末尾空格",
    );

    const quotedResult = await listWorkspaceDirectories({ roots, requestedPath: quotedPath });
    assert(quotedResult.current === quotedPath, "含双引号的目录名按原值浏览成功");
    assert(quotedResult.breadcrumbs.at(-1).path === quotedPath, "服务端面包屑保留双引号目录名");

    if (process.platform !== "win32") {
      const backslashPath = path.join(rootA, "alpha", "反\\斜杠");
      const backslashResult = await listWorkspaceDirectories({ roots, requestedPath: backslashPath });
      assert(backslashResult.current === backslashPath, "含反斜杠的目录名按原值浏览成功");
      assert(
        backslashResult.breadcrumbs.length === 3 &&
          backslashResult.breadcrumbs.at(-1).name === "反\\斜杠" &&
          backslashResult.breadcrumbs.at(-1).path === backslashPath,
        "服务端面包屑不把反斜杠目录名拆成多级",
      );
    }

    // ── 边界与错误状态 ─────────────────────────────────────
    const outsideErr = await expectError(
      () => listWorkspaceDirectories({ roots, requestedPath: outside }),
      403,
      "配置根目录外路径被拒绝",
    );
    assert(outsideErr && !outsideErr.message.includes(tmpBase), "错误文案不暴露服务器内部路径");
    const traversalErr = await expectError(
      () => listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "..", "outside") }),
      403,
      "包含 .. 的根目录外路径被拒绝",
    );
    assert(traversalErr && !traversalErr.message.includes("ENOENT"), "越界错误不泄露 errno 详情");
    await expectError(
      () => listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "outside-link") }),
      403,
      "直接请求指向根外的符号链接被拒绝",
    );
    const missingErr = await expectError(
      () => listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "no-such-dir") }),
      400,
      "不存在的目录返回 400",
    );
    assert(missingErr && !missingErr.message.includes("ENOENT") && !missingErr.message.includes(tmpBase), "不存在目录的错误文案不暴露内部详情");
    await expectError(
      () => listWorkspaceDirectories({ roots, requestedPath: path.join(rootA, "file.txt") }),
      400,
      "文件路径不能作为目录浏览",
    );

    // ── 接口 + 访问门禁 ────────────────────────────────────
    const access = { enabled: true, token: "workspace-token", internalToken: "internal", generated: false, allowedHosts: [] };
    const app = express();
    app.use(createAccessGate(access));
    app.get("/api/workspace/directories", createWorkspaceDirectoriesHandler({ roots }));
    const { instance, port } = await listen(app);
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/api/workspace/directories`);
      assert(denied.status === 401, `未携带令牌访问目录接口返回 401（${denied.status}）`);
      const allowed = await fetch(`http://127.0.0.1:${port}/api/workspace/directories`, {
        headers: { "x-access-token": "workspace-token" },
      });
      const payload = await allowed.json();
      assert(allowed.status === 200 && payload.current === rootA && payload.directories.length === 4, "携带令牌可只读浏览目录");
      const rejected = await fetch(
        `http://127.0.0.1:${port}/api/workspace/directories?path=${encodeURIComponent(outside)}`,
        { headers: { "x-access-token": "workspace-token" } },
      );
      assert(rejected.status === 403, `携带令牌请求根外路径仍被拒绝（${rejected.status}）`);
    } finally {
      await new Promise((resolve) => instance.close(resolve));
    }

    // ── 服务端与前端接线静态检查 ──────────────────────────
    const serverSource = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf-8");
    const appSource = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf-8");
    const workspaceSource = fs.readFileSync(path.join(__dirname, "..", "lib", "workspace-browser.js"), "utf-8");
    assert(
      /fs\.promises\.readdir\(realCurrent\b/.test(workspaceSource),
      "目录服务使用已完成根边界校验的真实路径读取目录",
    );
    const gateIndex = serverSource.indexOf("createAccessGate(access)");
    const workspaceIndex = serverSource.indexOf('"/api/workspace/directories"');
    assert(gateIndex !== -1 && workspaceIndex > gateIndex, "工作目录接口注册在访问门禁之后");
    assert(!serverSource.includes("/api/system/select-directory"), "已移除原生系统目录选择路由");
    assert(!appSource.includes("/api/system/select-directory"), "前端不再调用原生系统目录选择接口");
    assert(appSource.includes("openWorkspaceDirectoryPicker"), "前端存在共享的应用内目录选择器");
    assert(!appSource.includes("chooseSystemDirectory"), "已移除旧原生选择函数");
    assert(
      (appSource.match(/openWorkspaceDirectoryPicker\(/g) || []).length >= 3,
      "对话设置与新建会话两处入口共用应用内目录选择器",
    );
    assert(appSource.includes('id="new-session-workdir-input"'), "新建会话包含工作目录输入框");
    assert(appSource.includes('id="new-session-workdir-browse"'), "新建会话包含浏览按钮");
    assert(
      /id="session-workdir-pick"[^>]*>浏览</.test(appSource) && /id="new-session-workdir-browse"[^>]*>浏览</.test(appSource),
      "两处入口按钮文案均为「浏览」",
    );
    assert(
      appSource.includes("session-workdir-pick") && /openWorkspaceDirectoryPicker\(\$workdirInput,\s*\$error/.test(appSource),
      "对话设置入口接入共享选择器",
    );
    assert(
      appSource.includes('id="session-workdir-input" class="session-meta-input" value="${escapeAttribute(') &&
        appSource.includes('id="new-session-workdir-input" class="session-meta-input" value="${escapeAttribute('),
      "两处工作目录输入框均用属性转义保留含引号路径",
    );
    assert(!appSource.includes("crypto.randomUUID()"), "前端不再直接依赖 crypto.randomUUID()");
    assert(/function generateId\(/.test(appSource), "前端提供统一 UUID 生成兜底");

    // ── 真实服务：默认根、旧路由移除、新建会话工作目录校验 ──
    process.env.PORT = "0";
    delete process.env.WORKSPACE_BROWSER_ROOTS;
    const server = require("../server");
    if (!server.serverInstance.address()) {
      await new Promise((resolve) => server.serverInstance.once("listening", resolve));
    }
    const realPort = server.serverInstance.address().port;
    const sessionsDir = path.join(__dirname, "..", "role-system", "data", "sessions");
    const createdSessionIds = [];
    try {
      const defaults = await fetch(`http://127.0.0.1:${realPort}/api/workspace/directories`);
      const defaultsBody = await defaults.json();
      const expectedRoot = isLinux ? "/" : path.resolve(process.cwd());
      assert(
        defaults.status === 200 &&
          defaultsBody.roots.length === 1 &&
          defaultsBody.roots[0].path === expectedRoot &&
          defaultsBody.current === expectedRoot &&
          defaultsBody.parent === null,
        "目录接口默认从平台根目录开始浏览",
      );
      const outsideRes = await fetch(
        `http://127.0.0.1:${realPort}/api/workspace/directories?path=${encodeURIComponent(outside)}`,
      );
      if (isLinux) {
        const outsideBody = await outsideRes.json();
        assert(
          outsideRes.status === 200 && outsideBody.root === "/" && outsideBody.current === outside,
          "Linux 默认可从 / 浏览服务启动目录之外的文件夹",
        );
      } else {
        assert(outsideRes.status === 403, `默认服务对根外路径返回 403（${outsideRes.status}）`);
      }
      const oldRoute = await fetch(`http://127.0.0.1:${realPort}/api/system/select-directory`, { method: "POST" });
      assert(oldRoute.status === 404, `旧原生目录选择路由返回 404（${oldRoute.status}）`);

      const badId = `workspace-bad-${Date.now()}`;
      const badRes = await fetch(`http://127.0.0.1:${realPort}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: badId,
          memberIds: [],
          workingDirectory: path.join(rootA, "does-not-exist"),
        }),
      });
      const badBody = await badRes.json();
      assert(badRes.status === 400 && /工作目录/.test(badBody.error || ""), "新建会话提交非法工作目录返回 400");
      createdSessionIds.push(badId);
      assert(!fs.existsSync(path.join(sessionsDir, `${badId}.json`)), "非法工作目录不会留下半成品会话");

      const goodId = `workspace-good-${Date.now()}`;
      const goodRes = await fetch(`http://127.0.0.1:${realPort}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: goodId, memberIds: [], workingDirectory: rootA }),
      });
      assert(goodRes.status === 200, "新建会话携带合法工作目录返回 200");
      createdSessionIds.push(goodId);
      const saved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${goodId}.json`), "utf-8"));
      assert(saved.workingDirectory === rootA, "新建会话时工作目录随 POST 一次性写入并持久化");

      const repeatRes = await fetch(`http://127.0.0.1:${realPort}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: goodId, memberIds: [], workingDirectory: rootB }),
      });
      assert(repeatRes.status === 200, "重复 POST 同一会话保持成功响应");
      const afterRepeat = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${goodId}.json`), "utf-8"));
      assert(afterRepeat.workingDirectory === rootA, "重复 POST 不覆盖已存在会话的工作目录");

      const repeatBadRes = await fetch(`http://127.0.0.1:${realPort}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: goodId,
          memberIds: [],
          workingDirectory: path.join(rootA, "not-exist-again"),
        }),
      });
      assert(repeatBadRes.status === 400, "重复 POST 携带非法工作目录仍返回 400");
      const afterRepeatBad = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${goodId}.json`), "utf-8"));
      assert(afterRepeatBad.workingDirectory === rootA, "重复 POST 失败不会改动已存在会话的工作目录");

      // 特殊路径经 PATCH / GET 原样保存与重载
      const patchTrailing = await fetch(`http://127.0.0.1:${realPort}/api/sessions/${goodId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workingDirectory: path.join(rootA, "alpha", "尾部空格 ") }),
      });
      const patchTrailingBody = await patchTrailing.json();
      assert(
        patchTrailing.status === 200 &&
          patchTrailingBody.session.workingDirectory === path.join(rootA, "alpha", "尾部空格 "),
        "保存末尾带空格的有效路径保留原值",
      );
      const reloadTrailing = await fetch(`http://127.0.0.1:${realPort}/api/sessions/${goodId}`);
      const reloadTrailingBody = await reloadTrailing.json();
      assert(
        reloadTrailingBody.session.workingDirectory === path.join(rootA, "alpha", "尾部空格 "),
        "重载会话后末尾带空格路径保持原值",
      );
      const patchQuoted = await fetch(`http://127.0.0.1:${realPort}/api/sessions/${goodId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workingDirectory: path.join(rootA, "alpha", '含"引号') }),
      });
      const patchQuotedBody = await patchQuoted.json();
      assert(
        patchQuoted.status === 200 && patchQuotedBody.session.workingDirectory === path.join(rootA, "alpha", '含"引号'),
        "保存含双引号的有效路径保留原值",
      );
      const patchTrimmed = await fetch(`http://127.0.0.1:${realPort}/api/sessions/${goodId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workingDirectory: `  ${rootA}  ` }),
      });
      const patchTrimmedBody = await patchTrimmed.json();
      assert(
        patchTrimmed.status === 200 && patchTrimmedBody.session.workingDirectory === rootA,
        "手输路径首尾多余空白仍回落到去空白后的有效目录",
      );

      const blankId = `workspace-blank-${Date.now()}`;
      const blankRes = await fetch(`http://127.0.0.1:${realPort}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: blankId, memberIds: [], workingDirectory: "" }),
      });
      assert(blankRes.status === 200, "新建会话允许工作目录留空");
      createdSessionIds.push(blankId);
      const blankSaved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${blankId}.json`), "utf-8"));
      assert(blankSaved.workingDirectory === "", "留空的工作目录保持为空");
    } finally {
      try { server.__test.closeServer(); } catch { /* ignore */ }
      for (const id of createdSessionIds) {
        try { fs.unlinkSync(path.join(sessionsDir, `${id}.json`)); } catch { /* ignore */ }
      }
    }
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
