"use strict";

// Mission Table 状态卡（桌面侧栏 + 窄屏快捷入口）的 jsdom 回归测试。
// 覆盖：首屏占位、空列表、混合状态、全部完成、失败保留与恢复刷新、
//       两个入口打开默认列表、列表筛选不改变顶部摘要、角色统计与 Permission 徽标。

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
const missionJs = fs.readFileSync(path.join(__dirname, "..", "public", "mission.js"), "utf8");
const missionCss = fs.readFileSync(path.join(__dirname, "..", "public", "mission.css"), "utf8");

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function deferredResponse() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createPublishHarness(handler) {
  const state = { requests: [], intervalCallbacks: [] };
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: "http://localhost/",
    beforeParse(window) {
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.setInterval = (callback) => {
        state.intervalCallbacks.push(callback);
        return state.intervalCallbacks.length;
      };
      window.clearInterval = () => {};
      window.renderCharStatuses = () => {};
      window.renderMarkdown = (text) => text;
      window.fetch = async (url, options) => {
        const target = String(url);
        const method = String(options?.method || "GET").toUpperCase();
        state.requests.push({ url: target, method, body: options?.body });
        return handler(target, method, options, state);
      };
    },
  });
  dom.window.eval(missionJs);
  const document = dom.window.document;
  const button = async (label) => {
    let found = null;
    await waitFor(() => {
      found = [...document.querySelectorAll("#mission-body button")].find((item) => item.textContent === label);
      return Boolean(found);
    }, "未找到按钮：" + label);
    return found;
  };
  const field = (name) => document.querySelector(`#mission-body [name="${name}"]`);
  const panelText = () => document.querySelector("#mission-body .mission-draft-panel")?.textContent || "";
  return { dom, window: dom.window, document, state, button, field, panelText, close() { dom.window.close(); } };
}

function waitFor(predicate, message) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 1500;
    const check = () => {
      try {
        if (predicate()) return resolve();
      } catch (error) {
        return reject(error);
      }
      if (Date.now() > deadline) return reject(new Error(message || "等待条件超时"));
      setTimeout(check, 5);
    };
    check();
  });
}

function mission(id, execution, extra = {}) {
  return {
    id,
    title: "Mission " + id,
    status: extra.status || execution,
    execution,
    review: null,
    error: null,
    directory: "/tmp/repo",
    branch: "main",
    sessionId: "sess-" + id,
    completions: [],
    ...extra,
  };
}

const MIXED_MISSIONS = [
  mission("m1", "done", { status: "已完成", completions: [{ roleId: "role-1", kind: "development" }] }),
  mission("m2", "queued", { status: "排队中" }),
  mission("m3", "running", { status: "运行中" }),
  mission("m4", "awaiting-review", {
    status: "待方案评审",
    review: { id: "review-1", kind: "design" },
    completions: [{ roleId: "role-1", kind: "design" }],
  }),
  mission("m5", "paused", { status: "已暂停" }),
  mission("m6", "blocked", { status: "阻塞" }),
];

const MIXED_PAYLOAD = {
  missions: MIXED_MISSIONS,
  counts: { "role-1": 4 },
  toolApprovals: [{ requestId: "tool-1", character: "YYF", toolName: "bash", input: { command: "pwd" }, sessionId: "sess-m1" }],
};

function createHarness(options = {}) {
  const state = {
    missionReplies: options.initial !== undefined ? [options.initial] : [],
    currentMission: options.currentMission || { missions: [], counts: {}, toolApprovals: [] },
    roles: options.roles || [{ id: "role-1", name: "SE" }, { id: "role-2", name: "Dev" }],
    missionRequests: 0,
    roleRequests: 0,
    charRenders: 0,
    intervalCallbacks: [],
  };
  const resolveReply = (reply) => {
    if (reply instanceof Error) return Promise.reject(reply);
    if (reply && reply.__deferred) {
      return new Promise((resolve, reject) => {
        reply.resolve = (payload) => resolve(jsonResponse(payload));
        reply.reject = (error) => reject(error);
      });
    }
    if (typeof reply === "function") return reply();
    return Promise.resolve(jsonResponse(reply));
  };
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: "http://localhost/",
    beforeParse(window) {
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.setInterval = (callback) => {
        state.intervalCallbacks.push(callback);
        return state.intervalCallbacks.length;
      };
      window.clearInterval = () => {};
      window.renderCharStatuses = () => { state.charRenders += 1; };
      window.fetch = async (url) => {
        const target = String(url);
        if (target.endsWith("/api/missions")) {
          state.missionRequests += 1;
          const reply = state.missionReplies.length ? state.missionReplies.shift() : state.currentMission;
          return resolveReply(reply);
        }
        if (target.endsWith("/api/roles")) {
          state.roleRequests += 1;
          return jsonResponse({ roles: state.roles });
        }
        return jsonResponse({});
      };
    },
  });
  dom.window.eval(missionJs);

  const document = dom.window.document;
  const dialog = document.querySelector("#mission-dialog");
  const entries = [...document.querySelectorAll("[data-mission-open]")];
  const desktop = document.querySelector("#mission-table-open");
  const mobile = entries.find((entry) => entry !== desktop);

  function summary(entry) {
    return {
      active: entry.querySelector('[data-mission-count="active"]').textContent,
      done: entry.querySelector('[data-mission-count="done"]').textContent,
      total: entry.querySelector('[data-mission-count="total"]').textContent,
      progress: entry.querySelector("[data-mission-progress-fill]").style.width,
    };
  }
  function assertBoth(expected) {
    assert.equal(entries.length, 2, "应有桌面端和窄屏端两个 Mission 入口");
    assert.deepEqual(summary(desktop), expected, "桌面端摘要");
    assert.deepEqual(summary(mobile), expected, "窄屏端摘要");
  }
  function badges() {
    return [...document.querySelectorAll("[data-permission-count]")];
  }
  async function poll() {
    assert.ok(state.intervalCallbacks.length >= 1, "mission.js 应注册 5 秒刷新定时器");
    await state.intervalCallbacks[0]();
  }
  async function openFrom(entry, expectedRows) {
    entry.click();
    await waitFor(() => {
      if (!dialog.open) return false;
      if (expectedRows === 0) return Boolean(document.querySelector("#mission-body h3"));
      return document.querySelectorAll("#mission-body table tbody tr").length === expectedRows;
    }, "Mission Table 列表未渲染");
  }

  return {
    dom,
    window: dom.window,
    document,
    dialog,
    entries,
    desktop,
    mobile,
    state,
    summary,
    assertBoth,
    badges,
    poll,
    openFrom,
    close() { dom.window.close(); },
  };
}

test("Mission 状态卡在两个入口使用一致的标题、指标和装饰性进度节点", () => {
  const dom = new JSDOM(html);
  const document = dom.window.document;
  const entries = [...document.querySelectorAll("[data-mission-open]")];
  assert.equal(entries.length, 2, "页面应保留桌面端和窄屏端两个 Mission 入口");
  const desktop = document.querySelector("#mission-table-open");
  assert.ok(desktop && entries.includes(desktop), "桌面入口保留 #mission-table-open");
  assert.equal(entries.filter((entry) => entry.id === "mission-table-open").length, 1);
  for (const entry of entries) {
    assert.equal(entry.tagName, "BUTTON");
    assert.equal(entry.getAttribute("type"), "button");
    assert.equal(entry.getAttribute("aria-haspopup"), "dialog");
    assert.equal(entry.querySelector(".mission-summary-title").textContent, "Mission Table");
    assert.deepEqual(
      [...entry.querySelectorAll("[data-mission-count]")].map((node) => node.dataset.missionCount),
      ["active", "done", "total"],
    );
    assert.match(entry.textContent, /进行中\s*—/);
    assert.match(entry.textContent, /已完成\s*—/);
    assert.match(entry.textContent, /总数\s*—/);
    const progress = entry.querySelector(".mission-summary-progress");
    assert.ok(progress, "每个入口都有进度条");
    assert.equal(progress.getAttribute("aria-hidden"), "true", "进度条是装饰节点");
    assert.ok(progress.querySelector("[data-mission-progress-fill]"), "进度条包含填充节点");
  }
  const permissions = [...document.querySelectorAll("[data-permission-open]")];
  assert.equal(permissions.length, 2, "Permission Table 入口保留在快捷区");
  assert.ok(document.querySelector("#permission-table-open"));
  assert.equal(document.querySelectorAll("[data-permission-count]").length, 2);

  assert.match(missionCss, /\.mission-summary-card\s*\{[^}]*background:\s*var\(--sidebar-bg\)/);
  assert.match(missionCss, /\.mission-summary-card\s*\{[^}]*border:\s*1px solid var\(--border\)/);
  assert.match(missionCss, /\.mission-summary-card\s*\{[^}]*border-radius:\s*var\(--radius\)/);
  assert.match(missionCss, /\.mission-summary-card:focus-visible/);
  const colors = ["active", "done", "total"].map((name) => {
    const match = missionCss.match(new RegExp("\\.mission-summary-" + name + " \\.mission-summary-number\\s*\\{\\s*color:\\s*([^;]+);"));
    assert.ok(match, name + " 数字颜色规则缺失");
    return match[1].trim().toLowerCase();
  });
  assert.equal(new Set(colors).size, 3, "进行中、已完成、总数的数字颜色应互不相同");
  assert.match(missionCss, /@media \(max-width: 1100px\)/);
  assert.match(missionCss, /flex-wrap:\s*wrap/);
  dom.window.close();
});

test("Mission 摘要覆盖首屏占位、空列表、混合状态、失败保留与恢复刷新", async (t) => {
  const deferred = { __deferred: true };
  const harness = createHarness({ initial: deferred });
  t.after(() => harness.close());

  harness.assertBoth({ active: "—", done: "—", total: "—", progress: "" });

  deferred.resolve({ missions: [], counts: { "role-1": 0 }, toolApprovals: [] });
  await waitFor(() => harness.summary(harness.desktop).active === "0", "空列表摘要未更新");
  harness.assertBoth({ active: "0", done: "0", total: "0", progress: "0%" });
  for (const badge of harness.badges()) assert.equal(badge.hidden, true, "无待办时 Permission 徽标隐藏");
  assert.ok(harness.state.charRenders >= 1, "counts 变化后应刷新角色状态");

  harness.state.currentMission = MIXED_PAYLOAD;
  await harness.poll();
  harness.assertBoth({ active: "5", done: "1", total: "6", progress: "16.67%" });
  for (const badge of harness.badges()) {
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, "2");
  }
  assert.equal(harness.window.missionUI.count("role-1"), 4);
  assert.equal(harness.window.missionUI.count("missing"), 0);

  harness.state.currentMission = new Error("network down");
  await harness.poll();
  harness.assertBoth({ active: "5", done: "1", total: "6", progress: "16.67%" });

  const queuedDone = MIXED_MISSIONS.map((item) =>
    item.id === "m2" ? { ...item, execution: "done", status: "已完成" } : item);
  harness.state.currentMission = { ...MIXED_PAYLOAD, missions: queuedDone };
  await harness.poll();
  harness.assertBoth({ active: "4", done: "2", total: "6", progress: "33.33%" });

  const allDone = queuedDone.map((item) => ({ ...item, execution: "done", status: "已完成", review: null }));
  harness.state.currentMission = { ...MIXED_PAYLOAD, missions: allDone, toolApprovals: [] };
  await harness.poll();
  harness.assertBoth({ active: "0", done: "6", total: "6", progress: "100%" });
  for (const badge of harness.badges()) assert.equal(badge.hidden, true);
});

test("两个入口打开默认列表，筛选不改变摘要，弹窗关闭时仍随轮询刷新", async (t) => {
  const harness = createHarness({ initial: MIXED_PAYLOAD, currentMission: MIXED_PAYLOAD });
  t.after(() => harness.close());
  await waitFor(() => harness.summary(harness.desktop).active === "5", "首屏摘要未更新");
  const mixedExpected = { active: "5", done: "1", total: "6", progress: "16.67%" };
  harness.assertBoth(mixedExpected);

  await harness.openFrom(harness.desktop, 6);
  const statusFilter = harness.document.querySelector('#mission-body select[aria-label="筛选 Mission 状态"]');
  assert.ok(statusFilter);
  assert.equal(statusFilter.value, "");
  statusFilter.value = "排队中";
  statusFilter.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  assert.equal(harness.document.querySelectorAll("#mission-body table tbody tr").length, 1);
  harness.assertBoth(mixedExpected);

  harness.document.querySelector("#mission-close").click();
  assert.equal(harness.dialog.open, false);
  const runningDone = MIXED_MISSIONS.map((item) =>
    item.id === "m3" ? { ...item, execution: "done", status: "已完成" } : item);
  const updatedPayload = { ...MIXED_PAYLOAD, missions: runningDone };
  harness.state.currentMission = updatedPayload;
  await harness.poll();
  const updatedExpected = { active: "4", done: "2", total: "6", progress: "33.33%" };
  harness.assertBoth(updatedExpected);

  await harness.openFrom(harness.mobile, 6);
  const statusFilterAfter = harness.document.querySelector('#mission-body select[aria-label="筛选 Mission 状态"]');
  assert.equal(statusFilterAfter.value, "", "重新打开列表应恢复默认状态筛选");
  harness.assertBoth(updatedExpected);

  const roleControl = harness.document.createElement("button");
  roleControl.dataset.missionRole = "role-1";
  roleControl.textContent = "角色入口";
  harness.document.body.append(roleControl);
  roleControl.click();
  await waitFor(() => harness.document.querySelectorAll("#mission-body table tbody tr").length === 2,
    "角色筛选后的列表未渲染");
  harness.assertBoth(updatedExpected);

  harness.state.currentMission = new Error("offline");
  await harness.poll();
  harness.assertBoth(updatedExpected);
});

test("发布页保存等待最新草稿详情加载完成，不被旧请求阻塞", async (t) => {
  const list = deferredResponse();
  const detailA = deferredResponse();
  const detailB = deferredResponse();
  const puts = [];
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse({ missions: [], counts: {}, toolApprovals: [] });
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return list.promise;
    if (pathname === "/api/missions/drafts/draft-a" && method === "GET") return detailA.promise;
    if (pathname === "/api/missions/drafts/draft-b" && method === "GET") return detailB.promise;
    if (pathname.startsWith("/api/missions/drafts/") && method === "PUT") {
      const body = JSON.parse(options.body);
      puts.push({ pathname, body });
      return jsonResponse({ ...body, id: "draft-b", version: 2, createdAt: 1, updatedAt: 200 });
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("发布 Mission")).click();
  list.resolve(jsonResponse({ drafts: [
    { id: "draft-a", title: "Draft A", updatedAt: 10 },
    { id: "draft-b", title: "Draft B", updatedAt: 20 },
  ] }));
  (await harness.button("Draft A")).click();
  await waitFor(() => harness.state.requests.some((item) => item.url.endsWith("/api/missions/drafts/draft-a")), "A 请求未开始");
  (await harness.button("保存草稿")).click();
  const save = await harness.button("保存草稿");
  assert.equal(save.disabled, true);
  (await harness.button("Draft B")).click();
  detailB.resolve(jsonResponse({
    id: "draft-b", version: 1, title: "Draft B", requirement: "B requirement", criteria: "",
    directory: "", branch: "", createdAt: 1, updatedAt: 20,
  }));
  await waitFor(() => harness.field("title")?.value === "Draft B", "B 未回填");
  await waitFor(() => puts.length === 1, "保存未在最新草稿加载完成后执行");
  assert.equal(puts[0].pathname, "/api/missions/drafts/draft-b");
  assert.equal(puts[0].body.title, "Draft B");
  assert.equal(puts[0].body.requirement, "B requirement");
  assert.equal(puts[0].body.version, 1);
  await waitFor(() => harness.panelText().includes("草稿已保存") && !save.disabled, "保存完成后按钮未恢复");
  detailA.resolve(jsonResponse({
    id: "draft-a", version: 1, title: "Draft A", requirement: "A requirement", criteria: "",
    directory: "", branch: "", createdAt: 1, updatedAt: 10,
  }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.field("title").value, "Draft B");
  assert.equal(harness.field("requirement").value, "B requirement");
});

test("侧栏首次加载失败时保留已保存草稿并显示读取失败", async (t) => {
  const list = deferredResponse();
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse({ missions: [], counts: {}, toolApprovals: [] });
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return list.promise;
    if (pathname === "/api/missions/drafts" && method === "POST") {
      const body = JSON.parse(options.body);
      return jsonResponse({ ...body, id: "draft-saved", version: 1, createdAt: 1, updatedAt: 100 });
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("发布 Mission")).click();
  assert.match(harness.panelText(), /草稿加载中/);
  harness.field("title").value = "Saved during load";
  (await harness.button("保存草稿")).click();
  await waitFor(() => harness.panelText().includes("草稿已保存") && harness.panelText().includes("Saved during load"), "保存条目未显示");
  assert.ok(harness.panelText().includes("草稿加载中"));
  list.reject(new Error("list down"));
  await waitFor(() => harness.panelText().includes("草稿读取失败：list down"), "列表失败提示未显示");
  assert.ok([...harness.document.querySelectorAll("#mission-body .mission-draft-title")]
    .some((item) => item.textContent === "Saved during load"));
  assert.ok(!harness.panelText().includes("暂无草稿"));
});

test("发布请求返回前关闭弹窗不会重新打开详情", async (t) => {
  const publish = deferredResponse();
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse({ missions: [], counts: {}, toolApprovals: [] });
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return jsonResponse({ drafts: [] });
    if (pathname === "/api/missions" && method === "POST") return publish.promise;
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("发布 Mission")).click();
  await waitFor(() => harness.field("title"), "发布表单未打开");
  harness.field("title").value = "Closed publish";
  harness.field("requirement").value = "req";
  harness.field("criteria").value = "criteria";
  (await harness.button("发布")).click();
  await waitFor(() => harness.state.requests.some((item) => item.method === "POST"
    && new URL(item.url, "http://localhost/").pathname === "/api/missions"), "发布请求未发送");
  harness.document.querySelector("#mission-close").click();
  assert.equal(harness.document.querySelector("#mission-dialog").open, false);
  publish.resolve(jsonResponse({ id: "mission-new", title: "Closed publish" }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-dialog").open, false);
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "发布 Mission");
  assert.ok(!harness.state.requests.some((item) => item.url.endsWith("/api/missions/mission-new")));
});

test("发布成功但详情读取失败时在当前详情视图显示错误", async (t) => {
  const detail = deferredResponse();
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse({ missions: [], counts: {}, toolApprovals: [] });
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return jsonResponse({ drafts: [] });
    if (pathname === "/api/missions" && method === "POST") return jsonResponse({ id: "mission-fail", title: "Fail detail" });
    if (pathname === "/api/missions/mission-fail" && method === "GET") return detail.promise;
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("发布 Mission")).click();
  await waitFor(() => harness.field("title"), "发布表单未打开");
  harness.field("title").value = "Fail detail";
  harness.field("requirement").value = "req";
  harness.field("criteria").value = "criteria";
  (await harness.button("发布")).click();
  await waitFor(() => harness.state.requests.some((item) => item.url.endsWith("/api/missions/mission-fail")), "详情请求未开始");
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "Mission 详情");
  detail.reject(new Error("detail down"));
  await waitFor(() => harness.document.querySelector("#mission-error").textContent.includes("detail down"), "详情失败提示未显示");
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "Mission 详情");
  assert.equal(harness.document.querySelector("#mission-dialog").open, true);
});

test("详情读取失败前离开视图时忽略旧错误", async (t) => {
  const detail = deferredResponse();
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse({ missions: [], counts: {}, toolApprovals: [] });
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return jsonResponse({ drafts: [] });
    if (pathname === "/api/missions" && method === "POST") return jsonResponse({ id: "mission-fail", title: "Fail detail" });
    if (pathname === "/api/missions/mission-fail" && method === "GET") return detail.promise;
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("发布 Mission")).click();
  await waitFor(() => harness.field("title"), "发布表单未打开");
  harness.field("title").value = "Fail detail";
  harness.field("requirement").value = "req";
  harness.field("criteria").value = "criteria";
  (await harness.button("发布")).click();
  await waitFor(() => harness.state.requests.some((item) => item.url.endsWith("/api/missions/mission-fail")), "详情请求未开始");
  harness.document.querySelector("#mission-close").click();
  assert.equal(harness.document.querySelector("#mission-dialog").open, false);
  detail.reject(new Error("detail down"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-dialog").open, false);
  assert.ok(!harness.document.querySelector("#mission-error").textContent.includes("detail down"));
});

function createDetailReorderHarness() {
  const pendingDetails = [];
  const listMission = {
    id: "m-same", title: "Old title", status: "已完成", execution: "done", review: null, error: null,
    directory: "/tmp/repo", branch: "main", sessionId: "sess-m-same", completions: [], dependencies: [],
  };
  const detailRecord = (title, requirement) => ({
    id: "m-same", title, requirement, criteria: "ok", status: "已完成", execution: "done",
    sessionId: "sess-m-same", repo: { directory: "/tmp/repo", branch: "main" },
    skipHumanReview: false, dependencies: [], dependencyIds: [], history: [], reviews: [], completions: [],
    updatedAt: title === "New title" ? 2 : 1,
  });
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      return jsonResponse({ missions: [listMission], counts: {}, toolApprovals: [] });
    }
    if (pathname === "/api/roles") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/m-same" && method === "GET") {
      const pending = deferredResponse();
      pendingDetails.push(pending);
      return pending.promise;
    }
    return jsonResponse({});
  });
  return { harness, pendingDetails, detailRecord };
}

test("关闭后重开同一 Mission，旧详情成功响应不会覆盖或重复渲染", async (t) => {
  const { harness, pendingDetails, detailRecord } = createDetailReorderHarness();
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("Old title")).click();
  await waitFor(() => pendingDetails.length === 1, "第一次详情请求未开始");
  harness.document.querySelector("#mission-close").click();
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("Old title")).click();
  await waitFor(() => pendingDetails.length === 2, "第二次详情请求未开始");
  pendingDetails[1].resolve(jsonResponse(detailRecord("New title", "New requirement")));
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "New title", "第二次详情未渲染");
  pendingDetails[0].resolve(jsonResponse(detailRecord("Old title", "Old requirement")));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "New title");
  assert.ok(harness.document.querySelector("#mission-body").textContent.includes("New requirement"));
  assert.ok(!harness.document.querySelector("#mission-body").textContent.includes("Old requirement"));
  assert.equal([...harness.document.querySelectorAll("#mission-body button")]
    .filter((item) => item.textContent === "返回 Mission Table").length, 1);
});

test("关闭后重开同一 Mission，旧详情失败响应不会显示到新详情", async (t) => {
  const { harness, pendingDetails, detailRecord } = createDetailReorderHarness();
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("Old title")).click();
  await waitFor(() => pendingDetails.length === 1, "第一次详情请求未开始");
  harness.document.querySelector("#mission-close").click();
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("Old title")).click();
  await waitFor(() => pendingDetails.length === 2, "第二次详情请求未开始");
  pendingDetails[1].resolve(jsonResponse(detailRecord("New title", "New requirement")));
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "New title", "第二次详情未渲染");
  pendingDetails[0].reject(new Error("old detail failed"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "New title");
  assert.ok(!harness.document.querySelector("#mission-error").textContent.includes("old detail failed"));
  assert.ok(harness.document.querySelector("#mission-body").textContent.includes("New requirement"));
});

test("Mission Table 显示编号列、三位编号与失效前置引用", async (t) => {
  const payload = {
    missions: [
      mission("m1", "done", { status: "已完成", number: 1, dependencyIds: [], dependencies: [] }),
      mission("m2", "queued", {
        status: "排队中", number: 100,
        dependencyIds: ["m1", "gone", "m3"],
        dependencies: [
          { id: "m1", title: "Mission m1", status: "已完成", execution: "done", number: 1 },
          { id: "gone", title: "前置 Mission 不可用", status: null, execution: null, number: null },
          { id: "m3", title: "Mission m3", status: "运行中", execution: "running", number: 20 },
        ],
      }),
      mission("m3", "running", { status: "运行中", number: 20, dependencyIds: [], dependencies: [] }),
    ],
    counts: { "role-1": 1 },
    toolApprovals: [],
  };
  const harness = createHarness({ initial: payload, currentMission: payload });
  t.after(() => harness.close());
  await waitFor(() => harness.summary(harness.desktop).total === "3", "编号测试摘要未更新");
  await harness.openFrom(harness.desktop, 3);
  const document = harness.document;
  const headers = [...document.querySelectorAll("#mission-body thead th")].map((node) => node.textContent);
  assert.deepEqual(headers, ["Mission", "阶段", "前置 Mission", "目标分支", "会话"]);
  const rowFor = (title) => [...document.querySelectorAll("#mission-body tbody tr")]
    .find((row) => row.querySelector("td button")?.textContent === title);
  const cellsFor = (title) => [...rowFor(title).querySelectorAll("td")];
  assert.match(cellsFor("Mission m2")[0].textContent, /M#100/);
  assert.equal(cellsFor("Mission m2")[0].querySelector("button").textContent, "Mission m2");
  assert.equal(rowFor("Mission m2").querySelector(".mission-status").textContent, "等待");
  assert.equal(cellsFor("Mission m2")[2].textContent, "M#01, 不可用, M#20");
  assert.match(cellsFor("Mission m3")[0].textContent, /M#20/);
  assert.equal(cellsFor("Mission m1")[2].textContent, "-");
  const statusSelect = document.querySelector('#mission-body select[aria-label="筛选 Mission 状态"]');
  assert.ok([...statusSelect.options].some((option) => option.value === "等待"));
  statusSelect.value = "等待";
  statusSelect.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  assert.ok(rowFor("Mission m2"));
  assert.equal(rowFor("Mission m1"), undefined);
  assert.equal(rowFor("Mission m3"), undefined);
});

function publishDependency(id, number, title, extra = {}) {
  return mission(id, "running", { status: "运行中", number, title, branch: "main", ...extra });
}

function createPublishDependencyHarness(missions, options = {}) {
  const posts = [];
  const draftSaves = [];
  const drafts = options.drafts || [];
  const draftDetails = options.draftDetails || {};
  const harness = createPublishHarness((target, method, requestOptions) => {
    const { pathname } = new URL(target, "http://localhost/");
    if (pathname === "/api/missions" && method === "GET") {
      return jsonResponse({ missions, counts: {}, toolApprovals: [] });
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/drafts" && method === "GET") return jsonResponse({ drafts });
    if (pathname === "/api/missions/drafts" && method === "POST") {
      const payload = JSON.parse(requestOptions.body);
      draftSaves.push(payload);
      return jsonResponse({ ...payload, id: "draft-saved", version: 1, createdAt: 1, updatedAt: 100 });
    }
    if (pathname.startsWith("/api/missions/drafts/") && method === "GET") {
      const id = decodeURIComponent(pathname.slice("/api/missions/drafts/".length));
      return jsonResponse(draftDetails[id]);
    }
    if (pathname === "/api/missions" && method === "POST") {
      const payload = JSON.parse(requestOptions.body);
      posts.push(payload);
      return jsonResponse({ id: "mission-created", title: payload.title });
    }
    if (pathname === "/api/missions/mission-created" && method === "GET") {
      const payload = posts[posts.length - 1] || {};
      return jsonResponse({
        id: "mission-created", title: payload.title || "created", requirement: payload.requirement || "",
        criteria: payload.criteria || "", status: "排队中", execution: "queued", sessionId: "sess-created",
        repo: { directory: payload.directory || "/tmp/repo", branch: payload.branch || "main" },
        skipHumanReview: Boolean(payload.skipHumanReview), dependencies: [], dependencyIds: payload.dependencyIds || [],
        history: [], reviews: [], completions: [], updatedAt: 1,
      });
    }
    return jsonResponse({});
  });
  return { harness, posts, draftSaves };
}

async function openPublishForm(harness) {
  harness.document.querySelector("#mission-table-open").click();
  await waitFor(() => [...harness.document.querySelectorAll("#mission-body button")]
    .some((node) => node.textContent === "发布 Mission"), "Mission Table 未渲染发布按钮");
  (await harness.button("发布 Mission")).click();
  await waitFor(() => harness.field("title"), "发布表单未打开");
}

function dependencyCheckboxes(harness) {
  return [...harness.document.querySelectorAll("#mission-body .mission-dependency-option input[type=checkbox]")];
}

function searchDependencies(harness, query) {
  const input = harness.document.querySelector('#mission-body input[aria-label="查询前置 Mission"]');
  assert.ok(input, "查询输入框不存在");
  input.value = query;
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  return input;
}

function pagerFor(harness) {
  const prev = [...harness.document.querySelectorAll("#mission-body button")]
    .find((node) => node.textContent === "上一页");
  const next = [...harness.document.querySelectorAll("#mission-body button")]
    .find((node) => node.textContent === "下一页");
  assert.ok(prev && next, "翻页按钮缺失");
  const container = prev.parentElement;
  return {
    container,
    prev,
    next,
    info: () => container.querySelector(".mission-dependency-page").textContent,
  };
}

test("发布表单前置 Mission 在 0 条和 10 条候选时直接展示且显示编号", async (t) => {
  const empty = createPublishDependencyHarness([]);
  t.after(() => empty.harness.close());
  await openPublishForm(empty.harness);
  assert.equal(empty.harness.document.querySelector("#mission-body .mission-dependency-options").textContent,
    "暂无可选 Mission");
  assert.equal(dependencyCheckboxes(empty.harness).length, 0);
  assert.equal(empty.harness.document.querySelector('#mission-body input[aria-label="查询前置 Mission"]'), null);
  assert.equal(empty.harness.document.querySelector("#mission-body .mission-dependency-pagination").hidden, true);

  const ten = Array.from({ length: 10 }, (_, index) =>
    publishDependency("dep-" + (index + 1), index + 1, "Mission title " + (index + 1)));
  const full = createPublishDependencyHarness(ten);
  t.after(() => full.harness.close());
  await openPublishForm(full.harness);
  const checkboxes = dependencyCheckboxes(full.harness);
  assert.equal(checkboxes.length, 10);
  assert.equal(full.harness.document.querySelector('#mission-body input[aria-label="查询前置 Mission"]'), null);
  assert.equal(full.harness.document.querySelector("#mission-body .mission-dependency-pagination").hidden, true);
  const firstOption = full.harness.document.querySelector("#mission-body .mission-dependency-option");
  const numberNode = firstOption.querySelector(".mission-number");
  const titleNode = firstOption.querySelector(".mission-dependency-title");
  assert.equal(numberNode.textContent, "M#01");
  assert.ok(numberNode.compareDocumentPosition(titleNode) & full.harness.window.Node.DOCUMENT_POSITION_FOLLOWING,
    "编号应显示在标题前");
  assert.ok(firstOption.textContent.indexOf("M#01") < firstOption.textContent.indexOf("Mission title 1"));
  assert.ok(firstOption.textContent.includes("main · 运行中"));
});

test("发布表单前置 Mission 超过 10 条时分页、编号完整且按钮边界正确", async (t) => {
  const missions = Array.from({ length: 10 }, (_, index) =>
    publishDependency("dep-" + (index + 1), index + 1, "Mission title " + (index + 1)));
  missions.push(publishDependency("dep-100", 100, "Mission title hundred"));
  const { harness } = createPublishDependencyHarness(missions);
  t.after(() => harness.close());
  await openPublishForm(harness);
  const search = harness.document.querySelector('#mission-body input[aria-label="查询前置 Mission"]');
  assert.ok(search, "超过 10 条时应显示查询输入框");
  assert.equal(dependencyCheckboxes(harness).length, 10);
  const pager = pagerFor(harness);
  assert.equal(pager.container.hidden, false);
  assert.match(pager.info(), /第\s*1\s*\/\s*2\s*页/);
  assert.equal(pager.prev.disabled, true);
  assert.equal(pager.next.disabled, false);
  assert.equal(pager.prev.getAttribute("type"), "button");
  assert.equal(pager.next.getAttribute("type"), "button");

  pager.next.click();
  assert.equal(dependencyCheckboxes(harness).length, 1);
  const lastOption = harness.document.querySelector("#mission-body .mission-dependency-option");
  assert.equal(lastOption.querySelector(".mission-number").textContent, "M#100");
  assert.ok(lastOption.textContent.indexOf("M#100") < lastOption.textContent.indexOf("Mission title hundred"));
  assert.match(pager.info(), /第\s*2\s*\/\s*2\s*页/);
  assert.equal(pager.prev.disabled, false);
  assert.equal(pager.next.disabled, true);

  pager.prev.click();
  assert.equal(dependencyCheckboxes(harness).length, 10);
  assert.match(pager.info(), /第\s*1\s*\/\s*2\s*页/);
});

test("发布表单搜索覆盖全部候选、回到第一页且 Enter 和翻页不触发发布", async (t) => {
  const titles = ["Alpha One", "Beta Two", "Needle Case", "Delta Four", "Epsilon Five",
    "Zeta Six", "Eta Seven", "Theta Eight", "Iota Nine", "Kappa Ten"];
  const missions = titles.map((title, index) =>
    publishDependency("dep-" + (index + 1), index + 1, title));
  missions.push(publishDependency("dep-100", 100, "Omega Hundred"));
  const { harness, posts } = createPublishDependencyHarness(missions);
  t.after(() => harness.close());
  await openPublishForm(harness);
  const pager = pagerFor(harness);

  pager.next.click();
  assert.equal(dependencyCheckboxes(harness).length, 1);

  const search = searchDependencies(harness, "m#100");
  assert.equal(dependencyCheckboxes(harness).length, 1);
  assert.equal(dependencyCheckboxes(harness)[0].value, "dep-100");
  assert.match(pager.info(), /第\s*1\s*\/\s*1\s*页/);
  assert.equal(pager.container.hidden, true, "过滤后不足两页隐藏翻页区");
  assert.equal(search.value, "m#100");

  searchDependencies(harness, "100");
  assert.equal(dependencyCheckboxes(harness).length, 1);
  assert.equal(dependencyCheckboxes(harness)[0].value, "dep-100");

  searchDependencies(harness, "01");
  assert.equal(dependencyCheckboxes(harness).length, 1);
  assert.equal(dependencyCheckboxes(harness)[0].value, "dep-1");
  assert.equal(harness.document.querySelector("#mission-body .mission-number").textContent, "M#01");

  searchDependencies(harness, "  needLE  ");
  assert.equal(dependencyCheckboxes(harness).length, 1);
  assert.equal(dependencyCheckboxes(harness)[0].value, "dep-3");
  assert.ok(harness.document.querySelector("#mission-body .mission-dependency-option").textContent.includes("Needle Case"));

  searchDependencies(harness, "not-found-any");
  assert.equal(dependencyCheckboxes(harness).length, 0);
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-options").textContent,
    "没有匹配的 Mission");
  assert.equal(search.parentElement.querySelector('input[aria-label="查询前置 Mission"]').value, "not-found-any");
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-pagination").hidden, true);

  const enterEvent = new harness.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  search.dispatchEvent(enterEvent);
  assert.equal(enterEvent.defaultPrevented, true, "搜索框 Enter 不应触发发布");
  pager.next.click();
  assert.equal(posts.length, 0, "搜索与翻页不应触发发布");

  searchDependencies(harness, "");
  assert.equal(dependencyCheckboxes(harness).length, 10);
  assert.equal(pager.container.hidden, false);
  assert.match(pager.info(), /第\s*1\s*\/\s*2\s*页/);
  assert.equal(posts.length, 0);
});

test("发布表单跨页勾选在过滤隐藏后提交仍保留已选项并排除取消项", async (t) => {
  const missions = Array.from({ length: 10 }, (_, index) =>
    publishDependency("dep-" + (index + 1), index + 1, index === 0 ? "Alpha One" : "Task " + (index + 1)));
  missions.push(publishDependency("dep-100", 100, "Hidden Candidate"));
  const { harness, posts, draftSaves } = createPublishDependencyHarness(missions, {
    drafts: [],
  });
  t.after(() => harness.close());
  await openPublishForm(harness);

  const firstPage = dependencyCheckboxes(harness);
  firstPage.find((box) => box.value === "dep-1").click();
  firstPage.find((box) => box.value === "dep-2").click();
  firstPage.find((box) => box.value === "dep-2").click();
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 1 个");

  pagerFor(harness).next.click();
  dependencyCheckboxes(harness).find((box) => box.value === "dep-100").click();
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 2 个");

  pagerFor(harness).prev.click();
  assert.equal(dependencyCheckboxes(harness).find((box) => box.value === "dep-1").checked, true);

  (await harness.button("保存草稿")).click();
  await waitFor(() => draftSaves.length === 1, "保存草稿未发送");
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 2 个");
  assert.equal(dependencyCheckboxes(harness).find((box) => box.value === "dep-1").checked, true);

  searchDependencies(harness, "alpha");
  assert.equal(dependencyCheckboxes(harness).length, 1);
  assert.equal(dependencyCheckboxes(harness)[0].value, "dep-1");
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 2 个");

  harness.field("title").value = "Dependency publish";
  harness.field("requirement").value = "req";
  harness.field("criteria").value = "criteria";
  (await harness.button("发布")).click();
  await waitFor(() => posts.length === 1, "发布请求未发送");
  assert.deepEqual(posts[0].dependencyIds, ["dep-1", "dep-100"]);
  assert.ok(!posts[0].dependencyIds.includes("dep-2"));
});

test("应用草稿后清空已勾选前置、清空查询并回到未过滤第一页", async (t) => {
  const missions = Array.from({ length: 10 }, (_, index) =>
    publishDependency("dep-" + (index + 1), index + 1, "Mission title " + (index + 1)));
  missions.push(publishDependency("dep-100", 100, "Mission title hundred"));
  const draft = {
    id: "draft-reset", version: 1, title: "Draft Reset", requirement: "draft requirement", criteria: "",
    directory: "", branch: "", createdAt: 1, updatedAt: 20,
  };
  const { harness } = createPublishDependencyHarness(missions, {
    drafts: [{ id: "draft-reset", title: "Draft Reset", updatedAt: 20 }],
    draftDetails: { "draft-reset": draft },
  });
  t.after(() => harness.close());
  await openPublishForm(harness);

  dependencyCheckboxes(harness)[0].click();
  pagerFor(harness).next.click();
  dependencyCheckboxes(harness)[0].click();
  searchDependencies(harness, "M#100");
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 2 个");

  (await harness.button("Draft Reset")).click();
  await waitFor(() => harness.field("title").value === "Draft Reset", "草稿未回填");
  const search = harness.document.querySelector('#mission-body input[aria-label="查询前置 Mission"]');
  assert.equal(search.value, "");
  assert.equal(harness.document.querySelector("#mission-body .mission-dependency-count").textContent, "已选 0 个");
  assert.equal(dependencyCheckboxes(harness).length, 10);
  assert.ok(dependencyCheckboxes(harness).every((box) => !box.checked));
  const pager = pagerFor(harness);
  assert.equal(pager.container.hidden, false);
  assert.match(pager.info(), /第\s*1\s*\/\s*2\s*页/);
  assert.equal(pager.prev.disabled, true);
  assert.equal(pager.next.disabled, false);
});

test("Mission 详情在已有会话阻塞时提示可在会话中发送处理意见", async (t) => {
  const list = [
    mission("m1", "blocked", { number: 1, title: "已有会话阻塞", status: "阻塞", error: "等待处理" }),
    mission("m2", "blocked", { number: 2, title: "未建会话阻塞", status: "阻塞", sessionId: null, error: "配置错误" }),
  ];
  const detail = (id) => {
    const item = list.find((entry) => entry.id === id);
    return {
      ...item,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      dependencyIds: [],
      dependencies: [],
      history: [],
      reviews: [],
      completions: [],
      requirement: "req",
      criteria: "crit",
    };
  };
  const harness = createPublishHarness((target, method) => {
    const { pathname } = new URL(target, "http://localhost/");
    if (pathname === "/api/missions" && method === "GET") {
      return jsonResponse({ missions: list, counts: {}, toolApprovals: [] });
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (method === "GET" && pathname.startsWith("/api/missions/")) {
      const id = decodeURIComponent(pathname.slice("/api/missions/".length));
      return jsonResponse(detail(id));
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("已有会话阻塞")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "已有会话阻塞",
    "阻塞 Mission 详情未打开");
  const text = harness.document.querySelector("#mission-body").textContent;
  assert.match(text, /会话.*处理意见/);
  assert.ok([...harness.document.querySelectorAll("#mission-body button")].some((node) => node.textContent === "打开会话"));
  assert.ok([...harness.document.querySelectorAll("#mission-body button")].some((node) => node.textContent === "重试"));

  (await harness.button("返回 Mission Table")).click();
  (await harness.button("未建会话阻塞")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "未建会话阻塞",
    "未建会话阻塞详情未打开");
  const noSessionText = harness.document.querySelector("#mission-body").textContent;
  assert.doesNotMatch(noSessionText, /会话.*处理意见/);
  assert.ok([...harness.document.querySelectorAll("#mission-body button")].some((node) => node.textContent === "修改目标"));
});

function createMissionChatHarness() {
  const roles = { Architect: { cli: "codex", id: "role-a", archived: false, model: "m" } };
  const histories = {
    "sess-mission": {
      sessionId: "sess-mission", createdAt: 1,
      messages: [{ id: "a1", role: "assistant", character: "Architect", text: "mission-source-history", timestamp: 10 }],
      lastSeq: 0, activeThinking: [], pendingApprovals: [],
    },
    "sess-other": {
      sessionId: "sess-other", createdAt: 1, messages: [], lastSeq: 0, activeThinking: [], pendingApprovals: [],
    },
    "sess-fresh-mission": {
      sessionId: "sess-fresh-mission", createdAt: 1,
      messages: [{ id: "fresh-a1", role: "assistant", character: "Architect", text: "fresh mission history", timestamp: 30 }],
      lastSeq: 0, activeThinking: [], pendingApprovals: [],
    },
  };
  const metas = {
    "sess-mission": { title: "Mission", displayTitle: "Mission", workingDirectory: "/repo", missionManaged: true },
    "sess-other": { title: "Other", displayTitle: "Other", workingDirectory: "/repo", missionManaged: false },
    "sess-fresh-mission": {
      title: "Fresh Mission", displayTitle: "Fresh Mission", workingDirectory: "/repo", missionManaged: true,
    },
  };
  const membersBySession = {
    "sess-mission": [],
    "sess-other": [{ id: "role-a", name: "Architect", cli: "codex", model: "m" }],
    "sess-fresh-mission": [],
  };
  const chatRequests = [];
  const chatHandlers = [];
  const esInstances = [];
  const heldMissionMeta = [];
  const heldMembers = [];
  const heldHistory = [];
  const holdMetaCounts = new Map();
  const holdMemberCounts = new Map();
  const holdHistoryCounts = new Map();
  const failMetaCounts = new Map();
  const failMemberCounts = new Map();
  const jsonResponse = (payload) => ({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: async () => JSON.parse(JSON.stringify(payload)),
    text: async () => JSON.stringify(payload),
  });
  const ok = (payload) => Promise.resolve(jsonResponse(payload));
  class MockEventSource {
    constructor(url) { this.url = url; this.listeners = {}; esInstances.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, data) { for (const fn of this.listeners[type] || []) fn({ data: JSON.stringify(data) }); }
    close() {}
  }
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: "http://localhost/",
    beforeParse(window) {
      window.EventSource = MockEventSource;
      window.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
      window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
      window.sessionStorage.setItem("sessionId", "sess-mission");
      window.fetch = (url, options = {}) => {
        const target = String(url);
        if (target.includes("/api/characters")) return ok({ characters: roles });
        if (target.includes("/api/history")) {
          const sessionId = new URL(target, "http://localhost/").searchParams.get("sessionId");
          const payload = histories[sessionId] || histories["sess-mission"];
          if ((holdHistoryCounts.get(sessionId) || 0) > 0) {
            holdHistoryCounts.set(sessionId, holdHistoryCounts.get(sessionId) - 1);
            return new Promise((resolve) => heldHistory.push({ sessionId, resolve, payload }));
          }
          return ok(payload);
        }
        if (target.includes("/api/sessions/") && target.includes("/members") && !target.includes("runtime-metrics")) {
          const sessionId = target.split("/api/sessions/")[1].split("/")[0];
          if ((failMemberCounts.get(sessionId) || 0) > 0) {
            failMemberCounts.set(sessionId, failMemberCounts.get(sessionId) - 1);
            return Promise.reject(new Error("members failed"));
          }
          const payload = { members: membersBySession[sessionId] || [] };
          if ((holdMemberCounts.get(sessionId) || 0) > 0) {
            holdMemberCounts.set(sessionId, holdMemberCounts.get(sessionId) - 1);
            return new Promise((resolve) => heldMembers.push({ sessionId, resolve, payload }));
          }
          return ok(payload);
        }
        if (target.includes("/api/sessions/") && target.includes("skill-traces")) return ok({ traces: [] });
        if (target.includes("/api/sessions/") && target.includes("runtime-metrics")) return ok({});
        if (/\/api\/sessions\/[^/]+$/.test(target)) {
          const sessionId = target.split("/").pop();
          if ((failMetaCounts.get(sessionId) || 0) > 0) {
            failMetaCounts.set(sessionId, failMetaCounts.get(sessionId) - 1);
            return Promise.reject(new Error("meta failed"));
          }
          const payload = { session: metas[sessionId] || metas["sess-mission"], members: membersBySession[sessionId] || [] };
          if ((holdMetaCounts.get(sessionId) || 0) > 0) {
            holdMetaCounts.set(sessionId, holdMetaCounts.get(sessionId) - 1);
            return new Promise((resolve) => heldMissionMeta.push({ sessionId, resolve, payload }));
          }
          return ok(payload);
        }
        if (target.endsWith("/api/skills")) return ok({ skills: [], config: null });
        if (target.includes("/skill-traces")) return ok({ traces: [] });
        if (target.endsWith("/api/sessions")) return ok({ sessions: [] });
        if (target.endsWith("/api/chat")) {
          chatRequests.push(JSON.parse(options.body));
          return new Promise((resolve, reject) => chatHandlers.push({ resolve, reject }));
        }
        return ok({});
      };
    },
  });
  dom.window.eval(appJs);
  const document = dom.window.document;
  const input = () => document.querySelector("#message-input");
  const userNodes = () => [...document.querySelectorAll("#messages .message.user")];
  async function boot() {
    await waitFor(() => document.querySelector("#chat-title-text")?.textContent === "Mission", "Mission 会话未加载");
    return esInstances[esInstances.length - 1];
  }
  function resolveChat(payload) {
    const handler = chatHandlers.shift();
    handler.resolve(jsonResponse(payload));
  }
  function loseChat() {
    const handler = chatHandlers.shift();
    handler.reject(new Error("network lost"));
  }
  function holdNextMeta(sessionId) {
    holdMetaCounts.set(sessionId, (holdMetaCounts.get(sessionId) || 0) + 1);
  }
  function holdNextMissionMeta() {
    holdNextMeta("sess-mission");
  }
  function holdNextMembers(sessionId) {
    holdMemberCounts.set(sessionId, (holdMemberCounts.get(sessionId) || 0) + 1);
  }
  function failNextMeta(sessionId) {
    failMetaCounts.set(sessionId, (failMetaCounts.get(sessionId) || 0) + 1);
  }
  function holdNextHistory(sessionId) {
    holdHistoryCounts.set(sessionId, (holdHistoryCounts.get(sessionId) || 0) + 1);
  }
  function releaseHeldHistory(sessionId) {
    const index = sessionId ? heldHistory.findIndex((entry) => entry.sessionId === sessionId) : 0;
    if (index < 0) return false;
    const [entry] = heldHistory.splice(index, 1);
    entry.resolve(jsonResponse(entry.payload));
    return true;
  }
  function failNextMembers(sessionId) {
    failMemberCounts.set(sessionId, (failMemberCounts.get(sessionId) || 0) + 1);
  }
  function releaseHeldMeta(sessionId) {
    const index = sessionId ? heldMissionMeta.findIndex((entry) => entry.sessionId === sessionId) : 0;
    if (index < 0) return false;
    const [entry] = heldMissionMeta.splice(index, 1);
    entry.resolve(jsonResponse(entry.payload));
    return true;
  }
  function releaseHeldMembers(sessionId) {
    const index = sessionId ? heldMembers.findIndex((entry) => entry.sessionId === sessionId) : 0;
    if (index < 0) return false;
    const [entry] = heldMembers.splice(index, 1);
    entry.resolve(jsonResponse(entry.payload));
    return true;
  }
  function releaseHeldMissionMeta() {
    return releaseHeldMeta();
  }
  function failHeldMeta(sessionId, status = 503) {
    const index = sessionId ? heldMissionMeta.findIndex((entry) => entry.sessionId === sessionId) : 0;
    if (index < 0) return false;
    const [entry] = heldMissionMeta.splice(index, 1);
    entry.resolve({
      ok: false, status,
      headers: { get: () => "application/json" },
      json: async () => ({ error: "load failed" }),
      text: async () => JSON.stringify({ error: "load failed" }),
    });
    return true;
  }
  return {
    dom, window: dom.window, document, histories, chatRequests, chatHandlers, esInstances,
    heldMissionMeta, heldMembers, heldHistory, input, userNodes, boot, resolveChat, loseChat,
    holdNextMeta, releaseHeldMeta, holdNextMissionMeta, holdNextMembers,
    failNextMeta, failNextMembers, failHeldMeta, releaseHeldMembers, releaseHeldMissionMeta,
    holdNextHistory, releaseHeldHistory,
    close() { dom.window.close(); },
  };
}

test("Mission 会话按 requestId 关联待发消息并按服务端消息 ID 去重", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  const es = await harness.boot();
  const input = harness.input();

  input.value = "同一文本";
  const first = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "本地请求未发出");
  assert.equal(typeof harness.chatRequests[0].requestId, "string");
  es.emit("mission-message", {
    id: "other-id", source: "human", text: "同一文本", timestamp: 1001, requestId: "other-request",
  });
  assert.equal(harness.userNodes().length, 2, "另一客户端的同文消息应单独显示");
  harness.resolveChat({ messageId: "local-id", timestamp: 1002, mentions: [], resumed: false });
  await first;
  assert.equal(harness.userNodes().length, 2, "本地回执不能移除另一客户端的同文消息");
  assert.deepEqual(harness.userNodes().map((node) => node.dataset.msgId).sort(), ["local-id", "other-id"]);

  input.value = "自己的消息";
  const second = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "第二个本地请求未发出");
  const ownRequest = harness.chatRequests[1];
  es.emit("mission-message", {
    id: "own-id", source: "human", text: "自己的消息", timestamp: 1003, requestId: ownRequest.requestId,
  });
  assert.equal(harness.userNodes().length, 3, "自身 SSE 应复用对应的乐观气泡");
  harness.resolveChat({ messageId: "own-id", timestamp: 1003, mentions: [], resumed: false });
  await second;
  assert.equal(harness.userNodes().length, 3);
  assert.equal(harness.userNodes()[2].dataset.msgId, "own-id");
});

test("Mission 会话在重建历史或切换会话后补渲染迟到的消息确认", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  const es = await harness.boot();
  const input = harness.input();

  input.value = "重建后迟到SSE";
  const lateSse = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "迟到 SSE 请求未发出");
  const sseRequest = harness.chatRequests[0];
  await harness.window.loadHistory();
  assert.equal(harness.userNodes().length, 0, "历史重建应移除乐观气泡");
  es.emit("mission-message", {
    id: "late-sse-id", source: "human", text: "重建后迟到SSE", timestamp: 1004, requestId: sseRequest.requestId,
  });
  assert.equal(harness.userNodes().length, 1, "迟到的 SSE 应补渲染缺失气泡");
  assert.equal(harness.userNodes()[0].dataset.msgId, "late-sse-id");
  assert.equal(harness.userNodes()[0].querySelector(".bubble").textContent, "重建后迟到SSE");
  harness.resolveChat({ messageId: "late-sse-id", timestamp: 1004, mentions: [], resumed: false });
  await lateSse;
  assert.equal(harness.userNodes().length, 1);

  input.value = "重建后迟到回执";
  const lateReceipt = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "迟到回执请求未发出");
  await harness.window.loadHistory();
  assert.equal(harness.userNodes().length, 0);
  harness.resolveChat({ messageId: "late-http-id", timestamp: 1005, mentions: [], resumed: false });
  await lateReceipt;
  assert.equal(harness.userNodes().length, 1, "迟到的 HTTP 回执应补渲染缺失气泡");
  assert.equal(harness.userNodes()[0].dataset.msgId, "late-http-id");
  assert.equal(harness.userNodes()[0].querySelector(".bubble").textContent, "重建后迟到回执");

  input.value = "跨会话消息";
  const crossing = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 3, "跨会话请求未发出");
  await harness.window.switchSession("sess-other");
  harness.resolveChat({ messageId: "cross-id", timestamp: 1006, mentions: [], resumed: true });
  await crossing;
  assert.equal(harness.userNodes().length, 0, "旧会话回执不得更新当前会话");
  assert.doesNotMatch(harness.document.querySelector("#messages").textContent, /当前阶段已重新排队/);
  harness.histories["sess-mission"].messages.push({
    id: "cross-id", role: "user", source: "human", text: "跨会话消息", timestamp: 1006,
  });
  await harness.window.switchSession("sess-mission");
  await waitFor(() => harness.userNodes().length === 1, "切回会话后历史未显示已保存消息");
  assert.equal(harness.userNodes()[0].dataset.msgId, "cross-id");
});

test("Mission 发送成功后的迟到元数据不覆盖已切换的普通会话", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  harness.holdNextMissionMeta();
  input.value = "Mission 消息";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "Mission 消息未发出");
  harness.resolveChat({ messageId: "mission-id", timestamp: 2000, mentions: [], resumed: false });
  await sending;
  await waitFor(() => harness.heldMissionMeta.length === 1, "发送成功后的会话元数据请求未发出");

  await harness.window.switchSession("sess-other");
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");
  assert.equal(input.placeholder, "输入消息... (@ 召唤角色)");
  assert.equal(input.disabled, false);
  harness.releaseHeldMissionMeta();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");
  assert.equal(input.placeholder, "输入消息... (@ 召唤角色)");
  assert.equal(input.disabled, false);

  input.value = "@所有人 下一条";
  const normalSend = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "普通会话消息未发出");
  const normalRequest = harness.chatRequests[1];
  assert.equal(normalRequest.sessionId, "sess-other");
  assert.equal(normalRequest.text, "@Architect 下一条");
  assert.equal(Object.prototype.hasOwnProperty.call(normalRequest, "requestId"), false);
  harness.resolveChat({
    messageId: "normal-id", mentions: [{ character: "Architect", prompt: "下一条" }], timestamp: 2001,
  });
  await normalSend;
});

test("Mission 并发发送失败后分别保留文本与原请求 ID 供重试", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  const es = await harness.boot();
  const input = harness.input();

  input.value = "第一条";
  const first = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "第一条消息未发出");
  input.value = "第二条";
  const second = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "第二条消息未发出");
  const firstRequest = harness.chatRequests[0];
  const secondRequest = harness.chatRequests[1];
  assert.notEqual(firstRequest.requestId, secondRequest.requestId);

  harness.loseChat();
  await first;
  harness.loseChat();
  await second;
  assert.equal(input.value, "第一条", "失败后输入框应保留首条待重试文本");

  es.emit("mission-message", {
    id: "first-id", source: "human", text: "第一条", timestamp: 3001, requestId: firstRequest.requestId,
  });
  assert.equal(harness.userNodes().length, 1);

  const retryFirst = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 3, "第一条重试未发出");
  assert.equal(harness.chatRequests[2].text, "第一条");
  assert.equal(harness.chatRequests[2].requestId, firstRequest.requestId);
  harness.resolveChat({ messageId: "first-id", timestamp: 3001, mentions: [], resumed: false });
  await retryFirst;
  assert.equal(harness.userNodes().length, 1);
  assert.equal(harness.userNodes()[0].dataset.msgId, "first-id");

  input.value = "第二条";
  const retrySecond = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 4, "第二条重试未发出");
  assert.equal(harness.chatRequests[3].text, "第二条");
  assert.equal(harness.chatRequests[3].requestId, secondRequest.requestId);
  harness.resolveChat({ messageId: "second-id", timestamp: 3002, mentions: [], resumed: false });
  await retrySecond;
  assert.equal(harness.userNodes().length, 2);
});

test("切换会话目标元数据就绪前不接受发送，两个切换方向使用目标规则", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  harness.holdNextMeta("sess-other");
  const switchingToNormal = harness.window.switchSession("sess-other");
  await waitFor(() => harness.heldMissionMeta.length === 1, "普通会话元数据请求未发出");
  assert.equal(input.disabled, true, "目标元数据就绪前输入框应禁用");
  input.value = "@所有人 下一条";
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "目标元数据就绪前不得发送");
  assert.equal(input.value, "@所有人 下一条", "未发送时应保留输入文本");
  harness.releaseHeldMeta("sess-other");
  await switchingToNormal;
  assert.equal(input.disabled, false);
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");

  input.value = "@所有人 下一条";
  const normalSend = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "普通会话消息未发出");
  assert.equal(harness.chatRequests[0].sessionId, "sess-other");
  assert.equal(harness.chatRequests[0].text, "@Architect 下一条");
  assert.equal(Object.prototype.hasOwnProperty.call(harness.chatRequests[0], "requestId"), false);
  harness.resolveChat({ messageId: "normal-id", mentions: [{ character: "Architect", prompt: "下一条" }], timestamp: 4001 });
  await normalSend;

  harness.holdNextMeta("sess-mission");
  const switchingToMission = harness.window.switchSession("sess-mission");
  await waitFor(() => harness.heldMissionMeta.length === 1, "Mission 会话元数据请求未发出");
  assert.equal(input.disabled, true);
  input.value = "@所有人 原样保存";
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 1, "Mission 元数据就绪前不得发送");
  assert.equal(input.value, "@所有人 原样保存");
  harness.releaseHeldMeta("sess-mission");
  await switchingToMission;
  assert.equal(input.disabled, false);
  assert.match(input.placeholder, /阻塞时发送消息可重试当前阶段/);

  input.value = "@所有人 原样保存";
  const missionSend = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "Mission 会话消息未发出");
  assert.equal(harness.chatRequests[1].sessionId, "sess-mission");
  assert.equal(harness.chatRequests[1].text, "@所有人 原样保存");
  assert.equal(typeof harness.chatRequests[1].requestId, "string");
  harness.resolveChat({ messageId: "mission-id", timestamp: 4002, mentions: [], resumed: false });
  await missionSend;
});

test("被后续切换替代的 Mission 切回不会恢复失败草稿到普通会话", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  input.value = "Mission 失败草稿";
  const failing = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "Mission 消息未发出");
  await harness.window.switchSession("sess-other");
  harness.loseChat();
  await failing;
  assert.equal(input.value, "", "Mission 发送失败不应写入当前普通会话输入框");

  harness.holdNextMeta("sess-mission");
  const staleSwitch = harness.window.switchSession("sess-mission");
  await waitFor(() => harness.heldMissionMeta.length === 1, "切回 Mission 元数据请求未发出");
  assert.equal(input.disabled, true);
  await harness.window.switchSession("sess-other");
  assert.equal(input.disabled, false);
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");
  assert.equal(input.value, "");

  harness.releaseHeldMeta("sess-mission");
  await staleSwitch;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");
  assert.equal(input.placeholder, "输入消息... (@ 召唤角色)");
  assert.equal(input.value, "", "被替代的旧切换不得把 Mission 失败草稿填入普通会话");
  assert.equal(harness.userNodes().length, 0);
});

test("目标会话成员加载完成前不接受发送", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  harness.holdNextMembers("sess-other");
  const switching = harness.window.switchSession("sess-other");
  await waitFor(() => harness.heldMembers.length === 1, "普通会话成员请求未发出");
  assert.equal(input.disabled, true, "成员未加载完成时不应开放发送");
  input.value = "@所有人 下一条";
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "成员未就绪时不得提交消息");
  assert.equal(input.value, "@所有人 下一条");
  harness.releaseHeldMembers("sess-other");
  await switching;
  assert.equal(input.disabled, false);
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Other");

  input.value = "@所有人 下一条";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "普通会话消息未发出");
  assert.equal(harness.chatRequests[0].text, "@Architect 下一条");
  assert.equal(Object.prototype.hasOwnProperty.call(harness.chatRequests[0], "requestId"), false);
  harness.resolveChat({ messageId: "members-id", mentions: [{ character: "Architect", prompt: "下一条" }], timestamp: 5001 });
  await sending;
});

test("切入 Mission 元数据失败时保留文本并可在重试后按 Mission 规则发送", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  await harness.window.switchSession("sess-other");
  input.value = "@所有人 原样保存";
  harness.failNextMeta("sess-mission");
  await harness.window.switchSession("sess-mission");
  assert.equal(input.value, "", "普通会话草稿不得随切入带入 Mission");
  assert.match(input.placeholder, /重试/);
  assert.equal(harness.chatRequests.length, 0);

  input.value = "@所有人 原样保存";
  harness.failNextMeta("sess-mission");
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "元数据仍失败时不得发送");
  assert.equal(input.value, "@所有人 原样保存");

  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "元数据恢复后 Mission 消息未发出");
  assert.equal(harness.chatRequests[0].sessionId, "sess-mission");
  assert.equal(harness.chatRequests[0].text, "@所有人 原样保存");
  assert.equal(typeof harness.chatRequests[0].requestId, "string");
  harness.resolveChat({ messageId: "retry-meta-id", timestamp: 5002, mentions: [], resumed: false });
  await sending;
});

test("Mission 失败草稿按会话保存并在切出切回时恢复", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  input.value = "Mission 失败草稿";
  const failing = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "Mission 消息未发出");
  harness.loseChat();
  await failing;
  assert.equal(input.value, "Mission 失败草稿");

  await harness.window.switchSession("sess-other");
  assert.equal(input.value, "", "Mission 失败草稿不得出现在普通会话输入框");
  await harness.window.switchSession("sess-mission");
  assert.equal(input.value, "Mission 失败草稿", "切回 Mission 应恢复其失败草稿");
});

test("普通会话与 Mission 草稿按会话隔离，目标无草稿清空并恢复原草稿", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  await harness.window.switchSession("sess-other");
  input.value = "@Architect 普通会话草稿";
  await harness.window.switchSession("sess-mission");
  assert.equal(input.value, "", "切入无草稿的 Mission 应清空普通会话来源草稿");
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "空输入不得提交到 Mission");
  await harness.window.switchSession("sess-other");
  assert.equal(input.value, "@Architect 普通会话草稿", "返回普通会话应恢复原草稿");
});

test("元数据失败后重试发送会恢复目标历史与 SSE 连接", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  harness.histories["sess-other"].messages = [
    { id: "other-a1", role: "assistant", character: "Architect", text: "普通会话历史", timestamp: 20 },
  ];
  await harness.window.switchSession("sess-other");
  await waitFor(() => harness.document.querySelector("#messages").textContent.includes("普通会话历史"),
    "普通会话历史未加载");
  const esBefore = harness.esInstances.length;

  harness.failNextMeta("sess-mission");
  await harness.window.switchSession("sess-mission");
  assert.match(input.placeholder, /重试/);
  input.value = "重试后的 Mission 消息";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "元数据恢复后的消息未发出");
  await waitFor(() => harness.document.querySelector("#messages").textContent.includes("mission-source-history"),
    "重试后未加载 Mission 历史");
  assert.doesNotMatch(harness.document.querySelector("#messages").textContent, /普通会话历史/);
  const latestEs = harness.esInstances[harness.esInstances.length - 1];
  assert.ok(harness.esInstances.length > esBefore, "重试后应重新建立 SSE 连接");
  assert.ok(latestEs.url.includes("sessionId=sess-mission"), "新 SSE 应连接到目标 Mission 会话");
  assert.equal(harness.chatRequests[0].sessionId, "sess-mission");
  assert.equal(harness.chatRequests[0].text, "重试后的 Mission 消息");
  assert.equal(typeof harness.chatRequests[0].requestId, "string");
  harness.resolveChat({ messageId: "retry-history-id", timestamp: 5003, mentions: [], resumed: true });
  await sending;
  assert.match(harness.document.querySelector("#messages").textContent, /当前阶段已重新排队/);
});

test("首次切入未缓存 Mission 后快速切走不会把普通会话草稿存成 Mission 草稿", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  await harness.window.switchSession("sess-other");
  input.value = "@Architect 普通会话草稿";
  harness.holdNextMeta("sess-fresh-mission");
  const firstSwitch = harness.window.switchSession("sess-fresh-mission");
  await waitFor(() => harness.heldMissionMeta.length === 1, "首次 Mission 元数据请求未发出");
  assert.equal(input.value, "", "切入未缓存 Mission 应立即清空来源草稿");

  await harness.window.switchSession("sess-other");
  assert.equal(input.value, "@Architect 普通会话草稿", "提前切回普通会话应恢复原草稿");
  harness.releaseHeldMeta("sess-fresh-mission");
  await firstSwitch;

  await harness.window.switchSession("sess-fresh-mission");
  assert.equal(input.value, "", "再次打开该 Mission 时不得出现普通会话草稿");
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "普通会话草稿不得提交到该 Mission");
  await harness.window.switchSession("sess-other");
  assert.equal(input.value, "@Architect 普通会话草稿", "返回普通会话仍应恢复原草稿");
});

test("首次加载失败的 Mission 切回无草稿普通会话时清空重试输入", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();

  await harness.window.switchSession("sess-other");
  harness.failNextMeta("sess-fresh-mission");
  await harness.window.switchSession("sess-fresh-mission");
  assert.equal(input.value, "");
  input.value = "@Architect 处理意见";

  await harness.window.switchSession("sess-other");
  assert.equal(input.value, "", "Mission 的处理意见不得带入无草稿的普通会话");
  await harness.window.sendMessage();
  assert.equal(harness.chatRequests.length, 0, "普通会话不得提交 Mission 的处理意见");

  await harness.window.switchSession("sess-fresh-mission");
  assert.equal(input.value, "@Architect 处理意见", "切回 Mission 应恢复其草稿");
});

test("切换时同步清除来源会话内容，元数据失败在目标显示加载失败状态", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  await waitFor(() => harness.document.querySelector("#messages").textContent.includes("mission-source-history"),
    "来源 Mission 历史未渲染");

  harness.failNextMeta("sess-other");
  const switching = harness.window.switchSession("sess-other");
  assert.ok(!harness.document.querySelector("#messages").textContent.includes("mission-source-history"),
    "切换开始时应同步清除来源会话内容");
  await switching;
  assert.match(input.placeholder, /重试/);
  assert.ok(!harness.document.querySelector("#messages").textContent.includes("mission-source-history"));
  assert.match(harness.document.querySelector("#messages").textContent, /加载失败|重试/);

  await harness.window.switchSession("sess-other");
  assert.equal(input.placeholder, "输入消息... (@ 召唤角色)");
  assert.ok(!harness.document.querySelector("#messages").textContent.includes("mission-source-history"));
});

test("A→B→A 后首次加载的旧元数据 503 不覆盖已就绪的 A 会话", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  await harness.window.switchSession("sess-other");

  harness.holdNextMeta("sess-fresh-mission");
  const firstOpen = harness.window.switchSession("sess-fresh-mission");
  await waitFor(() => harness.heldMissionMeta.length === 1, "首次 Mission 元数据请求未发出");
  await harness.window.switchSession("sess-other");
  await harness.window.switchSession("sess-fresh-mission");
  await waitFor(() => harness.document.querySelector("#messages").textContent.includes("fresh mission history"),
    "第二次加载 Mission 历史未显示");
  assert.equal(input.disabled, false);
  assert.match(input.placeholder, /阻塞时发送消息可重试当前阶段/);

  harness.failHeldMeta("sess-fresh-mission", 503);
  await firstOpen;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Fresh Mission");
  assert.equal(input.disabled, false);
  assert.match(input.placeholder, /阻塞时发送消息可重试当前阶段/);
  assert.doesNotMatch(input.placeholder, /加载失败/);

  input.value = "@所有人 保留";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "旧响应后 Mission 消息未发出");
  assert.equal(harness.chatRequests[0].sessionId, "sess-fresh-mission");
  assert.equal(harness.chatRequests[0].text, "@所有人 保留");
  assert.equal(typeof harness.chatRequests[0].requestId, "string");
  harness.resolveChat({ messageId: "fresh-ok", timestamp: 6001, mentions: [], resumed: false });
  await sending;
});

test("A→B→A 后旧历史快照不覆盖已确认消息且不重建 SSE", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  await harness.window.switchSession("sess-other");

  harness.holdNextHistory("sess-mission");
  const oldSwitch = harness.window.switchSession("sess-mission");
  await waitFor(() => harness.heldHistory.length === 1, "首次 Mission 历史请求未发出");
  await harness.window.switchSession("sess-other");
  await harness.window.switchSession("sess-mission");
  await waitFor(() => harness.document.querySelector("#messages").textContent.includes("mission-source-history"),
    "第二次 Mission 历史未加载");

  input.value = "新确认消息";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "Mission 消息未发出");
  harness.resolveChat({ messageId: "confirmed-id", timestamp: 7001, mentions: [], resumed: false });
  await sending;
  assert.equal(harness.userNodes().length, 1);
  assert.equal(harness.userNodes()[0].dataset.msgId, "confirmed-id");
  const esCount = harness.esInstances.length;
  const currentEs = harness.esInstances[harness.esInstances.length - 1];

  harness.releaseHeldHistory("sess-mission");
  await oldSwitch;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.userNodes().length, 1, "旧历史快照不得抹掉已确认消息");
  assert.equal(harness.userNodes()[0].dataset.msgId, "confirmed-id");
  assert.match(harness.document.querySelector("#messages").textContent, /新确认消息/);
  assert.equal(harness.esInstances.length, esCount, "旧切换不得重建 SSE");
  assert.equal(harness.esInstances[harness.esInstances.length - 1], currentEs);
});

test("第二次进入 Mission 元数据失败时旧历史快照不覆盖加载失败提示", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  await harness.window.switchSession("sess-other");

  harness.holdNextHistory("sess-mission");
  const oldSwitch = harness.window.switchSession("sess-mission");
  await waitFor(() => harness.heldHistory.length === 1, "首次 Mission 历史请求未发出");
  await harness.window.switchSession("sess-other");
  harness.failNextMeta("sess-mission");
  await harness.window.switchSession("sess-mission");
  assert.match(harness.document.querySelector("#messages").textContent, /加载失败/);
  assert.match(input.placeholder, /重试/);

  harness.releaseHeldHistory("sess-mission");
  await oldSwitch;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const text = harness.document.querySelector("#messages").textContent;
  assert.match(text, /加载失败/, "旧历史快照不得覆盖加载失败提示");
  assert.ok(!text.includes("mission-source-history"), "失败状态不得重新渲染来源历史");
  assert.match(input.placeholder, /重试/);
});

test("旧 SSE resync 在切换代次变化后不重连，也不覆盖失败目标状态", async (t) => {
  const harness = createMissionChatHarness();
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  const es1 = harness.esInstances[harness.esInstances.length - 1];
  harness.histories["sess-other"].lastSeq = 17;

  harness.holdNextHistory("sess-mission");
  es1.emit("resync", {});
  await waitFor(() => harness.heldHistory.length === 1, "resync 历史请求未发出");
  await harness.window.switchSession("sess-other");
  harness.failNextMeta("sess-mission");
  await harness.window.switchSession("sess-mission");
  assert.match(input.placeholder, /重试/);
  assert.match(harness.document.querySelector("#messages").textContent, /加载失败/);
  const esCount = harness.esInstances.length;

  harness.releaseHeldHistory("sess-mission");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.esInstances.length, esCount, "旧 resync 不应新建 SSE 连接");
  assert.ok(harness.esInstances.every((instance) =>
    !instance.url.includes("sessionId=sess-mission&afterSeq=17")), "不得复用 B 的游标重连 A");
  assert.match(harness.document.querySelector("#messages").textContent, /加载失败/);
  assert.ok(!harness.document.querySelector("#messages").textContent.includes("mission-source-history"));
});
