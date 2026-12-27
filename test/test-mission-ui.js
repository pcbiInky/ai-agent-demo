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
