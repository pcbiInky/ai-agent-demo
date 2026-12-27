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
  const previewCache = new Map();
  const previewViews = new Map();
  const snapshotCache = new Map();
  const snapshotViews = new Map();
  const reviewDraftCache = new Map();
  let snapshotRequestId = 0;
  const model = { missions: [], counts: {}, toolApprovals: [], settings: {}, roles: [] };
  let screen = "";
  let roleFilter = "";
  let statusFilter = "";
  let listSignature = "";
  let detailId = "";
  let detailReviewId = "";
  let detailRequest = 0;
  let detailFetchTicket = 0;
  let detailAppliedTicket = 0;
  let detailUpdatedAt = 0;
  let detailDependencies = "";
  let detailSignature = "";
  let formIdentity = 0;
  let draftSelection = 0;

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

  function label(text, input, className = "") {
    return element("label", { class: className ? "mission-field " + className : "mission-field" },
      element("span", {}, text), input);
  }

  function hint(text) { return element("p", { class: "mission-hint" }, text); }
  function headingFor(text) { return element("h3", {}, text); }
  function roleName(id) { return model.roles.find((role) => role.id === id)?.name || id || "未配置"; }

  function waitingForDependencies(mission) {
    return mission.execution === "queued" && (mission.dependencies || []).some((dependency) => dependency.execution !== "done");
  }

  function statusFor(mission, waitingText) {
    if (mission.execution === "blocked") return "执行阻塞";
    if (mission.execution === "paused") return "已暂停";
    if (waitingForDependencies(mission)) return waitingText;
    return mission.status;
  }

  function displayStatus(mission) {
    return statusFor(mission, "等待前置 Mission");
  }

  function tableStatus(mission) {
    return statusFor(mission, "等待");
  }

  function formatMissionNumber(number) {
    return Number.isInteger(number) && number > 0 ? "M#" + String(number).padStart(2, "0") : "";
  }

  function dependencyNumbers(mission) {
    const dependencies = Array.isArray(mission.dependencies) ? mission.dependencies : [];
    if (dependencies.length) {
      return dependencies.map((dependency) => {
        const number = formatMissionNumber(dependency?.number);
        if (!number || (dependency.status == null && dependency.execution == null)) return "不可用";
        return number;
      }).join(", ");
    }
    const ids = Array.isArray(mission.dependencyIds) ? mission.dependencyIds : [];
    if (!ids.length) return "-";
    return ids.map(() => "不可用").join(", ");
  }

  function dependencyStatus(dependency) {
    if (dependency.execution === "blocked") return "执行阻塞";
    if (dependency.execution === "paused") return "已暂停";
    return dependency.status;
  }

  async function request(url, method = "GET", payload) {
    const response = await fetch(url, {
      method,
      ...(payload !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
    });
    if (response.status === 204) {
      if (response.ok === false) throw new Error("操作失败");
      return null;
    }
    const content = response.headers.get("content-type")?.includes("application/json")
      ? await response.json() : await response.text();
    if (!response.ok) throw new Error(content.error || String(content) || "操作失败");
    return content;
  }

  function missionUrl(id) { return "/api/missions/" + encodeURIComponent(id); }

  function detailSignatureFor(mission) {
    return JSON.stringify([
      mission.updatedAt,
      mission.dependencies || [],
      mission.canRepublish,
      mission.republishBlockedReason || "",
      mission.requirementRevision || 1,
      mission.followUpMissionId || null,
      mission.previousMissionId || null,
    ]);
  }

  function show(name, title) {
    screen = name;
    heading.textContent = title;
    notice.textContent = "";
    body.replaceChildren();
    pruneDetachedViews();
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
    const statuses = new Set(model.missions.map(tableStatus));
    if (statusFilter && !statuses.has(statusFilter)) statusFilter = "";
    const filter = element("select", { "aria-label": "筛选 Mission 状态" }, element("option", { value: "" }, "所有状态"));
    for (const name of statuses) filter.append(element("option", { value: name }, name));
    filter.value = statusFilter;
    filter.addEventListener("change", () => { statusFilter = filter.value; renderList(); });
    body.replaceChildren(bar(
      button("发布 Mission", () => showForm(null), "primary"),
      button("工作流设置", showSettings),
      filter,
      roleFilter ? button(roleName(roleFilter) + " · 清除筛选", () => { roleFilter = ""; renderList(); }) : null,
    ));
    const rows = model.missions.filter((item) =>
      (!statusFilter || tableStatus(item) === statusFilter) &&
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
      ...["Mission", "阶段", "前置 Mission", "目标分支", roleFilter ? "已完成任务" : "会话"].map((title) => element("th", { scope: "col" }, title)))));
    const rowsElement = element("tbody");
    for (const mission of rows) {
      const status = tableStatus(mission);
      const number = formatMissionNumber(mission.number);
      rowsElement.append(element("tr", {},
        element("td", {},
          number ? element("span", { class: "mission-number" }, number) : null,
          button(mission.title, () => openDetail(mission.id))),
        element("td", {}, element("span", { class: "mission-status" }, status), mission.error ? hint(mission.error) : null),
        element("td", { class: "mission-dependencies" }, dependencyNumbers(mission)),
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
      try {
        const formData = new FormData(form);
        await handler(Object.fromEntries(formData), formData);
      }
      catch (error) { notice.textContent = error.message; }
      finally { control.disabled = false; }
    });
  }

  function draftTitle(draft) {
    return draft.title?.trim() ? draft.title : "未命名草稿";
  }

  function sortDrafts(drafts) {
    return [...drafts].sort((a, b) => {
      const updated = (b.updatedAt || 0) - (a.updatedAt || 0);
      if (updated) return updated;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  function showForm(mission, draft = null) {
    show("form", mission ? "修改 Mission 目标" : "发布 Mission");
    const identity = ++formIdentity;
    let branchRequest = 0;
    const form = element("form", { class: "mission-form" });
    if (!mission) form.noValidate = true;
    let skipReviewInput = null;
    let titleInput = null;
    let requirementInput = null;
    let criteriaInput = null;
    let dependencySelection = null;
    if (!mission) {
      skipReviewInput = element("input", { name: "skipHumanReview", type: "checkbox" });
      titleInput = element("input", { name: "title", required: "", maxlength: "150" });
      requirementInput = element("textarea", { name: "requirement", required: "", rows: "4" });
      criteriaInput = element("textarea", { name: "criteria", required: "", rows: "3" });
      titleInput.value = draft?.title ?? "";
      requirementInput.value = draft?.requirement ?? "";
      criteriaInput.value = draft?.criteria ?? "";
      form.append(
        label("标题", titleInput),
        label("需求", requirementInput),
        label("验收标准", criteriaInput),
        label("免人工评审", skipReviewInput, "mission-field-inline"),
      );
      const candidates = Array.isArray(model.missions) ? [...model.missions] : [];
      const selectedDependencies = new Set();
      const dependencyOptions = element("div", { class: "mission-dependency-options" });
      const dependencySelected = element("span", { class: "mission-dependency-count", "aria-live": "polite" });
      let dependencyQuery = "";
      let dependencyPage = 1;
      let dependencySearch = null;
      function filteredDependencies() {
        const query = dependencyQuery.trim();
        if (!query) return candidates;
        const lower = query.toLowerCase();
        const match = /^m?#?0*(\d+)$/i.exec(query);
        const number = match ? Number(match[1]) : 0;
        return candidates.filter((item) => {
          const title = typeof item.title === "string" ? item.title : "";
          if (title.toLowerCase().includes(lower)) return true;
          return number > 0 && Number.isInteger(item.number) && item.number === number;
        });
      }
      function renderDependencySelection() {
        dependencySelected.textContent = "已选 " + selectedDependencies.size + " 个";
      }
      const dependencyPrev = element("button", { type: "button", class: "btn-secondary" }, "上一页");
      const dependencyNext = element("button", { type: "button", class: "btn-secondary" }, "下一页");
      const dependencyPageInfo = element("span", { class: "mission-dependency-page" });
      const dependencyPagination = bar(dependencyPrev, dependencyPageInfo, dependencyNext);
      dependencyPagination.classList.add("mission-dependency-pagination");
      dependencyPagination.hidden = true;
      function renderDependencyOptions() {
        const matches = filteredDependencies();
        const pageCount = Math.max(1, Math.ceil(matches.length / 10));
        dependencyPage = Math.min(Math.max(1, dependencyPage), pageCount);
        const start = (dependencyPage - 1) * 10;
        const pageItems = matches.slice(start, start + 10);
        if (!candidates.length) {
          dependencyOptions.replaceChildren(hint("暂无可选 Mission"));
        } else if (!matches.length) {
          dependencyOptions.replaceChildren(hint("没有匹配的 Mission"));
        } else {
          dependencyOptions.replaceChildren(...pageItems.map((item) => {
            const checkbox = element("input", { type: "checkbox", name: "dependencyIds", value: item.id });
            checkbox.checked = selectedDependencies.has(item.id);
            checkbox.addEventListener("change", () => {
              if (checkbox.checked) selectedDependencies.add(item.id);
              else selectedDependencies.delete(item.id);
              renderDependencySelection();
            });
            const number = formatMissionNumber(item.number);
            return element("label", { class: "mission-dependency-option" },
              checkbox,
              element("span", { class: "mission-dependency-label" },
                number ? element("span", { class: "mission-number" }, number) : null,
                element("span", { class: "mission-dependency-title" },
                  item.title + " · " + item.branch + " · " + displayStatus(item))));
          }));
        }
        renderDependencySelection();
        dependencyPrev.disabled = dependencyPage <= 1;
        dependencyNext.disabled = dependencyPage >= pageCount;
        dependencyPageInfo.textContent = "第 " + dependencyPage + " / " + pageCount + " 页";
        if (pageCount <= 1) {
          dependencyPagination.hidden = true;
          return;
        }
        dependencyPagination.hidden = false;
      }
      dependencyPrev.addEventListener("click", () => {
        if (dependencyPage <= 1) return;
        dependencyPage -= 1;
        renderDependencyOptions();
      });
      dependencyNext.addEventListener("click", () => {
        dependencyPage += 1;
        renderDependencyOptions();
      });
      dependencySelection = {
        ids() {
          return candidates.filter((item) => selectedDependencies.has(item.id)).map((item) => item.id);
        },
        reset() {
          selectedDependencies.clear();
          dependencyQuery = "";
          dependencyPage = 1;
          if (dependencySearch) dependencySearch.value = "";
          renderDependencyOptions();
        },
      };
      const dependencyField = element("div", { class: "mission-field mission-dependency-field" },
        element("span", {}, "前置 Mission"));
      if (candidates.length > 10) {
        dependencySearch = element("input", {
          type: "search", "aria-label": "查询前置 Mission", placeholder: "查询前置 Mission",
        });
        dependencySearch.value = dependencyQuery;
        dependencySearch.addEventListener("input", () => {
          dependencyQuery = dependencySearch.value;
          dependencyPage = 1;
          renderDependencyOptions();
        });
        dependencySearch.addEventListener("keydown", (event) => {
          if (event.key === "Enter") event.preventDefault();
        });
        dependencyField.append(dependencySearch);
      }
      dependencyField.append(dependencySelected, dependencyOptions, dependencyPagination);
      renderDependencyOptions();
      form.append(dependencyField);
    }
    const directory = element("input", { name: "directory", required: "", placeholder: "/path/to/repository" });
    directory.value = mission ? mission.repo.directory : draft?.directory ?? "";
    const branch = element("select", { name: "branch", required: "" });
    const branchHint = hint("");
    branchHint.hidden = true;
    const savedBranch = mission ? mission.repo.branch : draft?.branch ?? "";
    function setBranchPrompt(text) {
      branchHint.textContent = text;
      branchHint.hidden = !text;
    }
    function resetBranch() {
      branch.replaceChildren(element("option", { value: "" }, "先加载目标分支"));
      branch.value = "";
    }
    function showBranch(value) {
      branch.replaceChildren(
        element("option", { value: "" }, "请选择目标分支"),
        ...(value ? [element("option", { value }, value)] : []),
      );
      branch.value = value || "";
    }
    if (mission || draft) showBranch(savedBranch);
    else resetBranch();
    async function loadBranches(preferred, restoring) {
      const requested = directory.value;
      const sequence = ++branchRequest;
      const current = () => identity === formIdentity && screen === "form" && dialog.open && sequence === branchRequest && directory.value === requested;
      setBranchPrompt("");
      try {
        const data = await request("/api/missions/branches?directory=" + encodeURIComponent(requested));
        if (!current()) return;
        const names = data.names || [];
        branch.replaceChildren(
          element("option", { value: "" }, "请选择目标分支"),
          ...names.map((name) => element("option", { value: name }, name)),
        );
        if (restoring) {
          if (preferred && names.includes(preferred)) {
            branch.value = preferred;
          } else if (preferred) {
            branch.append(element("option", { value: preferred }, preferred));
            branch.value = preferred;
            const message = "目标分支不存在，请重新选择";
            setBranchPrompt(message);
            notice.textContent = message;
          } else {
            branch.value = "";
          }
        } else {
          branch.value = names.includes(preferred) ? preferred : (data.current || "");
        }
      } catch (error) {
        if (!current()) return;
        if (restoring) showBranch(preferred);
        setBranchPrompt("无法加载目标分支，请重新选择");
        notice.textContent = error.message;
      }
    }
    const browse = button("浏览", () => openWorkspaceDirectoryPicker(directory, notice, browse));
    const load = button("加载分支", () => loadBranches(branch.value, Boolean(branch.value)));
    directory.addEventListener("input", () => {
      branchRequest++;
      setBranchPrompt("");
      resetBranch();
    });
    directory.addEventListener("input", resetBranch);
    form.append(label("目标代码目录", directory), bar(browse, load), label("目标分支", branch), branchHint);
    const saveDraft = mission ? null : element("button", { class: "btn-secondary", type: "button" }, "保存草稿");
    const publish = element("button", { class: "btn-primary", type: "submit" }, mission ? "保存目标" : "发布");
    const savedHint = mission ? null : hint("");
    if (savedHint) savedHint.hidden = true;
    let writing = false;
    let draftId = draft ? draft.id : null;
    let draftVersion = draft ? draft.version : null;
    let activeDetailLoad = null;
    const detailLoadWaiters = new Set();
    let draftItems = [];
    let draftListState = mission ? "ready" : "loading";
    let draftListError = "";
    let draftListMutation = 0;
    const draftUpserts = new Map();
    const draftDeletes = new Set();
    let draftPanel = null;
    let draftList = null;
    const isActive = () => identity === formIdentity && screen === "form" && dialog.open;

    function syncControls() {
      if (saveDraft) saveDraft.disabled = writing;
      publish.disabled = writing;
      if (draftPanel) {
        for (const control of draftPanel.querySelectorAll(".mission-draft-delete")) control.disabled = writing;
      }
    }

    function notifyDetailLoadChange() {
      const waiters = [...detailLoadWaiters];
      detailLoadWaiters.clear();
      for (const resolve of waiters) resolve();
    }

    async function waitForDetailLoad() {
      while (activeDetailLoad) {
        const pending = activeDetailLoad;
        let finish;
        const changed = new Promise((resolve) => {
          finish = () => {
            detailLoadWaiters.delete(finish);
            resolve();
          };
          detailLoadWaiters.add(finish);
        });
        try {
          await Promise.race([pending.catch(() => {}), changed]);
        } finally {
          detailLoadWaiters.delete(finish);
        }
      }
    }

    function renderDraftList() {
      if (!draftList) return;
      draftList.replaceChildren();
      if (draftListState === "loading") {
        draftList.append(hint("草稿加载中…"));
      } else if (draftListState === "error") {
        draftList.append(hint("草稿读取失败：" + draftListError));
      }
      if (!draftItems.length) {
        if (draftListState === "ready") draftList.append(hint("暂无草稿"));
        return;
      }
      for (const item of draftItems) {
        const title = draftTitle(item);
        const open = element("button", { type: "button", class: "btn-secondary mission-draft-title" }, title);
        open.addEventListener("click", () => { selectDraft(item); });
        const remove = element("button", {
          type: "button", class: "btn-secondary mission-draft-delete", "aria-label": "删除草稿 " + title,
        }, "×");
        remove.disabled = writing;
        remove.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          removeDraft(item);
        });
        draftList.append(element("div", { class: "mission-draft-item" },
          element("div", { class: "mission-draft-row" }, open, remove),
          hint(new Date(item.updatedAt).toLocaleString()),
        ));
      }
    }

    async function loadDrafts() {
      draftListState = "loading";
      draftListError = "";
      renderDraftList();
      const mutation = draftListMutation;
      let data;
      try {
        data = await request("/api/missions/drafts");
      } catch (error) {
        if (!isActive()) return;
        draftListState = "error";
        draftListError = error.message;
        renderDraftList();
        return;
      }
      if (!isActive()) return;
      const serverDrafts = Array.isArray(data.drafts) ? data.drafts : [];
      if (mutation === draftListMutation) {
        draftUpserts.clear();
        draftDeletes.clear();
        draftItems = sortDrafts(serverDrafts);
      } else {
        const merged = new Map(serverDrafts.map((draft) => [draft.id, draft]));
        for (const id of draftDeletes) merged.delete(id);
        for (const [id, item] of draftUpserts) merged.set(id, item);
        draftItems = sortDrafts([...merged.values()]);
      }
      draftListState = "ready";
      renderDraftList();
    }

    function applyDraft(record) {
      draftId = record.id;
      draftVersion = record.version;
      titleInput.value = record.title ?? "";
      requirementInput.value = record.requirement ?? "";
      criteriaInput.value = record.criteria ?? "";
      directory.value = record.directory ?? "";
      if (skipReviewInput) skipReviewInput.checked = false;
      if (dependencySelection) dependencySelection.reset();
      branchRequest++;
      setBranchPrompt("");
      showBranch(record.branch ?? "");
      savedHint.textContent = "";
      savedHint.hidden = true;
      if (directory.value) loadBranches(record.branch ?? "", true);
    }

    function selectDraft(item) {
      if (!isActive() || (writing && !activeDetailLoad)) return;
      notice.textContent = "";
      const selection = ++draftSelection;
      const task = (async () => {
        let record;
        try {
          record = await request("/api/missions/drafts/" + encodeURIComponent(item.id));
        } catch (error) {
          if (isActive() && selection === draftSelection) notice.textContent = error.message;
          return;
        }
        if (!isActive() || selection !== draftSelection) return;
        applyDraft(record);
      })();
      activeDetailLoad = task;
      notifyDetailLoadChange();
      task.finally(() => {
        if (activeDetailLoad === task) {
          activeDetailLoad = null;
          notifyDetailLoadChange();
        }
      }).catch(() => {});
    }

    function upsertDraft(record) {
      const item = {
        id: record.id,
        title: typeof record.title === "string" ? record.title : "",
        updatedAt: record.updatedAt,
      };
      draftItems = sortDrafts([...draftItems.filter((entry) => entry.id !== item.id), item]);
      draftUpserts.set(item.id, item);
      draftDeletes.delete(item.id);
      draftListMutation++;
      renderDraftList();
    }

    async function removeDraft(item) {
      if (writing || !isActive()) return;
      notice.textContent = "";
      writing = true;
      syncControls();
      try {
        await waitForDetailLoad();
        if (!isActive()) return;
        await request("/api/missions/drafts/" + encodeURIComponent(item.id), "DELETE");
        if (!isActive()) return;
        draftItems = draftItems.filter((entry) => entry.id !== item.id);
        draftUpserts.delete(item.id);
        draftDeletes.add(item.id);
        draftListMutation++;
        if (draftId === item.id) {
          draftId = null;
          draftVersion = null;
          savedHint.textContent = "";
          savedHint.hidden = true;
        }
        renderDraftList();
      } catch (error) {
        if (isActive()) notice.textContent = error.message;
      } finally {
        writing = false;
        if (isActive()) syncControls();
      }
    }

    function fields() {
      return {
        title: titleInput.value,
        requirement: requirementInput.value,
        criteria: criteriaInput.value,
        directory: directory.value,
        branch: branch.value,
        ...(skipReviewInput ? { skipHumanReview: skipReviewInput.checked } : {}),
      };
    }
    if (saveDraft) {
      saveDraft.addEventListener("click", async () => {
        if (writing || !isActive()) return;
        notice.textContent = "";
        savedHint.textContent = "";
        savedHint.hidden = true;
        writing = true;
        syncControls();
        try {
          await waitForDetailLoad();
          if (!isActive()) return;
          const payload = fields();
          const record = draftId
            ? await request("/api/missions/drafts/" + encodeURIComponent(draftId), "PUT", { ...payload, version: draftVersion })
            : await request("/api/missions/drafts", "POST", payload);
          if (!isActive()) return;
          draftId = record.id;
          draftVersion = record.version;
          savedHint.textContent = "草稿已保存";
          savedHint.hidden = false;
          upsertDraft(record);
        } catch (error) {
          if (isActive()) notice.textContent = error.message;
        } finally {
          writing = false;
          if (isActive()) syncControls();
        }
      });
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (writing || !isActive()) return;
      notice.textContent = "";
      writing = true;
      syncControls();
      try {
        await waitForDetailLoad();
        if (!isActive()) return;
        if (mission) {
          const item = await request(missionUrl(mission.id) + "/target", "PATCH", {
            directory: directory.value,
            branch: branch.value,
          });
          if (!isActive()) return;
          await openDetail(item.id);
        } else {
          const item = await request("/api/missions", "POST", {
            ...fields(),
            dependencyIds: dependencySelection ? dependencySelection.ids() : [],
          });
          if (!isActive()) return;
          await openDetail(item.id);
        }
      } catch (error) {
        if (isActive()) notice.textContent = error.message;
      } finally {
        writing = false;
        if (isActive()) syncControls();
      }
    });
    form.append(bar(publish, button("返回", () => openList())));
    if (mission) {
      body.append(form);
      if (directory.value) loadBranches(savedBranch, true);
      return;
    }
    draftList = element("div", { class: "mission-draft-list" });
    draftPanel = element("aside", { class: "mission-draft-panel", "aria-label": "草稿" },
      saveDraft, savedHint, draftList);
    body.append(element("div", { class: "mission-publish-layout" }, form, draftPanel));
    if ((mission || draft) && directory.value) loadBranches(savedBranch, true);
    loadDrafts();
  }

  function showRepublishForm(mission) {
    const followUp = mission.execution === "done";
    const submitLabel = followUp ? "发布后续 Mission" : "重新发布";
    const identity = ++formIdentity;
    show("republish", followUp ? "修改需求并发布后续 Mission" : "修改需求");
    const form = element("form", { class: "mission-form" });
    form.noValidate = true;
    const requirementInput = element("textarea", {
      name: "requirement", required: "", rows: "4", maxlength: "12000",
    });
    const criteriaInput = element("textarea", {
      name: "criteria", required: "", rows: "3", maxlength: "12000",
    });
    requirementInput.value = mission.requirement || "";
    criteriaInput.value = mission.criteria || "";
    const formError = element("p", { class: "mission-form-error", role: "alert" });
    const submit = element("button", { class: "btn-primary", type: "submit" }, submitLabel);
    const back = button("返回", () => openDetail(mission.id));
    let writing = false;
    const isActive = () => identity === formIdentity && screen === "republish" && dialog.open;
    const sync = () => {
      submit.disabled = writing;
      back.disabled = writing;
    };
    form.append(
      hint(followUp
        ? "将基于该 Mission 发布后续 Mission，原条目保持完成状态与关联"
        : "重新发布后需求版本为第 " + ((mission.requirementRevision || 1) + 1) + " 版"),
      label("需求", requirementInput),
      label("验收标准", criteriaInput),
      formError,
      bar(submit, back),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (writing || !isActive()) return;
      notice.textContent = "";
      formError.textContent = "";
      writing = true;
      sync();
      try {
        const item = await request(missionUrl(mission.id) + "/republish", "POST", {
          requirement: requirementInput.value,
          criteria: criteriaInput.value,
          expectedRevision: mission.requirementRevision || 1,
        });
        if (!isActive()) return;
        try {
          await loadDashboard();
        } catch {
          // 重新发布已在服务端生效，仪表盘刷新失败由后续轮询恢复。
        }
        if (!isActive()) return;
        await openDetail(item.id);
      } catch (error) {
        if (isActive()) formError.textContent = error.message;
      } finally {
        writing = false;
        if (isActive()) sync();
      }
    });
    sync();
    body.append(form);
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
    const views = previewViews.get(url) || new Set();
    views.add({ content });
    previewViews.set(url, views);
    const cached = previewCache.get(url);
    if (cached) {
      content.textContent = cached.text;
      content.hidden = false;
    }
    const trigger = button(labelText, async () => {
      const text = await request(url) || "无差异";
      previewCache.set(url, { text });
      const liveViews = previewViews.get(url);
      if (!liveViews) return;
      for (const entry of [...liveViews]) {
        if (!entry.content.isConnected) {
          liveViews.delete(entry);
          continue;
        }
        entry.content.textContent = text;
        entry.content.hidden = false;
      }
    });
    return element("div", { class: "mission-preview" }, trigger, content);
  }

  function snapshot(base) {
    const files = element("select", { "aria-label": "已归档文件" });
    const content = element("pre", { class: "mission-code", hidden: "" });
    const applyContent = () => {
      const state = snapshotCache.get(base) || {};
      if (typeof state.content === "string" && state.file && state.file === files.value) {
        content.textContent = state.content;
        content.hidden = false;
      } else {
        content.hidden = true;
      }
    };
    const rememberSelection = () => {
      if (!files.value) return;
      const state = snapshotCache.get(base) || {};
      if (state.selectedFile !== files.value) {
        state.selectedFile = files.value;
        snapshotCache.set(base, state);
      }
      applyContent();
    };
    files.addEventListener("change", rememberSelection);
    files.addEventListener("input", rememberSelection);
    const viewer = bar(files, button("打开文件", async () => {
      const file = files.value;
      if (!file) return;
      const requestId = ++snapshotRequestId;
      const state = snapshotCache.get(base) || {};
      state.requestId = requestId;
      state.pendingFile = file;
      state.selectedFile = file;
      snapshotCache.set(base, state);
      let text;
      try {
        text = await request(base + "?file=" + encodeURIComponent(file));
      } catch (error) {
        const latestFailure = snapshotCache.get(base);
        if (latestFailure?.requestId === requestId) {
          latestFailure.pendingFile = null;
          snapshotCache.set(base, latestFailure);
        }
        throw error;
      }
      const latest = snapshotCache.get(base);
      if (!latest || latest.requestId !== requestId) return;
      latest.file = file;
      latest.content = text;
      latest.pendingFile = null;
      if (!latest.names) latest.names = [...files.options].map((option) => option.value);
      snapshotCache.set(base, latest);
      const liveViews = snapshotViews.get(base);
      if (!liveViews) return;
      for (const entry of [...liveViews]) {
        if (!entry.files.isConnected) {
          liveViews.delete(entry);
          continue;
        }
        if (entry.files.value !== file) continue;
        entry.content.textContent = text;
        entry.content.hidden = false;
      }
    }));
    viewer.hidden = true;
    const views = snapshotViews.get(base) || new Set();
    views.add({ files, content, viewer });
    snapshotViews.set(base, views);
    const cached = snapshotCache.get(base);
    if (cached?.names) {
      files.replaceChildren(...cached.names.map((name) => element("option", { value: name }, name)));
      const selected = cached.selectedFile && cached.names.includes(cached.selectedFile)
        ? cached.selectedFile
        : cached.pendingFile && cached.names.includes(cached.pendingFile)
          ? cached.pendingFile
          : cached.file && cached.names.includes(cached.file) ? cached.file : "";
      if (selected) files.value = selected;
      if (typeof cached.content === "string" && cached.file && cached.file === files.value) {
        content.textContent = cached.content;
        content.hidden = false;
      }
      viewer.hidden = false;
    }
    return element("div", {},
      button("浏览验收提交文件", async () => {
        const names = await request(base);
        const previous = snapshotCache.get(base) || {};
        const selected = previous.selectedFile && names.includes(previous.selectedFile)
          ? previous.selectedFile
          : previous.pendingFile && names.includes(previous.pendingFile)
            ? previous.pendingFile
            : previous.file && names.includes(previous.file) ? previous.file : "";
        snapshotCache.set(base, { ...previous, names, ...(selected && { selectedFile: selected }) });
        const liveViews = snapshotViews.get(base);
        if (!liveViews) return;
        for (const entry of [...liveViews]) {
          if (!entry.files.isConnected) {
            liveViews.delete(entry);
            continue;
          }
          entry.files.replaceChildren(...names.map((name) => element("option", { value: name }, name)));
          if (selected) entry.files.value = selected;
          if (typeof previous.content === "string" && previous.file && previous.file === entry.files.value) {
            entry.content.textContent = previous.content;
            entry.content.hidden = false;
          } else if (previous.file && previous.file !== entry.files.value) {
            entry.content.hidden = true;
          }
          entry.viewer.hidden = false;
        }
      }), viewer, content);
  }

  function syncSnapshotSelections() {
    for (const [base, views] of snapshotViews) {
      for (const entry of [...views]) {
        if (!entry.files.isConnected) {
          views.delete(entry);
          continue;
        }
        if (!entry.files.value) continue;
        const state = snapshotCache.get(base) || {};
        if (state.selectedFile === entry.files.value) continue;
        state.selectedFile = entry.files.value;
        snapshotCache.set(base, state);
      }
      if (!views.size) snapshotViews.delete(base);
    }
  }

  function pruneDetachedViews() {
    for (const [url, views] of previewViews) {
      for (const entry of [...views]) {
        if (!entry.content.isConnected) views.delete(entry);
      }
      if (!views.size) previewViews.delete(url);
    }
    for (const [base, views] of snapshotViews) {
      for (const entry of [...views]) {
        if (!entry.files.isConnected) views.delete(entry);
      }
      if (!views.size) snapshotViews.delete(base);
    }
  }

  function versionPaths(mission, review) {
    const revision = review.revision || 1;
    if (revision === (mission.requirementRevision || 1)) return mission.paths;
    const archived = (mission.requirementHistory || []).find((entry) => entry.revision === revision);
    return archived?.paths || mission.paths;
  }

  function appendReview(parent, mission, review) {
    parent.append(headingFor(review.kind === "design" ? "方案评审" : "最终验收"));
    const revision = review.revision || 1;
    if (review.kind === "design") {
      parent.append(hint(review.summary), markdown(review.markdown));
    } else {
      const paths = versionPaths(mission, review);
      const designs = mission.reviews.filter((item) =>
        item.kind === "design" && (item.revision || 1) === revision && item.createdAt <= review.createdAt);
      designs.forEach((design, index) => parent.append(archive(
        (design.id === review.designId ? "已通过的设计方案" : "设计文档") + " · " + (index + 1),
        markdown(design.markdown),
      )));
      parent.append(
        hint("feature 分支 · " + paths.feature),
        hint("验收提交 · " + review.head),
        hint("开发 worktree · " + paths.development),
        hint("SE 验收 · " + review.acceptanceNote),
        hint("测试结果 · " + review.tests),
        codePreview("查看累计 diff", missionUrl(mission.id) + "/reviews/" + review.id + "/diff"),
        snapshot(missionUrl(mission.id) + "/reviews/" + review.id + "/snapshot"),
      );
      if (review.roundBase !== review.base) {
        parent.append(codePreview("查看本轮 diff", missionUrl(mission.id) + "/reviews/" + review.id + "/diff?round=1"));
      }
      const logs = mission.reviews.filter((item) => item.kind === "final" && (item.revision || 1) === revision)
        .map((item) => item.head);
      parent.append(archive("历轮提交", element("pre", { class: "mission-code" }, logs.join("\n"))));
    }
    const draftKey = mission.id + ":" + review.id;
    if (review.superseded) {
      reviewDraftCache.delete(draftKey);
      parent.append(hint("已被重新发布取代，旧版评审待办已失效"));
      return;
    }
    if (review.decision) {
      reviewDraftCache.delete(draftKey);
      const label = review.decisionSource === "automatic"
        ? "免评审 · 自动通过"
        : (review.decision === "pass" ? "已通过" : "已打回") + (review.comment ? " · " + review.comment : "");
      parent.append(hint(label));
      return;
    }
    async function decide(decision, comment = "") {
      await request(missionUrl(mission.id) + "/reviews/" + review.id, "POST", { decision, comment });
      reviewDraftCache.delete(draftKey);
      await openPermissions();
    }
    const draft = reviewDraftCache.get(draftKey) || {};
    const note = element("textarea", { "aria-label": "打回意见", rows: "3", placeholder: "填写打回意见" });
    note.value = draft.comment || "";
    const rememberDraft = (changes) => {
      reviewDraftCache.set(draftKey, { ...(reviewDraftCache.get(draftKey) || {}), ...changes });
    };
    note.addEventListener("input", () => { rememberDraft({ comment: note.value }); });
    const sendBack = bar(note, button("确认打回", () => decide("return", note.value)));
    sendBack.hidden = draft.open !== true;
    parent.append(bar(
      button("Pass", () => decide("pass"), "primary"),
      button("打回", () => {
        sendBack.hidden = false;
        rememberDraft({ open: true, comment: note.value });
        note.focus();
      }),
    ), sendBack);
  }

  async function openDetail(id, reviewId, options = {}) {
    const background = options.background === true;
    const targetScreen = reviewId ? "review" : "detail";
    const targetReviewId = reviewId || "";
    const requestIdentity = background ? detailRequest : ++detailRequest;
    if (!background) show(targetScreen, reviewId ? "Permission Table" : "Mission 详情");
    detailId = id;
    detailReviewId = targetReviewId;
    const isCurrentDetail = () => dialog.open && screen === targetScreen && detailId === id
      && detailReviewId === targetReviewId && detailRequest === requestIdentity;
    const fetchTicket = ++detailFetchTicket;
    let mission;
    try {
      mission = await request(missionUrl(id));
    } catch (error) {
      if (!background && isCurrentDetail()) notice.textContent = error.message;
      return;
    }
    if (!isCurrentDetail()) return;
    if (background && fetchTicket <= detailAppliedTicket) return;
    detailAppliedTicket = Math.max(detailAppliedTicket, fetchTicket);
    const openArchives = background
      ? new Set([...body.querySelectorAll("details")]
        .filter((node) => node.open)
        .map((node) => node.querySelector("summary")?.textContent || ""))
      : new Set();
    if (background) {
      syncSnapshotSelections();
      notice.textContent = "";
      body.replaceChildren();
      pruneDetachedViews();
    }
    detailUpdatedAt = mission.updatedAt;
    detailDependencies = JSON.stringify(mission.dependencies || []);
    detailSignature = detailSignatureFor(mission);
    heading.textContent = mission.title;
    const republishControls = [];
    if (!reviewId) {
      if (mission.followUpMissionId) {
        republishControls.push(button("查看后续 Mission", () => openDetail(mission.followUpMissionId)));
      } else {
        const modify = button("修改需求", () => showRepublishForm(mission));
        if (!mission.canRepublish) {
          modify.disabled = true;
          if (mission.republishBlockedReason) modify.title = mission.republishBlockedReason;
        }
        republishControls.push(modify);
      }
      if (mission.previousMissionId) {
        republishControls.push(button("查看原 Mission", () => openDetail(mission.previousMissionId)));
      }
    }
    body.append(bar(
      button(reviewId ? "返回待办" : "返回 Mission Table", reviewId ? openPermissions : () => openList()),
      sessionButton(mission.sessionId),
      !mission.sessionId ? button("修改目标", () => showForm(mission)) : null,
      ...republishControls,
    ));
    body.append(
      hint(displayStatus(mission) + (mission.error ? " · " + mission.error : "")),
      hint(mission.repo.directory + " @ " + mission.repo.branch),
      hint("免评审：" + (mission.skipHumanReview ? "已开启" : "已关闭")),
      hint("需求版本 · 第 " + (mission.requirementRevision || 1) + " 版"),
    );
    if (!reviewId && mission.canRepublish === false && mission.republishBlockedReason) {
      body.append(hint(mission.republishBlockedReason));
    }
    if (mission.execution === "blocked" && mission.sessionId) {
      body.append(hint("可在会话中向角色确认问题。准备继续后，在此点击重试。"));
    }
    if (reviewId) {
      const review = mission.reviews.find((item) => item.id === reviewId);
      if (!review) throw new Error("评审记录已不可用");
      appendReview(body, mission, review);
      return;
    }
    if (mission.dependencyIds?.length) {
      body.append(headingFor("前置 Mission"));
      for (const dependency of mission.dependencies || []) {
        if (dependency.status == null && dependency.execution == null) {
          body.append(hint("前置 Mission 不可用 · " + dependency.id));
        } else {
          body.append(bar(button(dependency.title + " · " + dependencyStatus(dependency), () => openDetail(dependency.id))));
        }
      }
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
    const revision = mission.requirementRevision || 1;
    body.append(archive("需求与验收标准 · 第 " + revision + " 版", markdown(mission.requirement + "\n\n" + mission.criteria)));
    const history = Array.isArray(mission.requirementHistory) ? [...mission.requirementHistory] : [];
    history.sort((left, right) => left.revision - right.revision);
    for (const entry of history) {
      const section = element("div");
      if (entry.paths) {
        section.append(
          hint("feature 分支 · " + entry.paths.feature),
          hint("开发 worktree · " + entry.paths.development),
        );
      }
      section.append(markdown((entry.requirement || "") + "\n\n" + (entry.criteria || "")));
      for (const review of mission.reviews.filter((item) => (item.revision || 1) === entry.revision)) {
        const reviewSection = element("div");
        appendReview(reviewSection, mission, review);
        section.append(archive(
          (review.kind === "design" ? "设计方案" : "最终验收") + " · " + new Date(review.createdAt).toLocaleString(),
          reviewSection,
        ));
      }
      body.append(archive("历史版本 · 第 " + entry.revision + " 版", section));
    }
    for (const review of mission.reviews.filter((item) => (item.revision || 1) === revision)) {
      const section = element("div");
      appendReview(section, mission, review);
      body.append(archive((review.kind === "design" ? "设计方案" : "最终验收") + " · " + new Date(review.createdAt).toLocaleString(), section));
    }
    body.append(archive("执行记录", element("ol", { class: "mission-events" },
      ...mission.history.map((entry) => element("li", {}, new Date(entry.timestamp).toLocaleString() + " · " + entry.text)))));
    if (background) {
      for (const node of body.querySelectorAll("details")) {
        if (openArchives.has(node.querySelector("summary")?.textContent || "")) node.open = true;
      }
    }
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
    if (screen === "detail") {
      const current = model.missions.find((item) => item.id === detailId);
      if (current && detailSignatureFor(current) !== detailSignature) {
        const targetDetailId = detailId;
        await openDetail(targetDetailId, undefined, { background: true });
      }
    }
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
