"use strict";

(() => {
  const dialog = document.querySelector("#mission-dialog");
  const heading = document.querySelector("#mission-heading");
  const body = document.querySelector("#mission-body");
  const notice = document.querySelector("#mission-error");
  const permissionCounts = document.querySelectorAll("[data-permission-count]");
  const missionCountNodes = {
    active: document.querySelectorAll('[data-mission-count="active"]'),
    done: document.querySelectorAll('[data-mission-count="done"]'),
    total: document.querySelectorAll('[data-mission-count="total"]'),
  };
  const missionProgressFills = document.querySelectorAll("[data-mission-progress-fill]");
  const types = { design: "方案设计", development: "软件开发", acceptance: "SE 验收", commit: "提交", merge: "合并" };
  const model = { missions: [], counts: {}, toolApprovals: [], settings: {}, roles: [] };
  let screen = "";
  let roleFilter = "";
  let statusFilter = "";
  let listSignature = "";
  let detailId = "";
  let detailReviewId = "";
  let detailUpdatedAt = 0;

  function element(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "class") node.className = value;
      else if (value !== undefined) node.setAttribute(key, value);
    }
    node.append(...children.filter((value) => value != null));
    return node;
  }

  function button(label, action, style = "secondary") {
    const node = element("button", { type: "button", class: "btn-" + style }, label);
    node.addEventListener("click", async () => {
      if (node.disabled) return;
      notice.textContent = "";
      node.disabled = true;
      try { await action(node); } catch (error) { notice.textContent = error.message; }
      finally { node.disabled = false; }
    });
    return node;
  }

  function bar(...children) {
    return element("div", { class: "mission-actions" }, ...children);
  }

  function label(text, input) {
    return element("label", { class: "mission-field" }, element("span", {}, text), input);
  }

  function hint(text) { return element("p", { class: "mission-hint" }, text); }
  function headingFor(text) { return element("h3", {}, text); }
  function roleName(id) { return model.roles.find((role) => role.id === id)?.name || id || "未配置"; }

  async function request(url, method = "GET", payload) {
    const response = await fetch(url, {
      method,
      ...(payload !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
    });
    const content = response.headers.get("content-type")?.includes("application/json")
      ? await response.json() : await response.text();
    if (!response.ok) throw new Error(content.error || String(content) || "操作失败");
    return content;
  }

  function missionUrl(id) { return "/api/missions/" + encodeURIComponent(id); }

  function show(name, title) {
    screen = name;
    heading.textContent = title;
    notice.textContent = "";
    body.replaceChildren();
    if (!dialog.open) dialog.showModal();
  }

  function summarizeMissions(missions) {
    const list = Array.isArray(missions) ? missions : [];
    const total = list.length;
    const done = list.filter((mission) => mission.execution === "done").length;
    return { active: total - done, done, total };
  }

  function updateMissionSummary(missions) {
    const summary = summarizeMissions(missions);
    for (const [key, nodes] of Object.entries(missionCountNodes)) {
      for (const node of nodes) node.textContent = String(summary[key]);
    }
    const progress = summary.total ? Math.round((summary.done / summary.total) * 10000) / 100 : 0;
    for (const fill of missionProgressFills) fill.style.width = progress + "%";
  }

  async function loadDashboard() {
    const data = await request("/api/missions");
    const before = JSON.stringify(model.counts);
    Object.assign(model, data);
    updateMissionSummary(model.missions);
    const count = pendingReviews().length + model.toolApprovals.length;
    for (const badge of permissionCounts) {
      badge.hidden = !count;
      badge.textContent = String(count);
    }
    if (before !== JSON.stringify(data.counts) && typeof renderCharStatuses === "function") renderCharStatuses();
  }

  async function loadRoles() {
    model.roles = (await request("/api/roles")).roles;
  }

  function pendingReviews() { return model.missions.filter((mission) => mission.review); }

  async function openList(selectedRole = "") {
    show("list", "Mission Table");
    roleFilter = selectedRole;
    statusFilter = "";
    body.append(hint("载入中…"));
    await Promise.all([loadDashboard(), loadRoles()]);
    if (screen === "list" && dialog.open) renderList();
  }

  function renderList() {
    listSignature = JSON.stringify(model.missions);
    const filter = element("select", { "aria-label": "筛选 Mission 状态" }, element("option", { value: "" }, "所有状态"));
    for (const name of new Set(model.missions.map((mission) => mission.status))) filter.append(element("option", { value: name }, name));
    filter.value = statusFilter;
    filter.addEventListener("change", () => { statusFilter = filter.value; renderList(); });
    body.replaceChildren(bar(
      button("发布 Mission", () => showForm(null), "primary"),
      button("工作流设置", showSettings),
      filter,
      roleFilter ? button(roleName(roleFilter) + " · 清除筛选", () => { roleFilter = ""; renderList(); }) : null,
    ));
    const rows = model.missions.filter((item) =>
      (!statusFilter || item.status === statusFilter) &&
      (!roleFilter || item.completions.some((entry) => entry.roleId === roleFilter)));
    if (!rows.length) {
      body.append(hint(roleFilter ? "该角色暂无完成任务" : "暂无 Mission"));
      return;
    }
    if (roleFilter) {
      const completions = rows.flatMap((item) => item.completions.filter((entry) => entry.roleId === roleFilter));
      const items = [...new Set(completions.map((entry) => entry.kind))]
        .map((kind) => types[kind] + " " + completions.filter((entry) => entry.kind === kind).length);
      body.append(hint(items.join("　")));
    }
    const table = element("table", { class: "mission-table" });
    table.append(element("thead", {}, element("tr", {},
      ...["Mission", "阶段", "目标分支", roleFilter ? "已完成任务" : "会话"].map((title) => element("th", { scope: "col" }, title)))));
    const rowsElement = element("tbody");
    for (const mission of rows) {
      const status = mission.execution === "blocked" ? "执行阻塞" : mission.execution === "paused" ? "已暂停" : mission.status;
      rowsElement.append(element("tr", {},
        element("td", {}, button(mission.title, () => openDetail(mission.id))),
        element("td", {}, element("span", { class: "mission-status" }, status), mission.error ? hint(mission.error) : null),
        element("td", { title: mission.directory }, mission.branch),
        element("td", {}, roleFilter
          ? mission.completions.filter((entry) => entry.roleId === roleFilter).map((entry) => types[entry.kind]).join("、")
          : sessionButton(mission.sessionId)),
      ));
    }
    table.append(rowsElement);
    body.append(element("div", { class: "mission-table-wrap" }, table));
  }

  function sessionButton(id) {
    return id ? button("打开会话", async () => { dialog.close(); await switchSession(id); }) : hint("会话待创建");
  }

  async function showSettings() {
    show("settings", "Mission 工作流设置");
    await Promise.all([loadRoles(), loadDashboard()]);
    if (screen !== "settings") return;
    const form = element("form", { class: "mission-form" });
    for (const [key, title] of [["architect", "架构师 SE"], ["developer", "软件开发"]]) {
      const select = element("select", { name: key, required: "" }, element("option", { value: "" }, "请选择角色"));
      for (const role of model.roles.filter((role) => !role.archived)) {
        select.append(element("option", { value: role.id }, role.name + " · " + role.cli));
      }
      select.value = model.settings[key];
      form.append(label(title, select));
    }
    for (const [key, title, min, max] of [
      ["design", "设计并发", 1, 20], ["development", "开发并发", 1, 20], ["merge", "合并并发", 1, 20],
      ["interval", "定时检查间隔（秒）", 5, 3600], ["retries", "自动恢复次数", 0, 20],
    ]) {
      form.append(label(title, element("input", { name: key, type: "number", value: model.settings[key], required: "", min, max })));
    }
    submit(form, "保存设置", async (data) => {
      await request("/api/missions/settings", "PUT", data);
      await openList();
    });
    body.append(form);
  }

  function submit(form, text, handler) {
    const control = element("button", { class: "btn-primary", type: "submit" }, text);
    form.append(bar(control, button("返回", () => openList())));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      notice.textContent = "";
      control.disabled = true;
      try { await handler(Object.fromEntries(new FormData(form))); }
      catch (error) { notice.textContent = error.message; }
      finally { control.disabled = false; }
    });
  }

  function showForm(mission) {
    show("form", mission ? "修改 Mission 目标" : "发布 Mission");
    const form = element("form", { class: "mission-form" });
    let skipReviewInput = null;
    if (!mission) {
      skipReviewInput = element("input", { name: "skipHumanReview", type: "checkbox" });
      form.append(
        label("标题", element("input", { name: "title", required: "", maxlength: "150" })),
        label("需求", element("textarea", { name: "requirement", required: "", rows: "4" })),
        label("验收标准", element("textarea", { name: "criteria", required: "", rows: "3" })),
        label("免人工评审", skipReviewInput),
      );
    }
    const directory = element("input", { name: "directory", required: "", value: mission?.repo.directory || "", placeholder: "/path/to/repository" });
    const branch = element("select", { name: "branch", required: "" });
    function resetBranch() { branch.replaceChildren(element("option", { value: "" }, "先加载目标分支")); }
    resetBranch();
    const browse = button("浏览", () => openWorkspaceDirectoryPicker(directory, notice, browse));
    const load = button("加载分支", async () => {
      const requested = directory.value;
      const data = await request("/api/missions/branches?directory=" + encodeURIComponent(requested));
      if (directory.value !== requested) return;
      branch.replaceChildren(element("option", { value: "" }, "请选择目标分支"), ...data.names.map((name) => element("option", { value: name }, name)));
      branch.value = data.names.includes(mission?.repo.branch) ? mission.repo.branch : data.current;
    });
    directory.addEventListener("input", resetBranch);
    form.append(label("目标代码目录", directory), bar(browse, load), label("目标分支", branch));
    submit(form, mission ? "保存目标" : "发布", async (data) => {
      if (skipReviewInput) data.skipHumanReview = skipReviewInput.checked;
      const item = mission
        ? await request(missionUrl(mission.id) + "/target", "PATCH", data)
        : await request("/api/missions", "POST", data);
      await openDetail(item.id);
    });
    body.append(form);
    if (mission) load.click();
  }

  function archive(title, content) {
    return element("details", { class: "mission-archive" }, element("summary", {}, title), content);
  }

  function markdown(text) {
    const content = element("div", { class: "mission-markdown" });
    content.innerHTML = renderMarkdown(text);
    return content;
  }

  function codePreview(labelText, url) {
    const content = element("pre", { class: "mission-code", hidden: "" });
    const trigger = button(labelText, async () => {
      content.textContent = await request(url) || "无差异";
      content.hidden = false;
    });
    return element("div", { class: "mission-preview" }, trigger, content);
  }

  function snapshot(base) {
    const files = element("select", { "aria-label": "已归档文件" });
    const content = element("pre", { class: "mission-code", hidden: "" });
    const viewer = bar(files, button("打开文件", async () => {
      if (!files.value) return;
      content.textContent = await request(base + "?file=" + encodeURIComponent(files.value));
      content.hidden = false;
    }));
    viewer.hidden = true;
    return element("div", {},
      button("浏览验收提交文件", async () => {
        const names = await request(base);
        files.replaceChildren(...names.map((name) => element("option", { value: name }, name)));
        viewer.hidden = false;
      }), viewer, content);
  }

  function appendReview(parent, mission, review) {
    parent.append(headingFor(review.kind === "design" ? "方案评审" : "最终验收"));
    if (review.kind === "design") {
      parent.append(hint(review.summary), markdown(review.markdown));
    } else {
      const designs = mission.reviews.filter((item) => item.kind === "design" && item.createdAt <= review.createdAt);
      designs.forEach((design, index) => parent.append(archive(
        (design.id === review.designId ? "已通过的设计方案" : "设计文档") + " · " + (index + 1),
        markdown(design.markdown),
      )));
      parent.append(
        hint("feature 分支 · " + mission.paths.feature),
        hint("验收提交 · " + review.head),
        hint("开发 worktree · " + mission.paths.development),
        hint("SE 验收 · " + review.acceptanceNote),
        hint("测试结果 · " + review.tests),
        codePreview("查看累计 diff", missionUrl(mission.id) + "/reviews/" + review.id + "/diff"),
        snapshot(missionUrl(mission.id) + "/reviews/" + review.id + "/snapshot"),
      );
      if (review.roundBase !== review.base) {
        parent.append(codePreview("查看本轮 diff", missionUrl(mission.id) + "/reviews/" + review.id + "/diff?round=1"));
      }
      const logs = mission.reviews.filter((item) => item.kind === "final").map((item) => item.head);
      parent.append(archive("历轮提交", element("pre", { class: "mission-code" }, logs.join("\n"))));
    }
    if (review.decision) {
      const label = review.decisionSource === "automatic"
        ? "免评审 · 自动通过"
        : (review.decision === "pass" ? "已通过" : "已打回") + (review.comment ? " · " + review.comment : "");
      parent.append(hint(label));
      return;
    }
    async function decide(decision, comment = "") {
      await request(missionUrl(mission.id) + "/reviews/" + review.id, "POST", { decision, comment });
      await openPermissions();
    }
    const note = element("textarea", { "aria-label": "打回意见", rows: "3", placeholder: "填写打回意见" });
    const sendBack = bar(note, button("确认打回", () => decide("return", note.value)));
    sendBack.hidden = true;
    parent.append(bar(
      button("Pass", () => decide("pass"), "primary"),
      button("打回", () => { sendBack.hidden = false; note.focus(); }),
    ), sendBack);
  }

  async function openDetail(id, reviewId) {
    show(reviewId ? "review" : "detail", reviewId ? "Permission Table" : "Mission 详情");
    detailId = id;
    detailReviewId = reviewId || "";
    const mission = await request(missionUrl(id));
    if (!dialog.open || detailId !== id || screen !== (reviewId ? "review" : "detail")) return;
    detailUpdatedAt = mission.updatedAt;
    heading.textContent = mission.title;
    body.append(bar(
      button(reviewId ? "返回待办" : "返回 Mission Table", reviewId ? openPermissions : () => openList()),
      sessionButton(mission.sessionId),
      !mission.sessionId ? button("修改目标", () => showForm(mission)) : null,
    ));
    body.append(
      hint(mission.status + (mission.error ? " · " + mission.error : "")),
      hint(mission.repo.directory + " @ " + mission.repo.branch),
      hint("免评审：" + (mission.skipHumanReview ? "已开启" : "已关闭")),
    );
    if (reviewId) {
      const review = mission.reviews.find((item) => item.id === reviewId);
      if (!review) throw new Error("评审记录已不可用");
      appendReview(body, mission, review);
      return;
    }
    const controls = [];
    for (const [execution, path, text] of [
      [["blocked", "paused", "recover"].includes(mission.execution), "/retry", "重试"],
      [["running", "queued", "recover"].includes(mission.execution), "/pause", "暂停"],
      [mission.cleanup === "清理待处理", "/cleanup", "重试清理"],
    ]) {
      if (execution) controls.push(button(text, async () => {
        await request(missionUrl(id) + path, "POST", {});
        await openDetail(id);
      }));
    }
    if (controls.length) body.append(bar(...controls));
    if (mission.status !== "已完成" && mission.execution !== "done") {
      body.append(bar(button(mission.skipHumanReview ? "关闭免评审" : "开启免评审", async () => {
        await request(missionUrl(id) + "/review-policy", "PATCH", { skipHumanReview: !mission.skipHumanReview });
        await loadDashboard();
        await openDetail(id);
      })));
    }
    if (mission.cleanup) body.append(hint(mission.cleanup + (mission.cleanupError ? " · " + mission.cleanupError : "")));
    if (mission.devTreeReady) body.append(hint("开发 worktree · " + mission.paths.development));
    body.append(archive("需求与验收标准", markdown(mission.requirement + "\n\n" + mission.criteria)));
    for (const review of mission.reviews) {
      const section = element("div");
      appendReview(section, mission, review);
      body.append(archive((review.kind === "design" ? "设计方案" : "最终验收") + " · " + new Date(review.createdAt).toLocaleString(), section));
    }
    body.append(archive("执行记录", element("ol", { class: "mission-events" },
      ...mission.history.map((entry) => element("li", {}, new Date(entry.timestamp).toLocaleString() + " · " + entry.text)))));
  }

  async function openPermissions() {
    show("permissions", "Permission Table");
    body.append(hint("载入中…"));
    await loadDashboard();
    if (screen === "permissions" && dialog.open) renderPermissions();
  }

  function renderPermissions() {
    listSignature = JSON.stringify([pendingReviews(), model.toolApprovals]);
    body.replaceChildren(headingFor("Mission 评审"));
    const reviews = pendingReviews();
    if (!reviews.length) body.append(hint("暂无待评审 Mission"));
    for (const item of reviews) body.append(bar(button(item.title, () => openDetail(item.id, item.review.id)),
      hint(item.review.kind === "design" ? "方案评审" : "最终验收")));
    body.append(headingFor("工具审批"));
    if (!model.toolApprovals.length) body.append(hint("暂无待审批工具请求"));
    for (const tool of model.toolApprovals) {
      const info = element("div", {},
        element("pre", { class: "mission-code" }, JSON.stringify(tool.input, null, 2)), sessionButton(tool.sessionId));
      for (const [title, behavior] of [["允许", "allow"], ["拒绝", "deny"]]) {
        info.append(button(title, async () => {
          await request("/api/permission-response", "POST", { requestId: tool.requestId, behavior });
          await openPermissions();
        }));
      }
      body.append(archive(tool.character + " · " + tool.toolName, info));
    }
  }

  function attempt(action) {
    return () => action().catch((error) => { notice.textContent = error.message; });
  }

  document.querySelectorAll("[data-mission-open]").forEach((control) => control.addEventListener("click", attempt(() => openList())));
  document.querySelectorAll("[data-permission-open]").forEach((control) => control.addEventListener("click", attempt(openPermissions)));
  document.querySelector("#mission-close").addEventListener("click", () => dialog.close());
  document.addEventListener("click", (event) => {
    const card = event.target.closest("[data-mission-role]");
    if (card) attempt(() => openList(card.dataset.missionRole))();
  });
  window.missionUI = { count: (roleId) => model.counts[roleId] || 0 };
  async function refresh() {
    await loadDashboard();
    if (!dialog.open) return;
    if (screen === "list" && listSignature !== JSON.stringify(model.missions)) renderList();
    if (screen === "detail" && !body.querySelector("details[open]") &&
      model.missions.find((item) => item.id === detailId)?.updatedAt > detailUpdatedAt) await openDetail(detailId);
    if (screen === "review") {
      const pending = model.missions.find((item) => item.id === detailId)?.review;
      if (!pending || pending.id !== detailReviewId) await openPermissions();
      return;
    }
    if (screen === "permissions" && listSignature !== JSON.stringify([pendingReviews(), model.toolApprovals])
      && !body.querySelector("details[open]")) renderPermissions();
  }
  refresh().catch(() => {});
  setInterval(() => refresh().catch(() => {}), 5000);
})();
