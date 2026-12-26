#!/usr/bin/env node
// 应用内「选择工作目录」面板 UI 回归测试（jsdom）
// 覆盖：两处入口、初始合法路径起步、无效路径回落默认根且保留原输入、
//      手动进入目录/上一级/面包屑/根切换、空目录与失败状态、
//      确认只回填不提交、取消保留原值、Esc 关闭与焦点恢复、快速切换防旧请求覆盖
const fs = require("fs");
const path = require("path");

let JSDOM = null;
try {
  JSDOM = require("jsdom").JSDOM;
} catch (err) {
  console.error(`❌ 无法加载 jsdom（请先 npm install）：${err.message}`);
  process.exit(1);
}

let passed = 0;
let failed = 0;
function assert(condition, label) {
  if (condition) { console.log(`✅ ${label}`); passed += 1; }
  else { console.log(`❌ ${label}`); failed += 1; }
}

const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

const IDS = [
  "messages", "message-input", "send-btn", "chat-container", "jump-to-latest-btn",
  "session-id-display", "new-session-btn", "session-list", "mention-hints",
  "character-statuses", "chat-title-text", "chat-subtitle", "edit-session-meta-btn",
  "settings-btn", "settings-modal", "settings-form", "settings-error",
  "settings-save-btn", "settings-cancel-btn", "settings-title", "settings-subtitle",
  "settings-skills-panel", "thread-panel", "thread-messages", "thread-close-btn",
  "skill-trace-list", "skill-list",
  "diff-panel", "diff-panel-title", "diff-panel-sub", "diff-panel-content", "diff-close-btn",
  "diff-nav", "diff-nav-prev", "diff-nav-count", "diff-nav-next", "diff-resize-handle",
];

const requests = [];
let workspaceHandler = async () => ({ status: 200, body: defaultWorkspace() });
let sessionsList = [];
let sessionMeta = { title: "测试会话", titleCustomized: true, workingDirectory: "/root/proj" };

function defaultWorkspace() {
  return {
    roots: [{ name: "root", path: "/root" }, { name: "other", path: "/other" }],
    root: "/root",
    current: "/root",
    parent: null,
    directories: [
      { name: "中文 空格", path: "/root/中文 空格" },
      { name: "proj", path: "/root/proj" },
    ],
  };
}

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload)),
  };
}

async function stubFetch(url, options = {}) {
  requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
  if (url.startsWith("/api/workspace/directories")) {
    const result = await workspaceHandler(url);
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      json: () => Promise.resolve(result.body),
    };
  }
  if (url.includes("/api/history")) return okResponse({ sessionId: "sess-ui", messages: [], lastSeq: 0, activeThinking: [], pendingApprovals: [] });
  if (url.includes("/api/characters")) return okResponse({ characters: { YYF: { cli: "codex", id: "r1" } } });
  if (url.includes("/members") && !url.includes("runtime-metrics")) return okResponse({ members: [] });
  if (url.includes("/api/sessions/") && url.includes("skill-traces")) return okResponse({ traces: [] });
  if (url.includes("/api/sessions/") && !url.includes("runtime-metrics")) {
    if (options.method === "PATCH") {
      const patch = JSON.parse(options.body);
      sessionMeta = { ...sessionMeta, ...patch };
      return okResponse({ session: sessionMeta });
    }
    return okResponse({ session: sessionMeta, members: [] });
  }
  if (url === "/api/workspace/directories" || url.startsWith("/api/workspace/directories?")) {
    const result = await workspaceHandler(url);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, json: () => Promise.resolve(result.body) };
  }
  if (url === "/api/sessions" && options.method === "POST") {
    return okResponse({ ok: true, sessionId: JSON.parse(options.body).sessionId });
  }
  if (url === "/api/sessions") return okResponse({ sessions: sessionsList });
  if (url.includes("/api/skills")) return okResponse({ skills: [] });
  if (url.includes("/api/roles")) return okResponse({ roles: [] });
  return okResponse({});
}

const esInstances = [];
class MockEventSource {
  constructor(url) { this.url = url; this.listeners = {}; esInstances.push(this); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  close() {}
}

const dom = new JSDOM(
  `<!DOCTYPE html><html><body>${IDS.map((id) => `<div id="${id}"></div>`).join("")}</body></html>`,
  {
    runScripts: "outside-only",
    url: "http://localhost/",
    beforeParse(window) {
      window.fetch = (url, options) => stubFetch(String(url), options || {});
      window.EventSource = MockEventSource;
      window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
      window.sessionStorage.removeItem("sessionId");
      try {
        Object.defineProperty(window, "crypto", { value: undefined, configurable: true });
      } catch {
        try { window.crypto = undefined; } catch { /* ignore */ }
      }
    },
  }
);

dom.window.eval(appJs);
const { document } = dom.window;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, n = 80) => {
  for (let i = 0; i < n; i++) {
    await sleep(25);
    try { if (fn()) return true; } catch { /* retry */ }
  }
  return false;
};
const click = (el) => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
const picker = () => document.querySelector("#workspace-picker-modal");
const dirNames = () => [...document.querySelectorAll(".workspace-dir-item .workspace-dir-name")].map((el) => el.textContent);

(async () => {
  try {
    await waitFor(() => document.querySelector("#chat-subtitle")?.textContent === "/root/proj");
    const initialSessionId = dom.window.sessionStorage.getItem("sessionId");
    assert(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(initialSessionId || ""),
      "无 crypto.randomUUID 时初次打开仍生成可用会话 ID",
    );

    // ── 对话设置入口 ────────────────────────────────────────
    click(document.querySelector("#edit-session-meta-btn"));
    assert(!!document.querySelector("#session-meta-modal"), "可打开对话设置");
    assert(document.querySelector("#session-workdir-pick").textContent === "浏览", "对话设置按钮文案为「浏览」");
    const $workdirInput = document.querySelector("#session-workdir-input");
    assert($workdirInput.value === "/root/proj", "对话设置回显当前会话工作目录");

    workspaceHandler = async (url) => {
      if (url.includes("path=")) {
        assert(decodeURIComponent(url.split("path=")[1]) === "/root/proj", "打开选择器时优先请求输入框中的路径");
        return {
          status: 200,
          body: {
            roots: [{ name: "root", path: "/root" }, { name: "other", path: "/other" }],
            root: "/root",
            current: "/root/proj",
            parent: "/root",
            directories: [{ name: "sub", path: "/root/proj/sub" }],
          },
        };
      }
      return { status: 200, body: defaultWorkspace() };
    };
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => picker() && dirNames().join(",") === "sub");
    assert(!!picker(), "点击浏览显示「选择工作目录」面板");
    assert(document.querySelector(".workspace-picker-panel h3").textContent === "选择工作目录", "面板标题正确");
    assert(document.querySelectorAll(".workspace-root-btn").length === 2, "显示可浏览根目录列表");
    assert(document.querySelector("#workspace-current-path").textContent === "当前路径：/root/proj", "显示当前目录");
    assert(!document.querySelector("#workspace-parent-btn").disabled, "非根目录时上一级可用");
    assert(document.querySelectorAll(".workspace-crumb").length === 2, "面包屑包含根、proj 层级");
    assert($workdirInput.value === "/root/proj", "选择器打开期间输入框原值不变");
    assert(picker().contains(document.activeElement) || document.activeElement === picker().querySelector(".workspace-picker-panel"), "打开后焦点在面板内");

    // 进入子目录：空目录状态
    workspaceHandler = async () => ({
      status: 200,
      body: { roots: defaultWorkspace().roots, root: "/root", current: "/root/proj/sub", parent: "/root/proj", directories: [] },
    });
    click(document.querySelector(".workspace-dir-item"));
    await waitFor(() => document.querySelector(".workspace-empty"));
    assert(!!document.querySelector(".workspace-empty"), "空目录显示明确空状态");
    assert(!document.querySelector("#workspace-select-btn").disabled, "空目录也可以选中");
    assert($workdirInput.value === "/root/proj", "确认前不会自动改写输入框");

    // 确认：只回填输入框，不提交 PATCH
    click(document.querySelector("#workspace-select-btn"));
    assert(!picker(), "确认后关闭选择器");
    assert($workdirInput.value === "/root/proj/sub", "确认后回填输入框为所选目录");
    assert(document.activeElement === document.querySelector("#session-workdir-pick"), "关闭后焦点恢复到浏览按钮");
    assert(!requests.some((r) => r.method === "PATCH"), "确认选择不会提前提交会话设置");

    // 取消保留原值
    workspaceHandler = async () => ({
      status: 200,
      body: { roots: defaultWorkspace().roots, root: "/root", current: "/root/proj", parent: "/root", directories: [{ name: "sub", path: "/root/proj/sub" }] },
    });
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => picker() && dirNames().join(",") === "sub");
    click(document.querySelector("#workspace-cancel-btn"));
    assert(!picker() && $workdirInput.value === "/root/proj/sub", "取消保留原输入");

    // Esc 关闭并恢复焦点
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => !!picker());
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert(!picker(), "Esc 关闭选择器");
    assert(!!document.querySelector("#session-meta-modal"), "Esc 只关闭选择器，不关闭外层对话设置");
    assert(document.activeElement === document.querySelector("#session-workdir-pick"), "Esc 关闭后恢复焦点");

    // 无效初始路径回落默认根，保持原输入
    $workdirInput.value = "/outside";
    workspaceHandler = async (url) => {
      if (url.includes("path=%2Foutside")) {
        return { status: 403, body: { error: "目录不在允许浏览的范围内" } };
      }
      return { status: 200, body: defaultWorkspace() };
    };
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => picker() && dirNames().includes("proj"));
    assert(dirNames().join(",") === "中文 空格,proj", "无效路径回落到默认根目录");
    assert($workdirInput.value === "/outside", "回落默认根时保留输入框原值");
    click(document.querySelector("#workspace-cancel-btn"));
    assert($workdirInput.value === "/outside", "取消后仍保留手输路径");

    // 读取失败状态与重试
    $workdirInput.value = "";
    let failOnce = true;
    workspaceHandler = async () => {
      if (failOnce) {
        failOnce = false;
        return { status: 500, body: { error: "读取目录失败" } };
      }
      return { status: 200, body: defaultWorkspace() };
    };
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => document.querySelector(".workspace-error"));
    assert(document.querySelector(".workspace-error-text").textContent === "读取目录失败", "读取失败显示明确错误状态");
    assert(document.querySelector("#workspace-select-btn").disabled, "读取失败时禁用确认按钮");
    click(document.querySelector(".workspace-retry-btn"));
    await waitFor(() => dirNames().join(",") === "中文 空格,proj");
    assert(dirNames().join(",") === "中文 空格,proj", "错误状态可重试恢复");
    click(document.querySelector("#workspace-cancel-btn"));

    // 首个配置根不可用：仍展示全部根，失败后可换其他根恢复
    workspaceHandler = async (url) => {
      if (url.includes("path=%2Fmissing")) {
        return { status: 400, body: { error: "目录不存在或无法访问" } };
      }
      return {
        status: 200,
        body: {
          roots: [{ name: "missing", path: "/missing" }, { name: "root", path: "/root" }],
          root: "/root",
          current: "/root",
          parent: null,
          breadcrumbs: [{ name: "root", path: "/root" }],
          directories: [{ name: "proj", path: "/root/proj" }],
        },
      };
    };
    $workdirInput.value = "";
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => picker() && dirNames().join(",") === "proj");
    assert(document.querySelectorAll(".workspace-root-btn").length === 2, "首个根不可用时仍展示全部配置根");
    click([...document.querySelectorAll(".workspace-root-btn")].find((b) => b.title === "/missing"));
    await waitFor(() => document.querySelector(".workspace-error"));
    assert(document.querySelectorAll(".workspace-root-btn").length === 2, "某个根读取失败后仍保留其他根的切换入口");
    click([...document.querySelectorAll(".workspace-root-btn")].find((b) => b.title === "/root"));
    await waitFor(() => dirNames().join(",") === "proj" && !document.querySelector(".workspace-error"));
    assert(dirNames().join(",") === "proj", "点击其他可用根可恢复目录列表");
    click(document.querySelector("#workspace-cancel-btn"));

    // 快速切换根：旧请求晚到不覆盖新列表
    $workdirInput.value = "";
    let resolveInitial;
    let resolveOther;
    workspaceHandler = (url) => {
      if (!url.includes("path=")) {
        return new Promise((resolve) => {
          resolveInitial = () => resolve({
            status: 200,
            body: { roots: defaultWorkspace().roots, root: "/root", current: "/root", parent: null, directories: [{ name: "slow-old", path: "/root/slow-old" }] },
          });
        });
      }
      if (url.includes("path=%2Fother")) {
        return new Promise((resolve) => {
          resolveOther = () => resolve({
            status: 200,
            body: { roots: defaultWorkspace().roots, root: "/other", current: "/other", parent: null, directories: [{ name: "late-other", path: "/other/late-other" }] },
          });
        });
      }
      return Promise.resolve({
        status: 200,
        body: { roots: defaultWorkspace().roots, root: "/root", current: "/root", parent: null, directories: [] },
      });
    };
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => typeof resolveInitial === "function");
    resolveInitial();
    await waitFor(() => dirNames().join(",") === "slow-old");
    // 点击 /other 根触发挂起请求，再点 /root 根触发立即返回的新请求
    const otherRootBtn = [...document.querySelectorAll(".workspace-root-btn")].find((b) => b.title === "/other");
    click(otherRootBtn);
    await waitFor(() => typeof resolveOther === "function");
    const rootBtn = [...document.querySelectorAll(".workspace-root-btn")].find((b) => b.title === "/root");
    click(rootBtn);
    await waitFor(() => dirNames().length === 0);
    // 让更早的 /other 请求晚到，不应覆盖当前 /root 列表
    resolveOther();
    await sleep(80);
    assert(dirNames().length === 0 && document.querySelector("#workspace-current-path").textContent === "当前路径：/root", "旧请求晚到不会覆盖新列表");
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // 特殊目录名：服务端面包屑、末尾空格路径从浏览到保存保持原值
    const trailingPath = "/root/alpha/尾部空格 ";
    const backslashPath = "/root/alpha/反\\斜杠";
    const baseRoots = defaultWorkspace().roots;
    const specialCurrent = {
      roots: baseRoots,
      root: "/root",
      current: "/root/alpha",
      parent: "/root",
      breadcrumbs: [
        { name: "root", path: "/root" },
        { name: "alpha", path: "/root/alpha" },
      ],
      directories: [
        { name: "反\\斜杠", path: backslashPath },
        { name: "尾部空格 ", path: trailingPath },
      ],
    };
    const backslashData = {
      roots: baseRoots,
      root: "/root",
      current: backslashPath,
      parent: "/root/alpha",
      breadcrumbs: [...specialCurrent.breadcrumbs, { name: "反\\斜杠", path: backslashPath }],
      directories: [],
    };
    const trailingData = {
      roots: baseRoots,
      root: "/root",
      current: trailingPath,
      parent: "/root/alpha",
      breadcrumbs: [...specialCurrent.breadcrumbs, { name: "尾部空格 ", path: trailingPath }],
      directories: [],
    };
    workspaceHandler = async (url) => {
      if (url.includes("path=")) {
        const requested = decodeURIComponent(url.split("path=")[1]);
        if (requested === backslashPath) return { status: 200, body: backslashData };
        if (requested === trailingPath) return { status: 200, body: trailingData };
        if (requested === "/root/alpha") return { status: 200, body: specialCurrent };
      }
      return { status: 200, body: specialCurrent };
    };
    $workdirInput.value = "";
    click(document.querySelector("#session-workdir-pick"));
    await waitFor(() => picker() && dirNames().length === 2);
    assert(dirNames().includes("尾部空格 ") && dirNames().includes("反\\斜杠"), "列表原样展示特殊目录名");
    click([...document.querySelectorAll(".workspace-dir-item")].find((el) => el.title === backslashPath));
    await waitFor(() => document.querySelectorAll(".workspace-crumb").length === 3);
    const specialCrumbs = [...document.querySelectorAll(".workspace-crumb")];
    assert(
      specialCrumbs.length === 3 && specialCrumbs.at(-1).textContent === "反\\斜杠",
      "服务端返回的面包屑不把反斜杠目录名拆成多级",
    );
    assert(specialCrumbs.at(-1).title === backslashPath, "面包屑保留反斜杠目录完整路径");
    click(document.querySelector("#workspace-parent-btn"));
    await waitFor(() => dirNames().length === 2);
    click([...document.querySelectorAll(".workspace-dir-item")].find((el) => el.title === trailingPath));
    await waitFor(() => document.querySelector("#workspace-current-path").textContent === `当前路径：${trailingPath}`);
    assert(
      document.querySelector("#workspace-current-path").textContent === `当前路径：${trailingPath}`,
      "末尾带空格的目录可进入并保持原值",
    );
    click(document.querySelector("#workspace-select-btn"));
    assert($workdirInput.value === trailingPath, "确认后回填末尾带空格路径的原值");

    // 保存外层表单才提交工作目录
    const patchBefore = requests.filter((r) => r.method === "PATCH").length;
    click(document.querySelector("#session-meta-save"));
    await waitFor(() => requests.filter((r) => r.method === "PATCH").length > patchBefore);
    const patchReq = requests.filter((r) => r.method === "PATCH").pop();
    assert(patchReq.body.workingDirectory === trailingPath, "点击保存提交末尾带空格的完整工作目录");
    await waitFor(() => !document.querySelector("#session-meta-modal"));

    // 对话设置回显含双引号路径不截断（经会话重载）
    const quotedDir = '/root/含"引号';
    sessionMeta = { ...sessionMeta, workingDirectory: quotedDir };
    await dom.window.loadSessionMeta();
    dom.window.showSessionMetaModal();
    await sleep(20);
    assert(document.querySelector("#session-workdir-input").value === quotedDir, "对话设置输入框完整保留含双引号的路径");
    document.querySelector("#session-meta-modal").remove();

    // ── 新建会话入口 ────────────────────────────────────────
    dom.window.showNewSessionModal(quotedDir);
    await sleep(20);
    const quotedModal = document.querySelector("#new-session-modal");
    assert(
      quotedModal.querySelector("#new-session-workdir-input").value === quotedDir,
      "新建会话输入框完整保留含双引号的路径",
    );
    quotedModal.remove();

    dom.window.showNewSessionModal("/root/prefilled");
    await sleep(20);
    const newModal = document.querySelector("#new-session-modal");
    assert(!!newModal, "可打开新建会话弹窗");
    const $newWorkdir = newModal.querySelector("#new-session-workdir-input");
    assert($newWorkdir && $newWorkdir.value === "/root/prefilled", "目录分组「+」预填新建会话工作目录");
    assert(newModal.querySelector("#new-session-workdir-browse").textContent === "浏览", "新建会话按钮文案为「浏览」");

    workspaceHandler = async () => ({ status: 200, body: defaultWorkspace() });
    click(newModal.querySelector("#new-session-workdir-browse"));
    await waitFor(() => picker() && dirNames().includes("proj"));
    assert(!!picker(), "新建会话可打开共享选择器");
    // 选择默认根目录（/root）
    click(document.querySelector("#workspace-select-btn"));
    assert($newWorkdir.value === "/root", "新建会话确认后回填所选目录");
    assert(!requests.some((r) => r.method === "POST" && r.url === "/api/sessions"), "确认选择不会提前创建会话");

    click(newModal.querySelector("#new-session-create"));
    await waitFor(() => requests.some((r) => r.method === "POST" && r.url === "/api/sessions"));
    const createReq = requests.find((r) => r.method === "POST" && r.url === "/api/sessions");
    assert(createReq.body.workingDirectory === "/root", "新建会话创建时随 POST 提交工作目录");
    assert(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(createReq.body.sessionId || "") &&
        createReq.body.sessionId !== initialSessionId,
      "无 crypto.randomUUID 时新建会话仍生成唯一会话 ID",
    );
    assert(
      requests.filter((r) => r.url === `/api/sessions/${createReq.body.sessionId}` && r.method === "PATCH").length === 0,
      "新建会话不再使用 POST 后再 PATCH 的两步提交",
    );
    await waitFor(() => !document.querySelector("#new-session-modal"));
  } catch (err) {
    console.error(err);
    failed += 1;
  }

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})();
