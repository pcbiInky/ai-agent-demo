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
  assert.match(text, /可在会话中向角色确认问题。准备继续后，在此点击重试。/);
  assert.doesNotMatch(text, /发送消息将重试当前阶段/);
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

function createMissionChatHarness(options = {}) {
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
    "sess-mission": {
      title: "Mission", displayTitle: "Mission", workingDirectory: "/repo", missionManaged: true,
      ...(options.missionMeta || {}),
    },
    "sess-other": { title: "Other", displayTitle: "Other", workingDirectory: "/repo", missionManaged: false },
    "sess-fresh-mission": {
      title: "Fresh Mission", displayTitle: "Fresh Mission", workingDirectory: "/repo", missionManaged: true,
    },
  };
  const membersBySession = {
    "sess-mission": options.missionMembers || [],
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

test("Mission @ 提示只展示 Mission 配置且未归档的角色", async (t) => {
  const harness = createMissionChatHarness({
    missionMeta: { missionRoles: ["role-a"] },
    missionMembers: [
      { id: "role-a", name: "Architect", cli: "codex", model: "m", archived: false },
      { id: "role-extra", name: "Outsider", cli: "codex", model: "m", archived: false },
      { id: "role-archived", name: "Archived", cli: "codex", model: "m", archived: true },
    ],
  });
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  input.value = "@";
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  await waitFor(() => harness.document.querySelectorAll("#mention-hints .hint-chip").length > 0,
    "Mission @ 提示未渲染");
  assert.deepEqual([...harness.document.querySelectorAll("#mention-hints .hint-chip")].map((chip) => chip.textContent),
    ["@Architect"]);
  assert.equal(harness.document.querySelector("#mention-hints").classList.contains("hidden"), false);
});

test("Mission @ 提示直接使用 Mission 配置角色，角色移出会话成员后仍然可选", async (t) => {
  const harness = createMissionChatHarness({
    missionMeta: {
      missionRoles: ["role-a"],
      missionRoleMembers: [
        { id: "role-a", name: "Architect", cli: "codex", model: "m", archived: false },
        { id: "role-archived", name: "Archived", cli: "codex", model: "m", archived: true },
      ],
    },
    missionMembers: [],
  });
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  input.value = "请解释 @";
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  await waitFor(() => harness.document.querySelectorAll("#mention-hints .hint-chip").length > 0,
    "Mission 配置角色 @ 提示未渲染");
  assert.deepEqual([...harness.document.querySelectorAll("#mention-hints .hint-chip")].map((chip) => chip.textContent),
    ["@Architect"]);
});

test("Mission @ 提示只在消息开头出现，点击选项会把目标放到开头", async (t) => {
  const architect = { id: "role-a", name: "Architect", cli: "codex", model: "m", archived: false };
  const developer = { id: "role-d", name: "Developer", cli: "codex", model: "m", archived: false };
  const harness = createMissionChatHarness({
    missionMeta: { missionRoleMembers: [architect, developer] },
    missionMembers: [architect, developer],
  });
  t.after(() => harness.close());
  await harness.boot();
  const input = harness.input();
  const hints = harness.document.querySelector("#mention-hints");
  input.value = "请解释 @";
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  assert.equal(hints.classList.contains("hidden"), true, "正文中间的 @ 不应展示 Mission 选项");
  input.value = "@";
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  assert.equal(hints.classList.contains("hidden"), false);
  const developerChip = [...hints.querySelectorAll(".hint-chip")].find((chip) => chip.textContent === "@Developer");
  assert.ok(developerChip, "缺少 Developer 选项");
  developerChip.click();
  assert.equal(input.value, "@Developer ");
  input.value += "请解释";
  const sending = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 1, "Mission 消息未发出");
  assert.equal(harness.chatRequests[0].text, "@Developer 请解释");
  harness.resolveChat({ messageId: "mention-target-id", timestamp: 8001, mentions: [], resumed: false });
  await sending;

  input.value = "请解释阻塞原因";
  input.focus();
  input.setSelectionRange(0, 0);
  input.value = "@" + input.value;
  input.setSelectionRange(1, 1);
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  assert.equal(hints.classList.contains("hidden"), false);
  [...hints.querySelectorAll(".hint-chip")].find((chip) => chip.textContent === "@Developer").click();
  assert.equal(input.value, "@Developer 请解释阻塞原因");
  const draftSend = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 2, "已有草稿的 Mission 消息未发出");
  assert.equal(harness.chatRequests[1].text, "@Developer 请解释阻塞原因");
  harness.resolveChat({ messageId: "mention-draft-id", timestamp: 8002, mentions: [], resumed: false });
  await draftSend;

  input.value = "说明 @ 结尾";
  input.setSelectionRange(0, 0);
  [...hints.querySelectorAll(".hint-chip")].find((chip) => chip.textContent === "@Developer").click();
  assert.equal(input.value, "@Developer 说明 @ 结尾");

  input.value = "请解释阻塞原因 @";
  input.focus();
  input.setSelectionRange(0, 0);
  input.value = "@" + input.value;
  input.setSelectionRange(1, 1);
  input.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  assert.equal(hints.classList.contains("hidden"), false);
  input.setSelectionRange(input.value.length, input.value.length);
  [...hints.querySelectorAll(".hint-chip")].find((chip) => chip.textContent === "@Developer").click();
  assert.equal(input.value, "@Developer 请解释阻塞原因 @");
  const movedCursorSend = harness.window.sendMessage();
  await waitFor(() => harness.chatRequests.length === 3, "移动光标后的 Mission 消息未发出");
  assert.equal(harness.chatRequests[2].text, "@Developer 请解释阻塞原因 @");
  harness.resolveChat({ messageId: "mention-moved-id", timestamp: 8003, mentions: [], resumed: false });
  await movedCursorSend;
});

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
  assert.equal(input.placeholder, "输入消息与 Mission 角色讨论");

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
  assert.doesNotMatch(harness.document.querySelector("#messages").textContent, /当前阶段已重新排队/);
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
  assert.equal(input.placeholder, "输入消息与 Mission 角色讨论");

  harness.failHeldMeta("sess-fresh-mission", 503);
  await firstOpen;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#chat-title-text").textContent, "Fresh Mission");
  assert.equal(input.disabled, false);
  assert.equal(input.placeholder, "输入消息与 Mission 角色讨论");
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

function errorResponse(status, payload) {
  return {
    ok: false, status,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

test("Mission 修改需求入口随轮询更新，提交禁用按钮、失败保留输入并打开返回详情", async (t) => {
  let dashboardState = {
    missions: [{
      ...mission("m1", "running", { number: 1, title: "运行中的需求" }),
      requirementRevision: 2,
      canRepublish: false,
      republishBlockedReason: "当前角色仍在运行，请先暂停并等待进程收尾后再修改需求",
      followUpMissionId: null,
      previousMissionId: null,
      review: { id: "review-old", kind: "design" },
    }],
    counts: {}, toolApprovals: [],
  };
  const detailFor = (id) => {
    if (id === "m-returned") {
      return {
        ...mission("m-returned", "queued", { number: 2, title: "后续 Mission 详情", sessionId: null }),
        repo: { directory: "/tmp/repo", branch: "main" },
        skipHumanReview: false,
        requirement: "New requirement from form",
        criteria: "New criteria from form",
        requirementRevision: 1,
        requirementHistory: [],
        dependencyIds: [],
        dependencies: [],
        history: [],
        reviews: [],
        completions: [],
        followUpMissionId: null,
        previousMissionId: "m1",
        canRepublish: true,
        republishBlockedReason: null,
      };
    }
    const summary = dashboardState.missions.find((item) => item.id === id);
    return {
      ...summary,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      requirement: "Old requirement",
      criteria: "Old criteria",
      requirementRevision: 2,
      requirementHistory: [],
      dependencyIds: [],
      dependencies: [],
      history: [],
      reviews: [],
      completions: [],
      followUpMissionId: null,
      previousMissionId: null,
    };
  };
  const bodies = [];
  const dashboardGets = [];
  const detailGets = [];
  let submitResponse = null;
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      dashboardGets.push(dashboardState);
      return jsonResponse(dashboardState);
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/m1/republish" && method === "POST") {
      bodies.push(JSON.parse(options.body));
      return submitResponse.promise;
    }
    if (method === "GET" && pathname.startsWith("/api/missions/")) {
      const id = decodeURIComponent(pathname.slice("/api/missions/".length));
      detailGets.push(id);
      return jsonResponse(detailFor(id));
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "Mission Table");
  (await harness.button("运行中的需求")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "运行中的需求",
    "运行中详情未打开");
  let modify = await harness.button("修改需求");
  assert.equal(modify.disabled, true);
  assert.match(harness.document.querySelector("#mission-body").textContent, /先暂停并等待进程收尾/);

  dashboardState = {
    ...dashboardState,
    missions: [{ ...dashboardState.missions[0], execution: "queued", canRepublish: true, republishBlockedReason: null }],
  };
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "修改需求入口未随轮询恢复");
  modify = await harness.button("修改需求");
  modify.click();
  await waitFor(() => harness.field("requirement")?.value === "Old requirement", "修改需求表单未预填");
  assert.equal(harness.field("criteria").value, "Old criteria");
  harness.field("requirement").value = "Pending input keep";
  harness.field("criteria").value = "Pending criteria keep";
  await harness.state.intervalCallbacks[0]();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "修改需求");
  assert.equal(harness.field("requirement").value, "Pending input keep");
  assert.equal(harness.field("criteria").value, "Pending criteria keep");

  submitResponse = deferredResponse();
  harness.field("requirement").value = "Failed requirement text";
  harness.field("criteria").value = "Failed criteria text";
  const submit = await harness.button("重新发布");
  const back = await harness.button("返回");
  submit.click();
  await waitFor(() => bodies.length === 1, "重新发布请求未发送");
  assert.equal(submit.disabled, true);
  assert.equal(back.disabled, true);
  assert.deepEqual(bodies[0], {
    requirement: "Failed requirement text", criteria: "Failed criteria text", expectedRevision: 2,
  });
  submitResponse.resolve(errorResponse(409, { error: "需求版本已更新，请刷新后重试" }));
  await waitFor(() => harness.document.querySelector(".mission-form-error").textContent.includes("需求版本已更新"),
    "失败原因未在表单内显示");
  assert.equal(harness.field("requirement").value, "Failed requirement text");
  assert.equal(harness.field("criteria").value, "Failed criteria text");
  assert.equal(submit.disabled, false);
  assert.equal(back.disabled, false);
  assert.equal(harness.document.querySelector("#mission-error").textContent, "");

  dashboardState = { missions: [], counts: {}, toolApprovals: [] };
  submitResponse = deferredResponse();
  harness.field("requirement").value = "New requirement from form";
  harness.field("criteria").value = "New criteria from form";
  const getsBefore = dashboardGets.length;
  submit.click();
  await waitFor(() => bodies.length === 2, "第二次重新发布请求未发送");
  assert.deepEqual(bodies[1], {
    requirement: "New requirement from form", criteria: "New criteria from form", expectedRevision: 2,
  });
  submitResponse.resolve(jsonResponse({ id: "m-returned", title: "后续 Mission 详情" }));
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "后续 Mission 详情",
    "未打开返回的 Mission 详情");
  await waitFor(() => dashboardGets.length > getsBefore, "发布成功后未刷新仪表盘");
  assert.match(harness.document.querySelector("#mission-body").textContent, /New requirement from form/);
  assert.ok(detailGets.includes("m-returned"));
  assert.ok([...harness.document.querySelectorAll("[data-permission-count]")].every((badge) => badge.hidden === true));
  assert.ok([...harness.document.querySelectorAll("#mission-body button")]
    .some((node) => node.textContent === "查看原 Mission"));
});

test("Mission 详情展示当前版本、历史版本评审与后续 Mission 跳转", async (t) => {
  const currentPaths = {
    design: "/wt/v2-design", development: "/wt/v2-development",
    integration: "/wt/v2-integration", feature: "feature/current-v2",
  };
  const oldPaths = {
    design: "/wt/v1-design", development: "/wt/v1-development",
    integration: "/wt/v1-integration", feature: "feature/old-v1",
  };
  const source = {
    ...mission("source", "done", { number: 1, title: "已完成的 Mission", status: "已完成", sessionId: null }),
    requirement: "Current requirement", criteria: "Current criteria", requirementRevision: 2,
    requirementHistory: [{
      revision: 1, requirement: "Old requirement", criteria: "Old criteria",
      paths: oldPaths, acceptanceTrees: [], archivedAt: 1,
    }],
    followUpMissionId: "follow", previousMissionId: null,
    canRepublish: false, republishBlockedReason: "已存在后续 Mission，请在后续 Mission 中修改需求",
    repo: { directory: "/tmp/repo", branch: "main" },
    paths: currentPaths,
    skipHumanReview: false, dependencyIds: [], dependencies: [],
    history: [], completions: [],
    reviews: [{
      id: "old-final", kind: "final", revision: 1, head: "abc123", base: "base123", roundBase: "base123",
      summary: "old final", tests: "old tests", acceptanceNote: "old acceptance",
      createdAt: 1, decision: null, superseded: true, supersededByRevision: 2,
    }],
  };
  const follow = {
    ...mission("follow", "queued", { number: 2, title: "后续 Mission", status: "待设计", sessionId: null }),
    requirement: "Follow requirement", criteria: "Follow criteria", requirementRevision: 1,
    requirementHistory: [], followUpMissionId: null, previousMissionId: "source",
    canRepublish: true, republishBlockedReason: null,
    repo: { directory: "/tmp/repo", branch: "main" },
    paths: { ...currentPaths },
    skipHumanReview: false, dependencyIds: [], dependencies: [],
    history: [], completions: [], reviews: [],
  };
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      return jsonResponse({
        missions: [
          { ...source, review: null },
          { ...follow, review: null },
        ],
        counts: {}, toolApprovals: [],
      });
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (method === "GET" && pathname === "/api/missions/source") return jsonResponse(source);
    if (method === "GET" && pathname === "/api/missions/follow") return jsonResponse(follow);
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("已完成的 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "已完成的 Mission");
  const detailText = harness.document.querySelector("#mission-body").textContent;
  assert.match(detailText, /需求版本 · 第 2 版/);
  assert.match(detailText, /历史版本 · 第 1 版/);
  assert.match(detailText, /Old requirement/);
  assert.match(detailText, /Old criteria/);
  assert.match(detailText, /feature 分支 · feature\/old-v1/);
  assert.match(detailText, /开发 worktree · \/wt\/v1-development/);
  assert.match(detailText, /已被重新发布取代/);
  assert.ok(![...harness.document.querySelectorAll("#mission-body button")]
    .some((node) => node.textContent === "Pass"));
  assert.ok(![...harness.document.querySelectorAll("#mission-body button")]
    .some((node) => node.textContent === "修改需求"));
  const followButton = await harness.button("查看后续 Mission");
  followButton.click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "后续 Mission",
    "后续 Mission 详情未打开");
  assert.match(harness.document.querySelector("#mission-body").textContent, /需求版本 · 第 1 版/);
  const backButton = await harness.button("查看原 Mission");
  backButton.click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "已完成的 Mission",
    "原 Mission 详情未打开");
});

test("Mission 详情展开折叠区后轮询仍同步修改需求入口状态并保留展开", async (t) => {
  let dashboardState = {
    missions: [{
      ...mission("m-detail", "running", { number: 1, title: "展开中的 Mission" }),
      requirementRevision: 1,
      canRepublish: false,
      republishBlockedReason: "当前角色仍在运行，请先暂停并等待进程收尾后再修改需求",
      followUpMissionId: null,
      previousMissionId: null,
      review: null,
    }],
    counts: {}, toolApprovals: [],
  };
  const detail = () => {
    const summary = dashboardState.missions[0];
    return {
      ...summary,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      requirement: "Keep requirement",
      criteria: "Keep criteria",
      requirementRevision: 1,
      requirementHistory: [],
      paths: {
        design: "/wt/design", development: "/wt/development",
        integration: "/wt/integration", feature: "feature/m-detail",
      },
      dependencyIds: [],
      dependencies: [],
      history: [],
      reviews: [{
        id: "review-final", kind: "final", revision: 1, head: "head123", base: "base123", roundBase: "base123",
        summary: "final", tests: "tests", acceptanceNote: "acceptance", createdAt: 2, decision: "pass",
      }],
      completions: [],
    };
  };
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(dashboardState);
    if (pathname === "/api/missions/m-detail" && method === "GET") return jsonResponse(detail());
    if (pathname === "/api/missions/m-detail/reviews/review-final/diff" && method === "GET") {
      return textResponse("diff --git a/app/example.js b/app/example.js\n+loaded diff\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("展开中的 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "展开中的 Mission");
  const archiveNode = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent === "需求与验收标准 · 第 1 版");
  assert.ok(archiveNode);
  archiveNode.open = true;
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  const diffTrigger = [...harness.document.querySelectorAll("#mission-body button")]
    .find((node) => node.textContent === "查看累计 diff");
  assert.ok(diffTrigger);
  diffTrigger.click();
  await waitFor(() => [...harness.document.querySelectorAll("#mission-body .mission-preview .mission-code")]
    .some((node) => !node.hidden && node.textContent.includes("loaded diff")), "累计 diff 未加载");
  let modify = await harness.button("修改需求");
  assert.equal(modify.disabled, true);
  dashboardState = {
    ...dashboardState,
    missions: [{
      ...dashboardState.missions[0],
      execution: "queued", canRepublish: true, republishBlockedReason: null,
    }],
  };
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "展开折叠区后轮询未同步修改需求入口状态");
  const refreshedArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent === "需求与验收标准 · 第 1 版");
  assert.ok(refreshedArchive);
  assert.equal(refreshedArchive.open, true, "轮询刷新后折叠区展开状态丢失");
  const refreshedReview = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(refreshedReview);
  assert.equal(refreshedReview.open, true, "轮询刷新后评审区展开状态丢失");
  assert.ok([...harness.document.querySelectorAll("#mission-body .mission-preview .mission-code")]
    .some((node) => !node.hidden && node.textContent.includes("loaded diff")), "轮询刷新后已加载 diff 被清空");
  modify = await harness.button("修改需求");
  assert.equal(modify.disabled, false);
});

test("旧修改需求提交返回后不覆盖重新打开表单的输入", async (t) => {
  const dashboardState = {
    missions: [{
      ...mission("m-reopen", "queued", { number: 1, title: "重开表单的 Mission", sessionId: null }),
      requirementRevision: 1,
      canRepublish: true,
      republishBlockedReason: null,
      followUpMissionId: null,
      previousMissionId: null,
      review: null,
    }],
    counts: {}, toolApprovals: [],
  };
  const detail = () => ({
    ...dashboardState.missions[0],
    repo: { directory: "/tmp/repo", branch: "main" },
    skipHumanReview: false,
    requirement: "Original requirement",
    criteria: "Original criteria",
    requirementRevision: 1,
    requirementHistory: [],
    paths: {
      design: "/wt/design", development: "/wt/development",
      integration: "/wt/integration", feature: "feature/m-reopen",
    },
    dependencyIds: [],
    dependencies: [],
    history: [],
    reviews: [],
    completions: [],
  });
  const bodies = [];
  const detailGets = [];
  let dashboardGets = 0;
  let postResponse = null;
  let heldDashboard = null;
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      dashboardGets++;
      if (heldDashboard) {
        const gate = heldDashboard;
        heldDashboard = null;
        return gate.promise.then(() => jsonResponse(dashboardState));
      }
      return jsonResponse(dashboardState);
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/m-reopen/republish" && method === "POST") {
      bodies.push(JSON.parse(options.body));
      return postResponse.promise;
    }
    if (pathname === "/api/missions/m-reopen" && method === "GET") {
      detailGets.push(pathname);
      return jsonResponse(detail());
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  async function openForm() {
    harness.document.querySelector("#mission-table-open").click();
    await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "Mission Table",
      "列表未打开");
    (await harness.button("重开表单的 Mission")).click();
    await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "重开表单的 Mission",
      "详情未打开");
    (await harness.button("修改需求")).click();
    await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "修改需求"
      && harness.field("requirement"), "修改表单未打开");
  }

  await openForm();
  assert.equal(harness.field("requirement").value, "Original requirement");
  assert.equal(harness.field("criteria").value, "Original criteria");
  postResponse = deferredResponse();
  harness.field("requirement").value = "First submission";
  harness.field("criteria").value = "First criteria";
  (await harness.button("重新发布")).click();
  await waitFor(() => bodies.length === 1, "首次提交未发送");
  harness.document.querySelector("#mission-close").click();
  assert.equal(harness.document.querySelector("#mission-dialog").open, false);
  await openForm();
  harness.field("requirement").value = "Second form input";
  harness.field("criteria").value = "Second form criteria";
  const detailGetsAfterReopen = detailGets.length;
  postResponse.resolve(jsonResponse({ id: "m-reopen", title: "重开表单的 Mission" }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "修改需求");
  assert.equal(harness.document.querySelector("#mission-dialog").open, true);
  assert.equal(harness.field("requirement").value, "Second form input");
  assert.equal(harness.field("criteria").value, "Second form criteria");
  assert.equal(harness.document.querySelector(".mission-form-error").textContent, "");
  assert.equal(detailGets.length, detailGetsAfterReopen);
  assert.equal((await harness.button("重新发布")).disabled, false);

  postResponse = deferredResponse();
  const dashboardGate = deferredResponse();
  heldDashboard = dashboardGate;
  const dashboardGetsBefore = dashboardGets;
  const secondSubmit = await harness.button("重新发布");
  harness.field("requirement").value = "Third submission";
  harness.field("criteria").value = "Third criteria";
  secondSubmit.click();
  await waitFor(() => bodies.length === 2, "第二次提交未发送");
  postResponse.resolve(jsonResponse({ id: "m-reopen", title: "重开表单的 Mission" }));
  await waitFor(() => dashboardGets > dashboardGetsBefore, "提交成功后未等待仪表盘刷新");
  harness.document.querySelector("#mission-close").click();
  await openForm();
  harness.field("requirement").value = "Fourth form input";
  harness.field("criteria").value = "Fourth form criteria";
  const detailGetsBeforeRelease = detailGets.length;
  assert.ok(dashboardGate);
  heldDashboard = null;
  dashboardGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "修改需求");
  assert.equal(harness.field("requirement").value, "Fourth form input");
  assert.equal(harness.field("criteria").value, "Fourth form criteria");
  assert.equal(harness.document.querySelector("#mission-dialog").open, true);
  assert.equal(detailGets.length, detailGetsBeforeRelease);
});

test("重新发布成功后仪表盘刷新失败仍打开返回的 Mission 详情", async (t) => {
  const dashboardState = {
    missions: [{
      ...mission("m-published", "queued", { number: 1, title: "待发布 Mission", sessionId: null }),
      requirementRevision: 1,
      canRepublish: true,
      republishBlockedReason: null,
      followUpMissionId: null,
      previousMissionId: null,
      review: null,
    }],
    counts: {}, toolApprovals: [],
  };
  const detailFor = (id) => {
    if (id === "m-returned") {
      return {
        ...mission("m-returned", "queued", { number: 2, title: "返回的 Mission 详情", sessionId: null }),
        repo: { directory: "/tmp/repo", branch: "main" },
        skipHumanReview: false,
        requirement: "New requirement",
        criteria: "New criteria",
        requirementRevision: 1,
        requirementHistory: [],
        paths: {
          design: "/wt/design", development: "/wt/development",
          integration: "/wt/integration", feature: "feature/m-returned",
        },
        dependencyIds: [], dependencies: [], history: [], reviews: [], completions: [],
        followUpMissionId: null, previousMissionId: "m-published",
        canRepublish: true, republishBlockedReason: null,
      };
    }
    const summary = dashboardState.missions[0];
    return {
      ...summary,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      requirement: "Old requirement",
      criteria: "Old criteria",
      requirementRevision: 1,
      requirementHistory: [],
      paths: {
        design: "/wt/design", development: "/wt/development",
        integration: "/wt/integration", feature: "feature/m-published",
      },
      dependencyIds: [], dependencies: [], history: [], reviews: [], completions: [],
    };
  };
  const bodies = [];
  const detailGets = [];
  let dashboardFails = 0;
  let failDashboard = false;
  let postResponse = null;
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      if (failDashboard) {
        failDashboard = false;
        dashboardFails++;
        return errorResponse(503, { error: "dashboard unavailable" });
      }
      return jsonResponse(dashboardState);
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/m-published/republish" && method === "POST") {
      bodies.push(JSON.parse(options.body));
      return postResponse.promise;
    }
    if (method === "GET" && pathname.startsWith("/api/missions/")) {
      const id = decodeURIComponent(pathname.slice("/api/missions/".length));
      detailGets.push(id);
      return jsonResponse(detailFor(id));
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("待发布 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "待发布 Mission");
  (await harness.button("修改需求")).click();
  await waitFor(() => harness.field("requirement")?.value === "Old requirement", "修改表单未预填");
  harness.field("requirement").value = "New requirement";
  harness.field("criteria").value = "New criteria";
  postResponse = deferredResponse();
  (await harness.button("重新发布")).click();
  await waitFor(() => bodies.length === 1, "重新发布请求未发送");
  failDashboard = true;
  postResponse.resolve(jsonResponse({ id: "m-returned", title: "返回的 Mission 详情" }));
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "返回的 Mission 详情",
    "仪表盘刷新失败后未继续打开返回的 Mission 详情");
  assert.equal(dashboardFails, 1);
  assert.ok(detailGets.includes("m-returned"));
  assert.equal(harness.document.querySelector("#mission-error").textContent, "");
  assert.match(harness.document.querySelector("#mission-body").textContent, /New requirement/);
  dashboardState.missions.unshift({
    ...detailFor("m-returned"),
    review: null,
  });
  await harness.state.intervalCallbacks[0]();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "返回的 Mission 详情");
});

test("重开表单后旧提交等待仪表盘刷新失败不覆盖新输入", async (t) => {
  const dashboardState = {
    missions: [{
      ...mission("m-race", "queued", { number: 1, title: "失败刷新表单", sessionId: null }),
      requirementRevision: 1,
      canRepublish: true,
      republishBlockedReason: null,
      followUpMissionId: null,
      previousMissionId: null,
      review: null,
    }],
    counts: {}, toolApprovals: [],
  };
  const detail = () => ({
    ...dashboardState.missions[0],
    repo: { directory: "/tmp/repo", branch: "main" },
    skipHumanReview: false,
    requirement: "Original requirement",
    criteria: "Original criteria",
    requirementRevision: 1,
    requirementHistory: [],
    paths: {
      design: "/wt/design", development: "/wt/development",
      integration: "/wt/integration", feature: "feature/m-race",
    },
    dependencyIds: [], dependencies: [], history: [], reviews: [], completions: [],
  });
  const bodies = [];
  const detailGets = [];
  let dashboardGets = 0;
  let postResponse = null;
  let dashboardGate = null;
  const harness = createPublishHarness((target, method, options) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") {
      dashboardGets++;
      if (dashboardGate) {
        const gate = dashboardGate;
        dashboardGate = null;
        return gate.promise.then(() => jsonResponse(dashboardState));
      }
      return jsonResponse(dashboardState);
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    if (pathname === "/api/missions/m-race/republish" && method === "POST") {
      bodies.push(JSON.parse(options.body));
      return postResponse.promise;
    }
    if (pathname === "/api/missions/m-race" && method === "GET") {
      detailGets.push(pathname);
      return jsonResponse(detail());
    }
    return jsonResponse({});
  });
  t.after(() => harness.close());
  async function openForm() {
    harness.document.querySelector("#mission-table-open").click();
    await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "Mission Table");
    (await harness.button("失败刷新表单")).click();
    await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "失败刷新表单");
    (await harness.button("修改需求")).click();
    await waitFor(() => harness.field("requirement")?.value === "Original requirement");
  }
  await openForm();
  postResponse = deferredResponse();
  harness.field("requirement").value = "Old submission";
  harness.field("criteria").value = "Old criteria";
  (await harness.button("重新发布")).click();
  await waitFor(() => bodies.length === 1, "重新发布请求未发送");
  const gate = deferredResponse();
  dashboardGate = gate;
  const dashboardBefore = dashboardGets;
  postResponse.resolve(jsonResponse({ id: "m-race", title: "失败刷新表单" }));
  await waitFor(() => dashboardGets > dashboardBefore, "提交成功后未等待仪表盘刷新");
  harness.document.querySelector("#mission-close").click();
  await openForm();
  harness.field("requirement").value = "Reopened input";
  harness.field("criteria").value = "Reopened criteria";
  const detailGetsBefore = detailGets.length;
  gate.reject(new Error("dashboard unavailable"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "修改需求");
  assert.equal(harness.field("requirement").value, "Reopened input");
  assert.equal(harness.field("criteria").value, "Reopened criteria");
  assert.equal(harness.document.querySelector(".mission-form-error").textContent, "");
  assert.equal(detailGets.length, detailGetsBefore);
});

test("轮询同步入口状态时保留已打开的打回表单和未提交意见", async (t) => {
  let dashboardState = {
    missions: [{
      ...mission("m-review", "review", { number: 1, title: "待打回 Mission", status: "完成待铲屎官验收" }),
      requirementRevision: 1,
      canRepublish: false,
      republishBlockedReason: "当前角色仍在运行，请先暂停并等待进程收尾后再修改需求",
      followUpMissionId: null,
      previousMissionId: null,
      review: { id: "review-final", kind: "final" },
    }],
    counts: {}, toolApprovals: [],
  };
  const detail = () => {
    const summary = dashboardState.missions[0];
    return {
      ...summary,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      requirement: "Review requirement",
      criteria: "Review criteria",
      requirementRevision: 1,
      requirementHistory: [],
      paths: {
        design: "/wt/design", development: "/wt/development",
        integration: "/wt/integration", feature: "feature/m-review",
      },
      dependencyIds: [],
      dependencies: [],
      history: [],
      completions: [],
      reviews: [{
        id: "review-final", kind: "final", revision: 1, head: "head123", base: "base123", roundBase: "base123",
        summary: "final", tests: "tests", acceptanceNote: "acceptance", createdAt: 1, decision: null, roleId: "se",
      }],
    };
  };
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(dashboardState);
    if (pathname === "/api/missions/m-review" && method === "GET") return jsonResponse(detail());
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("待打回 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "待打回 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("打回")).click();
  const note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false);
  note.value = "退回意见保留";
  note.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  dashboardState = {
    ...dashboardState,
    missions: [{
      ...dashboardState.missions[0],
      canRepublish: true,
      republishBlockedReason: null,
    }],
  };
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "打回表单展开时轮询未同步修改需求入口状态");
  const refreshedReview = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(refreshedReview);
  assert.equal(refreshedReview.open, true);
  const refreshedNote = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(refreshedNote);
  assert.equal(refreshedNote.value, "退回意见保留");
  assert.equal(refreshedNote.parentElement.hidden, false, "轮询刷新后打回表单被折叠");
});

function reviewMissionFixture(id, title) {
  const dashboardState = {
    missions: [{
      ...mission(id, "review", { number: 1, title, status: "完成待铲屎官验收" }),
      requirementRevision: 1,
      canRepublish: false,
      republishBlockedReason: "当前角色仍在运行，请先暂停并等待进程收尾后再修改需求",
      followUpMissionId: null,
      previousMissionId: null,
      review: { id: "review-final", kind: "final" },
    }],
    counts: {}, toolApprovals: [],
  };
  const detail = () => {
    const summary = dashboardState.missions[0];
    return {
      ...summary,
      repo: { directory: "/tmp/repo", branch: "main" },
      skipHumanReview: false,
      requirement: "Review requirement",
      criteria: "Review criteria",
      requirementRevision: 1,
      requirementHistory: [],
      paths: {
        design: "/wt/design", development: "/wt/development",
        integration: "/wt/integration", feature: "feature/" + id,
      },
      dependencyIds: [],
      dependencies: [],
      history: [],
      completions: [],
      reviews: [{
        id: "review-final", kind: "final", revision: 1, head: "head123", base: "base123", roundBase: "base123",
        summary: "final", tests: "tests", acceptanceNote: "acceptance", createdAt: 1, decision: null, roleId: "se",
      }],
    };
  };
  return { dashboardState, detail };
}

test("轮询读取详情失败时保留打回表单，恢复后同步入口状态", async (t) => {
  const fixture = reviewMissionFixture("m-review-fail", "失败刷新评审 Mission");
  let detailRequests = 0;
  let failDetail = false;
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-review-fail" && method === "GET") {
      detailRequests++;
      if (failDetail) {
        failDetail = false;
        return errorResponse(503, { error: "detail unavailable" });
      }
      return jsonResponse(fixture.detail());
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("失败刷新评审 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "失败刷新评审 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("打回")).click();
  let note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  note.value = "失败期间保留的意见";
  note.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  failDetail = true;
  const requestsBefore = detailRequests;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => detailRequests > requestsBefore, "失败的详情刷新请求未发出");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "失败刷新评审 Mission");
  let currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(currentArchive && currentArchive.open, "详情读取失败后折叠区被关闭");
  note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false, "详情读取失败后打回表单消失");
  assert.equal(note.value, "失败期间保留的意见");
  assert.equal((await harness.button("修改需求")).disabled, true);

  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "详情恢复后未同步修改需求入口状态");
  currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(currentArchive && currentArchive.open);
  note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false);
  assert.equal(note.value, "失败期间保留的意见");
});

test("重叠详情轮询响应时保留打回表单并更新入口状态", async (t) => {
  const fixture = reviewMissionFixture("m-review-overlap", "重叠刷新评审 Mission");
  const heldDetails = [];
  let holdDetails = false;
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-review-overlap" && method === "GET") {
      if (holdDetails) {
        const held = deferredResponse();
        heldDetails.push(held);
        if (heldDetails.length === 2) holdDetails = false;
        return held.promise;
      }
      return jsonResponse(fixture.detail());
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("重叠刷新评审 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "重叠刷新评审 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("打回")).click();
  let note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  note.value = "重叠期间保留的意见";
  note.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  holdDetails = true;
  const firstPoll = harness.state.intervalCallbacks[0]();
  await waitFor(() => heldDetails.length === 1, "首个重叠详情请求未发出");
  const secondPoll = harness.state.intervalCallbacks[0]();
  await waitFor(() => heldDetails.length === 2, "第二个重叠详情请求未发出");
  heldDetails[0].resolve(jsonResponse(fixture.detail()));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.document.querySelector("#mission-heading").textContent, "重叠刷新评审 Mission");
  let currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(currentArchive && currentArchive.open, "旧详情响应返回后折叠区被关闭");
  note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false, "旧详情响应返回后打回表单消失");
  assert.equal(note.value, "重叠期间保留的意见");
  assert.equal((await harness.button("修改需求")).disabled, false);

  heldDetails[1].resolve(jsonResponse(fixture.detail()));
  await new Promise((resolve) => setTimeout(resolve, 30));
  currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(currentArchive && currentArchive.open);
  note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false);
  assert.equal(note.value, "重叠期间保留的意见");
  assert.equal((await harness.button("修改需求")).disabled, false);
  await Promise.allSettled([firstPoll, secondPoll]);
});

test("持续慢速详情响应下重叠轮询仍能更新同一详情并保留打回表单", async (t) => {
  const fixture = reviewMissionFixture("m-review-slow", "慢速刷新评审 Mission");
  const heldDetails = [];
  let holdDetails = false;
  const harness = createPublishHarness((target, method) => {
    const pathname = new URL(target, "http://localhost/").pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-review-slow" && method === "GET") {
      if (holdDetails) {
        const held = deferredResponse();
        heldDetails.push(held);
        return held.promise;
      }
      return jsonResponse(fixture.detail());
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("慢速刷新评审 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "慢速刷新评审 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("打回")).click();
  let note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  note.value = "慢速响应保留的意见";
  note.dispatchEvent(new harness.window.Event("input", { bubbles: true }));
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  holdDetails = true;
  const polls = [];
  for (let index = 0; index < 3; index++) {
    polls.push(harness.state.intervalCallbacks[0]());
    await waitFor(() => heldDetails.length === index + 1, "慢速详情请求未发出: " + (index + 1));
  }
  holdDetails = false;
  heldDetails[0].resolve(jsonResponse(fixture.detail()));
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "首个慢速响应未同步修改需求入口状态");
  let currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(currentArchive && currentArchive.open);
  note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
  assert.ok(note);
  assert.equal(note.parentElement.hidden, false);
  assert.equal(note.value, "慢速响应保留的意见");
  for (let index = 1; index < heldDetails.length; index++) {
    heldDetails[index].resolve(jsonResponse(fixture.detail()));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await harness.button("修改需求")).disabled, false);
    currentArchive = [...harness.document.querySelectorAll("#mission-body details")]
      .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
    assert.ok(currentArchive && currentArchive.open);
    note = harness.document.querySelector('#mission-body textarea[aria-label="打回意见"]');
    assert.ok(note && note.parentElement.hidden === false);
    assert.equal(note.value, "慢速响应保留的意见");
  }
  await Promise.allSettled(polls);
});

test("验收快照内容绑定实际请求文件且恢复后文件名与正文一致", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot", "快照缓存 Mission");
  let pendingA = null;
  let aRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      if (file === "a.txt") {
        aRequests++;
        return pendingA.promise;
      }
      return textResponse("B content\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("快照缓存 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "快照缓存 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => harness.document.querySelector('#mission-body select[aria-label="已归档文件"]')?.options.length === 2,
    "快照文件列表未加载");
  const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  select.value = "a.txt";
  pendingA = deferredResponse();
  (await harness.button("打开文件")).click();
  await waitFor(() => aRequests === 1, "a.txt 快照请求未发出");
  select.value = "b.txt";
  pendingA.resolve(textResponse("A content\n"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "快照详情轮询未完成");
  const refreshedSelect = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  const snapshotRoot = refreshedSelect.parentElement.parentElement;
  const preview = [...snapshotRoot.children].find((node) => node.tagName === "PRE");
  assert.ok(preview);
  assert.equal(refreshedSelect.value, "b.txt");
  assert.equal(preview.hidden, true);
  refreshedSelect.value = "a.txt";
  refreshedSelect.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  assert.equal(preview.hidden, false);
  assert.equal(preview.textContent, "A content\n");
});

test("验收快照乱序响应不回退较新的文件选择", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot-race", "快照乱序 Mission");
  let pendingA = null;
  let aRequests = 0;
  let bRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot-race" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot-race/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      if (file === "a.txt") {
        aRequests++;
        return pendingA.promise;
      }
      bRequests++;
      return textResponse("B content\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("快照乱序 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "快照乱序 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => harness.document.querySelector('#mission-body select[aria-label="已归档文件"]')?.options.length === 2,
    "快照文件列表未加载");
  let select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  select.value = "a.txt";
  pendingA = deferredResponse();
  (await harness.button("打开文件")).click();
  await waitFor(() => aRequests === 1, "a.txt 快照请求未发出");

  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "a.txt 请求期间的详情轮询未完成");
  select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  assert.ok(select);
  select.value = "b.txt";
  const openB = [...harness.document.querySelectorAll("#mission-body button")]
    .find((node) => node.textContent === "打开文件");
  assert.ok(openB);
  openB.click();
  await waitFor(() => {
    if (bRequests !== 1) return false;
    const root = select.parentElement.parentElement;
    const preview = [...root.children].find((node) => node.tagName === "PRE");
    return preview && !preview.hidden && preview.textContent === "B content\n";
  }, "b.txt 预览未显示");

  pendingA.resolve(textResponse("A content\n"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  fixture.dashboardState.missions[0].updatedAt = 123;
  await harness.state.intervalCallbacks[0]();
  const finalSelect = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  const finalRoot = finalSelect.parentElement.parentElement;
  const finalPreview = [...finalRoot.children].find((node) => node.tagName === "PRE");
  assert.ok(finalPreview);
  assert.equal(finalSelect.value, "b.txt");
  assert.equal(finalPreview.hidden, false);
  assert.equal(finalPreview.textContent, "B content\n");
});

test("待完成的快照打开操作在详情重绘后返回仍实时生效", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot-pending", "快照待完成 Mission");
  let pendingB = null;
  let bRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot-pending" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot-pending/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      if (file === "a.txt") return textResponse("A content\n");
      bRequests++;
      return pendingB.promise;
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  const snapshotPreview = () => {
    const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
    if (!select) return {};
    const root = select.parentElement.parentElement;
    return { select, preview: [...root.children].find((node) => node.tagName === "PRE") };
  };
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("快照待完成 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "快照待完成 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => snapshotPreview().select?.options.length === 2, "快照文件列表未加载");
  snapshotPreview().select.value = "a.txt";
  (await harness.button("打开文件")).click();
  await waitFor(() => {
    const { preview } = snapshotPreview();
    return preview && !preview.hidden && preview.textContent === "A content\n";
  }, "a.txt 预览未显示");

  snapshotPreview().select.value = "b.txt";
  pendingB = deferredResponse();
  (await harness.button("打开文件")).click();
  await waitFor(() => bRequests === 1, "b.txt 快照请求未发出");
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "b.txt 请求期间的详情重绘未完成");
  assert.equal(snapshotPreview().select.value, "b.txt");
  assert.equal(snapshotPreview().preview.hidden, true);
  pendingB.resolve(textResponse("B content\n"));
  await waitFor(() => {
    const { select, preview } = snapshotPreview();
    return select?.value === "b.txt" && preview && !preview.hidden && preview.textContent === "B content\n";
  }, "重绘后的视图未实时显示返回的 b.txt 内容");
  fixture.dashboardState.missions[0].updatedAt = 456;
  await harness.state.intervalCallbacks[0]();
  assert.equal(snapshotPreview().select.value, "b.txt");
  assert.equal(snapshotPreview().preview.hidden, false);
  assert.equal(snapshotPreview().preview.textContent, "B content\n");
});

test("重绘前发出的快照列表与累计 diff 请求返回后显示在当前评审视图", async (t) => {
  const fixture = reviewMissionFixture("m-review-pending-requests", "待完成评审请求 Mission");
  const pendingBrowse = deferredResponse();
  const pendingDiff = deferredResponse();
  let browseRequests = 0;
  let diffRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-review-pending-requests" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-review-pending-requests/reviews/review-final/diff" && method === "GET") {
      diffRequests++;
      return pendingDiff.promise;
    }
    if (pathname === "/api/missions/m-review-pending-requests/reviews/review-final/snapshot" && method === "GET") {
      if (!url.searchParams.get("file")) {
        browseRequests++;
        return pendingBrowse.promise;
      }
      return textResponse("");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("待完成评审请求 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "待完成评审请求 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => browseRequests === 1, "快照列表请求未发出");
  (await harness.button("查看累计 diff")).click();
  await waitFor(() => diffRequests === 1, "累计 diff 请求未发出");
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "待完成评审请求期间的详情重绘未完成");
  pendingBrowse.resolve(jsonResponse(["a.txt", "b.txt"]));
  pendingDiff.resolve(textResponse("diff --git a/app/example.js b/app/example.js\n+loaded diff\n"));
  await waitFor(() => {
    const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
    if (!select || select.options.length !== 2 || select.parentElement.hidden) return false;
    return [...harness.document.querySelectorAll("#mission-body .mission-preview .mission-code")]
      .some((node) => !node.hidden && node.textContent.includes("loaded diff"));
  }, "重绘前发出的快照列表或累计 diff 响应未显示在当前视图");
  const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
  assert.equal(select.options.length, 2);
  assert.equal(select.parentElement.hidden, false);
  assert.ok(select.value.length > 0);
  assert.ok([...harness.document.querySelectorAll("#mission-body .mission-preview .mission-code")]
    .some((node) => !node.hidden && node.textContent.includes("loaded diff")));
});

test("详情重绘保留验收快照当前选中文件并在打开时请求该文件", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot-select", "快照选择保留 Mission");
  let aRequests = 0;
  let bRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot-select" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot-select/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      if (file === "a.txt") {
        aRequests++;
        return textResponse("A content\n");
      }
      bRequests++;
      return textResponse("B content\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  const snapshotState = () => {
    const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
    if (!select) return {};
    const root = select.parentElement.parentElement;
    return { select, preview: [...root.children].find((node) => node.tagName === "PRE") };
  };
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("快照选择保留 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "快照选择保留 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => snapshotState().select?.options.length === 2, "快照文件列表未加载");
  snapshotState().select.value = "a.txt";
  (await harness.button("打开文件")).click();
  await waitFor(() => {
    const { preview } = snapshotState();
    return aRequests === 1 && preview && !preview.hidden && preview.textContent === "A content\n";
  }, "a.txt 预览未显示");
  snapshotState().select.value = "b.txt";
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "快照选择后的详情轮询未完成");
  assert.equal(snapshotState().select.value, "b.txt");
  assert.equal(snapshotState().preview.hidden, true);
  (await harness.button("打开文件")).click();
  await waitFor(() => {
    const { select, preview } = snapshotState();
    return bRequests === 1 && select.value === "b.txt" && preview && !preview.hidden
      && preview.textContent === "B content\n";
  }, "重绘后打开文件未请求当前选中的 b.txt");
  assert.equal(aRequests, 1);
});

test("在途快照响应不覆盖较新的文件选择且重绘保留选择", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot-inflight", "在途选择 Mission");
  let pendingA = null;
  let aRequests = 0;
  let bRequests = 0;
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot-inflight" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot-inflight/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      if (file === "a.txt") {
        aRequests++;
        return pendingA.promise;
      }
      bRequests++;
      return textResponse("B content\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  const snapshotState = () => {
    const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
    if (!select) return {};
    const root = select.parentElement.parentElement;
    return { select, preview: [...root.children].find((node) => node.tagName === "PRE") };
  };
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("在途选择 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "在途选择 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => snapshotState().select?.options.length === 2, "快照文件列表未加载");
  snapshotState().select.value = "a.txt";
  pendingA = deferredResponse();
  (await harness.button("打开文件")).click();
  await waitFor(() => aRequests === 1, "a.txt 快照请求未发出");
  snapshotState().select.value = "b.txt";
  fixture.dashboardState.missions[0].canRepublish = true;
  fixture.dashboardState.missions[0].republishBlockedReason = null;
  await harness.state.intervalCallbacks[0]();
  await waitFor(() => {
    const control = [...harness.document.querySelectorAll("#mission-body button")]
      .find((node) => node.textContent === "修改需求");
    return control && control.disabled === false;
  }, "a.txt 请求期间的详情重绘未完成");
  assert.equal(snapshotState().select.value, "b.txt");
  assert.equal(snapshotState().preview.hidden, true);
  pendingA.resolve(textResponse("A content\n"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(snapshotState().select.value, "b.txt");
  assert.equal(snapshotState().preview.hidden, true);
  (await harness.button("打开文件")).click();
  await waitFor(() => {
    const { select, preview } = snapshotState();
    return bRequests === 1 && select.value === "b.txt" && preview && !preview.hidden
      && preview.textContent === "B content\n";
  }, "在途响应后再次打开未请求当前选中的 b.txt");
  assert.equal(aRequests, 1);
});

test("切换验收快照文件选择后立即隐藏旧正文", async (t) => {
  const fixture = reviewMissionFixture("m-snapshot-hide", "切换隐藏预览 Mission");
  const textResponse = (text) => ({
    ok: true, status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => text,
    json: async () => text,
  });
  const harness = createPublishHarness((target, method) => {
    const url = new URL(target, "http://localhost/");
    const pathname = url.pathname;
    if (pathname === "/api/missions" && method === "GET") return jsonResponse(fixture.dashboardState);
    if (pathname === "/api/missions/m-snapshot-hide" && method === "GET") return jsonResponse(fixture.detail());
    if (pathname === "/api/missions/m-snapshot-hide/reviews/review-final/snapshot" && method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return jsonResponse(["a.txt", "b.txt"]);
      return textResponse(file === "a.txt" ? "A content\n" : "B content\n");
    }
    if (pathname === "/api/roles" && method === "GET") return jsonResponse({ roles: [] });
    return jsonResponse({});
  });
  t.after(() => harness.close());
  const snapshotState = () => {
    const select = harness.document.querySelector('#mission-body select[aria-label="已归档文件"]');
    if (!select) return {};
    const root = select.parentElement.parentElement;
    return { select, preview: [...root.children].find((node) => node.tagName === "PRE") };
  };
  harness.document.querySelector("#mission-table-open").click();
  (await harness.button("切换隐藏预览 Mission")).click();
  await waitFor(() => harness.document.querySelector("#mission-heading").textContent === "切换隐藏预览 Mission");
  const reviewArchive = [...harness.document.querySelectorAll("#mission-body details")]
    .find((node) => node.querySelector("summary")?.textContent?.startsWith("最终验收"));
  assert.ok(reviewArchive);
  reviewArchive.open = true;
  (await harness.button("浏览验收提交文件")).click();
  await waitFor(() => snapshotState().select?.options.length === 2, "快照文件列表未加载");
  snapshotState().select.value = "a.txt";
  snapshotState().select.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  (await harness.button("打开文件")).click();
  await waitFor(() => {
    const { preview } = snapshotState();
    return preview && !preview.hidden && preview.textContent === "A content\n";
  }, "a.txt 正文未显示");
  snapshotState().select.value = "b.txt";
  snapshotState().select.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  assert.equal(snapshotState().preview.hidden, true, "选中 b.txt 后旧正文未立即隐藏");
  snapshotState().select.value = "a.txt";
  snapshotState().select.dispatchEvent(new harness.window.Event("change", { bubbles: true }));
  assert.equal(snapshotState().preview.hidden, false);
  assert.equal(snapshotState().preview.textContent, "A content\n");
});
