// ── 状态 ──────────────────────────────────────────────────
const state = {
  sessionId: null,
  characters: {},      // name -> { cli, avatar, id, archived, model }
  profiles: {},        // (deprecated, kept for backwards compat during transition)
  sessionMembers: [],  // 当前会话的成员角色列表 [{ id, name, cli, ... }]
  sessionMeta: { title: "新对话", displayTitle: "新对话", titleCustomized: false, workingDirectory: "" },
  sessionMetaReady: false,
  sessionMetaSessionId: null,
  sessionMetaLoadFailed: false,
  missionRoleIds: null, // Mission 会话配置的角色范围（ID 或展示名，来自会话元数据）
  missionRoleDetails: null, // Mission 配置角色详情（即使角色已移出会话成员也可用于 @ 提示）
  sessionMembersReady: false,
  sessionMembersSessionId: null,
  sessionMembersLoadFailed: false,
  inputDrafts: {},
  sessionMetaCache: {},
  pendingNormalDraftCarry: null,
  sessionReadCounts: null,
  sessionSummaries: {},
  eventSource: null,
  lastEventSeq: 0,   // 历史快照的事件序号，SSE 按此续订，刷新/断线不丢事件
  // 右侧栏统计 - 动态按角色名统计
  stats: { total: 0, byRole: {} },
  // 角色状态: "online" | "thinking"
  charStatus: {},
  // thinking 中的 messageId -> Set<character>
  thinkingMap: {},
  unreadCount: 0,
  isLoadingHistory: false,
  isComposing: false,
  lastSpeaker: null,
  // 用户消息 messageId -> DOM 元素（Mission 回执/SSE 按同一消息 ID 去重）
  userMessageElements: {},
  // 正在发送的 Mission 人工消息 { requestId, sessionId, text, element, messageId }
  pendingHumanMessages: [],
  // sessionId -> { requestId, text }：发送失败后保留文本并复用同一条请求 ID
  retryHumanMessages: {},
  // Thread 相关
  threads: {},
  activeThreadId: null,
  // 消息 ID -> DOM 元素映射
  messageElements: {},
  // 文件修改记录: "character|messageId" -> { filePath -> changes[] }（仅执行成功的编辑类工具）
  fileChanges: {},
  // 权限请求索引: requestId -> SSE permission 事件数据（等待 permission-executed 归档）
  permRequestIndex: {},
  // "character|messageId" -> replyId，用于执行结果晚于回复到达时补挂目录
  replyByThinking: {},
  // "character|messageId" -> 兜底挂载了文件修改目录的元素（过程记录容器/错误气泡），
  // 回复真正到达后要清掉上面的目录，避免与回复里的重复
  diffDirFallbackHost: {},
  skills: [],
  skillConfig: null,
  skillTraces: [],
  settingsTab: "roles",
};

const PROFILE_STORAGE_KEY = "characterProfilesV2";
const SESSION_READ_COUNTS_KEY = "sessionReadCountsV1";
const SESSION_LIST_REFRESH_MS = 3000;
const BOTTOM_THRESHOLD_PX = 40;
let sessionSwitchToken = 0;
// Mission @ 菜单打开时的触发位置快照：点击选项按打开菜单的开头 @ 替换，不受之后光标移动影响。
let mentionTrigger = null;

// 局域网 HTTP 页面可能不是安全上下文，crypto.randomUUID 不可用；提供等价 UUID 兜底
function generateId() {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (c && typeof c.randomUUID === "function") {
    try { return c.randomUUID(); } catch { /* 继续走兜底 */ }
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ── DOM 元素 ──────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
const $messages = $("#messages");
const $input = $("#message-input");
const $sendBtn = $("#send-btn");
const $chatContainer = $("#chat-container");
const $jumpToLatestBtn = $("#jump-to-latest-btn");
const $permFloatLayer = $("#perm-float-layer");
const $sessionDisplay = $("#session-id-display");
const $newSessionBtn = $("#new-session-btn");
const $sessionList = $("#session-list");
const $mentionHints = $("#mention-hints");
const $charStatuses = $("#character-statuses");
const $chatTitleText = $("#chat-title-text");
const $chatSubtitle = $("#chat-subtitle");
const $editSessionMetaBtn = $("#edit-session-meta-btn");
const $settingsBtn = $("#settings-btn");
const $settingsModal = $("#settings-modal");
const $settingsForm = $("#settings-form");
const $settingsError = $("#settings-error");
const $settingsSaveBtn = $("#settings-save-btn");
const $settingsCancelBtn = $("#settings-cancel-btn");
const $settingsTitle = $("#settings-title");
const $settingsSubtitle = $("#settings-subtitle");
const $settingsSkillsPanel = $("#settings-skills-panel");
const $settingsAppearancePanel = $("#settings-appearance-panel");
const $threadPanel = $("#thread-panel");
const $threadMessages = $("#thread-messages");
const $threadCloseBtn = $("#thread-close-btn");
const $diffPanel = $("#diff-panel");
const $diffPanelTitle = $("#diff-panel-title");
const $diffPanelSub = $("#diff-panel-sub");
const $diffPanelContent = $("#diff-panel-content");
const $diffCloseBtn = $("#diff-close-btn");
const $diffNav = $("#diff-nav");
const $diffNavPrev = $("#diff-nav-prev");
const $diffNavCount = $("#diff-nav-count");
const $diffNavNext = $("#diff-nav-next");
const $diffResizeHandle = $("#diff-resize-handle");
const $skillTraceList = $("#skill-trace-list");
const $skillList = $("#skill-list");

// ── 初始化 ────────────────────────────────────────────────
async function init() {
  await loadCharacters();
  initProfiles();

  // 初始化角色状态
  for (const name of Object.keys(state.characters)) {
    state.charStatus[name] = "online";
  }

  // Session
  state.sessionId = sessionStorage.getItem("sessionId");
  if (!state.sessionId) {
    state.sessionId = generateId();
    sessionStorage.setItem("sessionId", state.sessionId);
  }
  $sessionDisplay.textContent = state.sessionId.slice(0, 8) + "...";

  await loadSessionMeta();
  await loadSessionMembers();
  renderStaticCharacterTexts();
  renderCharStatuses();
  scheduleSessionRoleCardRefresh();

  await loadHistory();
  await loadSessionList();
  startSessionListRefresh();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") loadSessionList();
  });
  await loadSkillsOverview();
  await loadSkillTraces();
  connectSSE();
  setupInput();
  setupMentionHints();
  setupChatScroll();
  setupSettings();
    setupSessionMetaEditor();
  setupThreadPanel();
  setupDiffPanel();
  setupOutsideClickDismiss();
  setupPermFloatLayer();

  $newSessionBtn.addEventListener("click", () => showNewSessionModal());
}

async function loadCharacters() {
  const res = await fetch("/api/characters");
  const data = await res.json();
  state.characters = data.characters;
}

async function loadSessionMembers() {
  const targetSessionId = state.sessionId;
  const loadToken = sessionSwitchToken;
  const wasReady = isSessionMembersReady(targetSessionId);
  let members = null;
  let payloadScope = null;
  let payloadRoleDetails = null;
  try {
    const res = await fetch(`/api/sessions/${targetSessionId}/members`);
    if (res && res.ok === false) throw new Error("加载会话成员失败");
    const data = await res.json();
    members = Array.isArray(data.members) ? data.members : [];
    payloadScope = extractMissionRoleScope(data);
    payloadRoleDetails = extractMissionRoleDetails(data);
  } catch {
    members = null;
  }
  if (state.sessionId !== targetSessionId || loadToken !== sessionSwitchToken) return false;
  if (!members) {
    if (wasReady) return false;
    state.sessionMembers = [];
    state.sessionMembersReady = false;
    state.sessionMembersSessionId = null;
    state.sessionMembersLoadFailed = true;
    renderSessionMeta();
    return false;
  }
  state.sessionMembers = members;
  state.sessionMembersReady = true;
  state.sessionMembersSessionId = targetSessionId;
  state.sessionMembersLoadFailed = false;
  if (Array.isArray(payloadScope)) state.missionRoleIds = payloadScope;
  if (Array.isArray(payloadRoleDetails)) state.missionRoleDetails = payloadRoleDetails;
  renderSessionMeta();
  return true;
}

let runtimeRefreshTimer = null;
let runtimeRefreshInFlight = false;

async function refreshSessionRoleCards(sessionId = state.sessionId) {
  if (!sessionId) return;
  try {
    await fetch(`/api/sessions/${sessionId}/runtime-metrics/refresh`, { method: "POST" });
    if (state.sessionId !== sessionId) return;
    await loadSessionMembers();
    renderCharStatuses();
  } catch {
    // ignore refresh errors and keep last known metrics
  }
}

function scheduleSessionRoleCardRefresh(delay = 120) {
  if (!state.sessionId) return;
  if (runtimeRefreshTimer) clearTimeout(runtimeRefreshTimer);
  const targetSessionId = state.sessionId;
  runtimeRefreshTimer = setTimeout(async () => {
    runtimeRefreshTimer = null;
    if (runtimeRefreshInFlight) return;
    runtimeRefreshInFlight = true;
    try {
      if (state.sessionId !== targetSessionId) return;
      await refreshSessionRoleCards(targetSessionId);
    } finally {
      runtimeRefreshInFlight = false;
    }
  }, delay);
}

function isSessionMetaReady(sessionId = state.sessionId) {
  return Boolean(sessionId) && state.sessionMetaReady && state.sessionMetaSessionId === sessionId;
}

function isSessionMembersReady(sessionId = state.sessionId) {
  return Boolean(sessionId) && state.sessionMembersReady && state.sessionMembersSessionId === sessionId;
}

function isSessionReady(sessionId = state.sessionId) {
  return isSessionMetaReady(sessionId) && isSessionMembersReady(sessionId);
}

function isSessionLoadFailed(sessionId = state.sessionId) {
  if (!sessionId || state.sessionId !== sessionId || isSessionReady(sessionId)) return false;
  return (state.sessionMetaLoadFailed && !isSessionMetaReady(sessionId))
    || (state.sessionMembersLoadFailed && !isSessionMembersReady(sessionId));
}

async function loadSessionMeta() {
  const targetSessionId = state.sessionId;
  const loadToken = sessionSwitchToken;
  const wasReady = isSessionMetaReady(targetSessionId);
  let session = null;
  let payload = null;
  try {
    const res = await fetch(`/api/sessions/${targetSessionId}`);
    if (res && res.ok === false) throw new Error("加载会话元数据失败");
    const data = await res.json();
    if (!data || !data.session || typeof data.session !== "object") throw new Error("会话元数据无效");
    session = data.session;
    payload = data;
  } catch {
    session = null;
    payload = null;
  }
  // 异步响应可能晚于会话切换：只更新发起请求时对应的会话及切换代次，避免旧会话元数据覆盖当前会话。
  if (state.sessionId !== targetSessionId || loadToken !== sessionSwitchToken) return false;
  if (!session) {
    if (wasReady) return false;
    state.sessionMetaReady = false;
    state.sessionMetaSessionId = null;
    state.sessionMetaLoadFailed = true;
    renderSessionMeta();
    return false;
  }
  state.sessionMeta = session;
  state.sessionMetaSessionId = targetSessionId;
  state.sessionMetaReady = true;
  state.sessionMetaLoadFailed = false;
  state.sessionMetaCache[targetSessionId] = session;
  state.missionRoleIds = extractMissionRoleScope(session) || extractMissionRoleScope(payload) || null;
  state.missionRoleDetails = extractMissionRoleDetails(session) || extractMissionRoleDetails(payload) || null;
  renderSessionMeta();
  return true;
}

function isMissionSession() {
  return isSessionReady() && Boolean(state.sessionMeta?.missionManaged);
}

function renderSessionMeta() {
  if ($chatTitleText) {
    const displayTitle = state.sessionMeta?.displayTitle || state.sessionMeta?.title || "新对话";
    $chatTitleText.textContent = displayTitle;
    $chatTitleText.title = displayTitle;
  }
  if ($chatSubtitle) {
    $chatSubtitle.textContent = state.sessionMeta?.workingDirectory || "未设置";
    $chatSubtitle.title = state.sessionMeta?.workingDirectory || "";
  }
  if ($input && $sendBtn) {
    const ready = isSessionReady();
    const loadFailed = !ready && isSessionLoadFailed();
    const mission = ready && Boolean(state.sessionMeta?.missionManaged);
    $input.disabled = !ready && !loadFailed;
    $sendBtn.disabled = !ready && !loadFailed;
    $input.placeholder = ready
      ? mission
        ? "输入消息与 Mission 角色讨论"
        : "输入消息... (@ 召唤角色)"
      : loadFailed
        ? "会话加载失败，发送将重试加载"
        : "正在切换会话...";
  }
}

function setupSessionMetaEditor() {
  $editSessionMetaBtn?.addEventListener("click", () => showSessionMetaModal());
}

async function loadSkillsOverview() {
  try {
    const res = await fetch("/api/skills");
    const data = await res.json();
    state.skills = data.skills || [];
    state.skillConfig = data.config || null;
  } catch {
    state.skills = [];
    state.skillConfig = null;
  }
  renderSkillList();
}

async function loadSkillTraces() {
  if (!state.sessionId) return;
  try {
    const res = await fetch(`/api/sessions/${state.sessionId}/skill-traces?limit=6`);
    const data = await res.json();
    state.skillTraces = data.traces || [];
  } catch {
    state.skillTraces = [];
  }
  renderSkillTraces();
}

function renderSkillTraces() {
  if (!$skillTraceList) return;
  if (!state.skillTraces.length) {
    $skillTraceList.innerHTML = '<div class="empty-panel">暂无命中记录</div>';
    return;
  }

  $skillTraceList.innerHTML = state.skillTraces.map((trace) => {
    const scenes = trace.matchedScenes?.length ? trace.matchedScenes.join(", ") : "(none)";
    const hits = trace.hitSkills?.length ? trace.hitSkills.join(", ") : "(none)";
    const skipped = trace.skipped?.length
      ? trace.skipped.map((item) => `${item.id}:${item.reason}`).join(", ")
      : "-";
    return `
      <div class="skill-trace-item">
        <div class="skill-trace-head">
          <span class="skill-trace-role">${escapeHtml(trace.character || "-")}</span>
          <span class="skill-trace-time">${formatTimeShort(trace.timestamp || Date.now())}</span>
        </div>
        <div class="skill-trace-line"><span>scenes</span><code>${escapeHtml(scenes)}</code></div>
        <div class="skill-trace-line"><span>hits</span><code>${escapeHtml(hits)}</code></div>
        <div class="skill-trace-line"><span>skipped</span><code>${escapeHtml(skipped)}</code></div>
      </div>
    `;
  }).join("");
}

function renderSkillList() {
  if (!$skillList) return;
  if (!state.skills.length) {
    $skillList.innerHTML = '<div class="empty-panel">暂无 Skill</div>';
    return;
  }

  $skillList.innerHTML = state.skills.map((skill) => {
    const bindings = [];
    if (skill.bindings?.global) bindings.push("global");
    if (skill.bindings?.scenes?.length) bindings.push(...skill.bindings.scenes.map((scene) => `scene:${scene}`));
    if (skill.bindings?.roles?.length) bindings.push(...skill.bindings.roles.map((role) => `role:${role}`));
    return `
      <div class="skill-list-item">
        <div class="skill-list-head">
          <span class="skill-id">${escapeHtml(skill.id)}</span>
          <span class="skill-type">${escapeHtml(skill.type)}</span>
        </div>
        <div class="skill-desc">${escapeHtml(skill.description || "")}</div>
        <div class="skill-bindings">${escapeHtml(bindings.join(" · ") || "unbound")}</div>
      </div>
    `;
  }).join("");
}

// ── 应用内「选择工作目录」面板 ─────────────────────────────
let activeWorkspacePickerClose = null;
const WORKSPACE_FOLDER_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 3h4.59l1.2 1.5h6.71c.41 0 .75.34.75.75v6.5c0 .41-.34.75-.75.75H1.75a.75.75 0 0 1-.75-.75v-8c0-.41.34-.75.75-.75z"/></svg>';

function workspacePathSeparator(p) {
  const value = String(p || "");
  return /^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\") ? "\\" : "/";
}

function buildWorkspaceBreadcrumbs(rootPath, currentPath) {
  if (!rootPath || !currentPath) return [];
  const sep = workspacePathSeparator(rootPath);
  const crumbs = [{ name: rootPath, path: rootPath, title: rootPath }];
  if (currentPath === rootPath) return crumbs;
  let rest = currentPath;
  if (currentPath.startsWith(rootPath)) rest = currentPath.slice(rootPath.length);
  const parts = rest.split(sep).filter(Boolean);
  let acc = rootPath.endsWith(sep) ? rootPath : rootPath + sep;
  for (const part of parts) {
    acc += part;
    crumbs.push({ name: part, path: acc, title: acc });
    acc += sep;
  }
  return crumbs;
}

/**
 * 打开应用内工作目录选择器。确认后只回填输入框，由外层「保存」或「创建」提交。
 * 输入的路径不可浏览或为空时从默认根开始，同时保留输入框原值。
 */
function openWorkspaceDirectoryPicker($input, $error, returnFocusEl = null) {
  if (activeWorkspacePickerClose) activeWorkspacePickerClose();
  const opener = returnFocusEl || document.activeElement;
  const picker = document.createElement("div");
  picker.className = "modal workspace-picker-modal";
  picker.id = "workspace-picker-modal";
  picker.innerHTML = `
    <div class="modal-backdrop" data-picker-close="1"></div>
    <div class="modal-panel workspace-picker-panel" role="dialog" aria-modal="true" aria-label="选择工作目录" tabindex="-1">
      <div class="workspace-picker-header">
        <h3>选择工作目录</h3>
        <button type="button" class="workspace-picker-close" data-picker-close="1" aria-label="关闭">&times;</button>
      </div>
      <div class="workspace-roots-row">
        <span class="workspace-section-label">可浏览根目录</span>
        <div id="workspace-roots" class="workspace-roots"></div>
      </div>
      <div class="workspace-nav-row">
        <button type="button" id="workspace-parent-btn" class="btn-secondary workspace-parent-btn" disabled>上一级</button>
        <nav id="workspace-breadcrumbs" class="workspace-breadcrumbs" aria-label="当前路径"></nav>
      </div>
      <div id="workspace-current-path" class="workspace-current-path"></div>
      <div id="workspace-dir-list" class="workspace-dir-list" role="group" aria-label="文件夹列表"></div>
      <div class="modal-actions">
        <button type="button" class="btn-secondary" id="workspace-cancel-btn">取消</button>
        <button type="button" class="btn-primary" id="workspace-select-btn" disabled>使用此文件夹</button>
      </div>
    </div>
  `;
  ($input?.closest("dialog[open]") || document.body).appendChild(picker);

  const $panel = picker.querySelector(".workspace-picker-panel");
  const $roots = picker.querySelector("#workspace-roots");
  const $parentBtn = picker.querySelector("#workspace-parent-btn");
  const $breadcrumbs = picker.querySelector("#workspace-breadcrumbs");
  const $currentPath = picker.querySelector("#workspace-current-path");
  const $list = picker.querySelector("#workspace-dir-list");
  const $selectBtn = picker.querySelector("#workspace-select-btn");

  let closed = false;
  let requestSeq = 0;
  let currentData = null;

  const onKeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = [...picker.querySelectorAll("button:not([disabled])")];
    if (focusables.length === 0) {
      e.preventDefault();
      $panel.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (active === $panel) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey) {
      if (active === first || !picker.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !picker.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  function close() {
    if (closed) return;
    closed = true;
    requestSeq += 1;
    document.removeEventListener("keydown", onKeydown, true);
    picker.remove();
    if (activeWorkspacePickerClose === close) activeWorkspacePickerClose = null;
    if (opener && typeof opener.focus === "function") {
      try { opener.focus(); } catch { /* 忽略已移除元素的聚焦失败 */ }
    }
  }
  activeWorkspacePickerClose = close;

  function keepFocusInPicker() {
    if (!picker.contains(document.activeElement)) {
      try { $panel.focus(); } catch { /* ignore */ }
    }
  }

  function renderRoots(data) {
    $roots.innerHTML = "";
    for (const root of data.roots || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "workspace-root-btn";
      btn.textContent = root.name || root.path;
      btn.title = root.path;
      if (root.path === data.root) btn.classList.add("active");
      btn.addEventListener("click", () => navigate(root.path));
      $roots.appendChild(btn);
    }
  }

  function renderBreadcrumbs(data) {
    const crumbs = Array.isArray(data.breadcrumbs)
      ? data.breadcrumbs
      : buildWorkspaceBreadcrumbs(data.root, data.current);
    const sep = workspacePathSeparator(data.root);
    $breadcrumbs.innerHTML = "";
    crumbs.forEach((crumb, index) => {
      if (index > 0) {
        const sepEl = document.createElement("span");
        sepEl.className = "workspace-crumb-sep";
        sepEl.textContent = sep;
        sepEl.setAttribute("aria-hidden", "true");
        $breadcrumbs.appendChild(sepEl);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "workspace-crumb";
      btn.textContent = crumb.name;
      btn.title = crumb.path || crumb.title || crumb.name;
      if (crumb.path === data.current) btn.classList.add("current");
      btn.addEventListener("click", () => {
        if (crumb.path === data.current) return;
        navigate(crumb.path);
      });
      $breadcrumbs.appendChild(btn);
    });
  }

  function renderDirectory(data) {
    currentData = data;
    $selectBtn.disabled = false;
    $parentBtn.disabled = !data.parent;
    $currentPath.textContent = `当前路径：${data.current}`;
    $currentPath.title = data.current;
    $list.setAttribute("aria-busy", "false");
    renderRoots(data);
    renderBreadcrumbs(data);
    $list.innerHTML = "";
    const dirs = data.directories || [];
    if (dirs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "workspace-state workspace-empty";
      empty.textContent = "当前目录为空，可直接选择此文件夹";
      $list.appendChild(empty);
      keepFocusInPicker();
      return;
    }
    for (const dir of dirs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "workspace-dir-item";
      btn.title = dir.path;
      btn.innerHTML = `<span class="workspace-folder-icon">${WORKSPACE_FOLDER_ICON}</span><span class="workspace-dir-name"></span>`;
      btn.querySelector(".workspace-dir-name").textContent = dir.name;
      btn.addEventListener("click", () => navigate(dir.path));
      $list.appendChild(btn);
    }
    keepFocusInPicker();
  }

  function renderError(message, attemptedPath) {
    $selectBtn.disabled = true;
    $parentBtn.disabled = !currentData?.parent;
    $list.setAttribute("aria-busy", "false");
    $list.innerHTML = "";
    const box = document.createElement("div");
    box.className = "workspace-state workspace-error";
    const text = document.createElement("div");
    text.className = "workspace-error-text";
    text.textContent = message || "读取目录失败";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn-secondary workspace-retry-btn";
    retry.textContent = "重试";
    retry.addEventListener("click", () => navigate(attemptedPath));
    box.append(text, retry);
    $list.appendChild(box);
    keepFocusInPicker();
  }

  async function fetchDirectory(pathValue) {
    const seq = ++requestSeq;
    $selectBtn.disabled = true;
    $parentBtn.disabled = true;
    $list.setAttribute("aria-busy", "true");
    $list.innerHTML = '<div class="workspace-state workspace-loading">正在加载目录…</div>';
    const url = pathValue
      ? `/api/workspace/directories?path=${encodeURIComponent(pathValue)}`
      : "/api/workspace/directories";
    try {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (closed || seq !== requestSeq) return { stale: true };
      if (!res.ok) return { ok: false, error: data.error || "读取目录失败" };
      return { ok: true, data };
    } catch {
      if (closed || seq !== requestSeq) return { stale: true };
      return { ok: false, error: "网络错误，读取目录失败" };
    }
  }

  async function navigate(pathValue) {
    const attempted = pathValue || "";
    const result = await fetchDirectory(attempted);
    if (result.stale) return;
    if (result.ok) renderDirectory(result.data);
    else renderError(result.error, attempted);
  }

  async function init() {
    const initialValue = $input?.value || "";
    const candidates = [];
    if (initialValue) candidates.push(initialValue);
    const trimmedValue = initialValue.trim();
    if (trimmedValue && trimmedValue !== initialValue) candidates.push(trimmedValue);
    for (const candidate of candidates) {
      const first = await fetchDirectory(candidate);
      if (first.stale) return;
      if (first.ok) {
        renderDirectory(first.data);
        return;
      }
      // 输入框中的路径不可浏览：继续尝试去空白值或回落到默认根，输入框原值保持不变
    }
    const fallback = await fetchDirectory("");
    if (fallback.stale) return;
    if (fallback.ok) renderDirectory(fallback.data);
    else renderError(fallback.error, "");
  }

  picker.querySelectorAll("[data-picker-close]").forEach((el) => {
    el.addEventListener("click", close);
  });
  picker.querySelector("#workspace-cancel-btn").addEventListener("click", close);
  $parentBtn.addEventListener("click", () => {
    if (currentData?.parent) navigate(currentData.parent);
  });
  $selectBtn.addEventListener("click", () => {
    if (!currentData || $selectBtn.disabled) return;
    $input.value = currentData.current;
    $input.dispatchEvent(new Event("input", { bubbles: true }));
    if ($error) $error.textContent = "";
    close();
  });
  document.addEventListener("keydown", onKeydown, true);
  try { $panel.focus(); } catch { /* ignore */ }
  init();
}

function showSessionMetaModal() {
  const modal = document.createElement("div");
  modal.className = "modal";
  modal.id = "session-meta-modal";
  modal.innerHTML = `
    <div class="modal-backdrop" data-close="1"></div>
    <div class="modal-panel">
      <h3>对话设置</h3>
      <p class="modal-desc">设置当前对话的名称和工作目录。角色会优先在该目录内执行开发操作。</p>
      <div class="session-meta-fields">
        <label class="session-meta-label">对话名称</label>
        <input id="session-title-input" class="session-meta-input" value="${escapeAttribute(state.sessionMeta?.titleCustomized ? state.sessionMeta.title : "")}" placeholder="留空则显示第一条聊天记录">
        <label class="session-meta-label">工作目录</label>
        <div class="session-meta-row">
          <input id="session-workdir-input" class="session-meta-input" value="${escapeAttribute(state.sessionMeta?.workingDirectory || "")}" placeholder="/absolute/path">
          <button id="session-workdir-pick" class="btn-secondary" type="button">浏览</button>
        </div>
        <div id="session-meta-error" class="settings-error"></div>
      </div>
      <div class="modal-actions">
        <button class="btn-secondary" id="session-meta-cancel">取消</button>
        <button class="btn-primary" id="session-meta-save">保存</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  const $titleInput = modal.querySelector("#session-title-input");
  const $workdirInput = modal.querySelector("#session-workdir-input");
  const $error = modal.querySelector("#session-meta-error");

  modal.querySelector("[data-close]").addEventListener("click", close);
  modal.querySelector("#session-meta-cancel").addEventListener("click", close);
  const $workdirPick = modal.querySelector("#session-workdir-pick");
  $workdirPick.addEventListener("click", () => openWorkspaceDirectoryPicker($workdirInput, $error, $workdirPick));
  modal.querySelector("#session-meta-save").addEventListener("click", async () => {
    $error.textContent = "";
    try {
      const res = await fetch(`/api/sessions/${state.sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: ($titleInput.value || "").trim(),
          workingDirectory: $workdirInput.value || "",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "保存失败");
      state.sessionMeta = data.session;
      renderSessionMeta();
      loadSessionList();
      close();
    } catch (err) {
      $error.textContent = err.message;
    }
  });
}

/**
 * 获取当前会话的成员角色名列表
 */
function getSessionMemberNames() {
  return state.sessionMembers.map(m => m.name);
}

function extractMissionRoleScope(source) {
  if (!source || typeof source !== "object") return null;
  const candidates = [
    source.missionRoles,
    source.missionRoleIds,
    source.mission?.roles,
    source.mission?.roleIds,
    source.roles,
  ];
  for (const candidate of candidates) {
    let values = [];
    if (Array.isArray(candidate)) values = candidate;
    else if (candidate && typeof candidate === "object") values = Object.values(candidate);
    const normalized = values.map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object") return entry.id || entry.name || entry.roleId || "";
      return "";
    }).filter(Boolean);
    if (normalized.length) return [...new Set(normalized)];
  }
  return null;
}

function extractMissionRoleDetails(source) {
  if (!source || typeof source !== "object") return null;
  const candidates = [
    source.missionRoleMembers,
    source.missionMembers,
    source.mission?.roleMembers,
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate) || candidate.length === 0) continue;
    const details = candidate.map((entry) => {
      if (typeof entry === "string") return { id: entry, name: entry };
      return entry && typeof entry === "object" ? entry : null;
    }).filter((entry) => entry && (entry.id || entry.name));
    if (details.length) return details;
  }
  return null;
}

/**
 * 判断角色是否在当前会话成员中
 */
function isMemberInSession(characterName) {
  return state.sessionMembers.some(m => m.name === characterName);
}

// ── SSE ───────────────────────────────────────────────────
function closeEventSource() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

// 正在执行 resync 的连接集合：防重绑定到具体 EventSource/会话，
// 避免 A 会话的 resync 把 B 会话自己的 resync 吞掉（服务端只发一次）
const resyncingSources = new Set();

async function handleSSEResync(es) {
  if (resyncingSources.has(es)) return;
  if (state.eventSource !== es) return;
  const targetSession = state.sessionId;
  const resyncToken = sessionSwitchToken;
  resyncingSources.add(es);
  try {
    closeEventSource();
    await loadHistory(targetSession);
    // 重载期间若已切换会话、切换代次变化或另有重连，不再重复建连
    if (state.sessionId === targetSession && resyncToken === sessionSwitchToken
        && state.eventSource === null) {
      connectSSE();
    }
  } finally {
    resyncingSources.delete(es);
  }
}

function connectSSE() {
  closeEventSource();

  const sseSessionId = state.sessionId;
  const es = new EventSource(`/api/events?sessionId=${state.sessionId}&afterSeq=${state.lastEventSeq}`);
  state.eventSource = es;

  // 建连/断线重连成功后，以服务端快照校准浮层（journal 补发之外的兜底）
  es.addEventListener("open", () => {
    syncFloatPermsFromServer();
  });

  // 缺失区间超出服务端 journal 容量时：关闭当前连接 → 加载一致快照 → 按新序号重连。
  // 重载窗口内的事件由服务端 journal 保留，重连后补发，不会丢。
  es.addEventListener("resync", () => {
    handleSSEResync(es);
  });

  es.addEventListener("mission-message", (e) => {
    if (state.sessionId !== sseSessionId) return;
    const message = JSON.parse(e.data);
    handleMissionMessage(message);
  });

  es.addEventListener("thinking", (e) => {
    const data = JSON.parse(e.data);
    setCharStatus(data.character, "thinking");
    showThinking(data.character, data.messageId, data.timestamp);
    loadSessionList();
  });

  es.addEventListener("thinking-content", (e) => {
    const data = JSON.parse(e.data);
    setCharStatus(data.character, "thinking");
    // reply/error 可能先于 CLI 最后一条过程 message 到达；优先复用已嵌入回复的归档容器，
    // 避免同一轮后续过程信息又创建一条独立“Thinking 过程”记录。
    const container = findThinkingElement(data.character, data.messageId)
      || showThinking(data.character, data.messageId, data.timestamp);
    if (container) appendThinkingContent(container, data);
  });

  es.addEventListener("reply", (e) => {
    const data = JSON.parse(e.data);
    finalizeThinking(data.character, data.messageId, "done");

    // SSE reply 事件字段：replyId=本条消息自身 id，messageId=父消息 id（即 replyTo）
    if (isThreadReply(data.threadId, data.replyId, data.messageId, data.depth)) {
      appendThreadReply(data);
      // 召唤链 thread 回复：执行记录嵌入回复内部（与历史渲染一致）
      attachThinkingToReply(data.character, data.messageId, state.messageElements[data.replyId]);
    } else {
      appendAssistantMessage(data.character, data.text, data.replyId, data.threadId, data.aiMentions, data.timestamp);
      // 执行期间可能有其他消息插入，把过程记录挪到该回复正上方
      attachThinkingToReply(data.character, data.messageId, state.messageElements[data.replyId]);
    }

    if (data.messageId) {
      state.replyByThinking[`${data.character}|${data.messageId}`] = data.replyId;
      renderFileDiffDirectory(data.character, data.messageId, state.messageElements[data.replyId]);
      clearDiffDirFallback(data.character, data.messageId, state.messageElements[data.replyId]);
    }

    if (data.source !== "mcp-tool") {
      setCharStatus(data.character, "online");
    }

    state.lastSpeaker = data.character;
    updateStats(data.character);
    loadSessionList();
    loadSkillTraces();
  });

  es.addEventListener("error", (e) => {
    if (e.data) {
      const data = JSON.parse(e.data);
      setCharStatus(data.character, "online");
      finalizeThinking(data.character, data.messageId, "error");
      const errorEl = appendErrorMessage(data.character, data.error);
      // 归档后的执行记录嵌入错误气泡内部，不再作为独立行残留
      if (data.messageId) attachThinkingToReply(data.character, data.messageId, errorEl);
      // 出错/被终止且没有回复的轮次：已记录的文件修改目录挂到错误气泡上；
      // 已有回复（reply → error 顺序）时目录仍由回复承载，不重复渲染
      if (data.messageId && !state.replyByThinking[`${data.character}|${data.messageId}`]) {
        renderFileDiffDirectory(data.character, data.messageId, errorEl);
        state.diffDirFallbackHost[`${data.character}|${data.messageId}`] = errorEl;
      }
      loadSessionList();
      loadSkillTraces();
    }
  });

  es.addEventListener("ai-mention", (e) => {
    const data = JSON.parse(e.data);
    appendAIMentionNotice(data.from, data.to, data.threadId);
  });

  es.addEventListener("system-notice", (e) => {
    const data = JSON.parse(e.data);
    appendSystemNotice(data.text);
  });

  es.addEventListener("abort", (e) => {
    const data = JSON.parse(e.data);
    setCharStatus(data.character, "online");
    if (data.messageId) {
      finalizeThinking(data.character, data.messageId, "error");
      renderFileDiffDirectoryIntoThinking(data.character, data.messageId);
    } else {
      // 找到所有该角色正在 thinking 的元素，标记为已终止
      const els = document.querySelectorAll(`[id^="thinking-${data.character}-"]`);
      for (const el of els) {
        if (el.dataset.archived) continue;
        const abortedMsgId = el.id.replace(`thinking-${data.character}-`, "");
        finalizeThinking(data.character, abortedMsgId, "error");
        // 被终止的轮次没有回复：已记录的文件修改目录挂到归档的过程记录上
        renderFileDiffDirectoryIntoThinking(data.character, abortedMsgId);
      }
    }
    appendSystemNotice(`${getDisplayName(data.character)} 的执行已被用户终止`);
    loadSessionList();
  });

  es.addEventListener("status", (e) => {
    const data = JSON.parse(e.data);
    setCharStatus(data.character, data.status);
    if (data.status === "online") {
      // 完成事件携带 messageId 时，按 character + messageId 精确清理 live thinking
      if (data.messageId) finalizeThinking(data.character, data.messageId, "done");
    }
    loadSessionList();
  });

  // ── 角色运行时指标事件 ──
  es.addEventListener("role-metrics", (e) => {
    const data = JSON.parse(e.data);
    const member = state.sessionMembers.find(m => m.id === data.roleId);
    if (!member) return;
    member.runtimeMetrics = data.metrics;
    renderCharStatuses();
  });

  // ── 权限请求事件 ──
  es.addEventListener("permission", (e) => {
    const data = JSON.parse(e.data);
    state.permRequestIndex[data.requestId] = data;
    showPermissionCard(data);
    addFloatPerm(data);
    loadSessionList();
  });

  es.addEventListener("permission-resolved", (e) => {
    const data = JSON.parse(e.data);
    const req = state.permRequestIndex[data.requestId];
    if (req && data.behavior === "allow") req.approved = true;
    resolvePermissionCard(data.requestId, data.behavior, data.message);
    loadSessionList();
  });

  es.addEventListener("permission-executed", (e) => {
    const data = JSON.parse(e.data);
    const req = state.permRequestIndex[data.requestId];
    if (!req) return;
    req.execution = data.execution;
    if (req.approved) {
      recordFileChange(req);
      // 回复可能先于执行结果渲染，支持补挂/刷新目录
      refreshFileDiffDirectory(req.character, req.messageId);
    }
    delete state.permRequestIndex[data.requestId];
  });
}

// ── 发送消息 ──────────────────────────────────────────────
function hasMention(text) {
  if (text.includes("@所有人")) return true;
  // 只检查当前会话成员
  const memberNames = getSessionMemberNames();
  for (const name of memberNames) {
    if (text.includes("@" + name)) return true;
  }
  return false;
}

function isCurrentUserMessageElement(element) {
  return Boolean(element && $messages && $messages.contains(element));
}

function findCurrentUserMessageElement(messageId) {
  if (!messageId) return null;
  const mapped = state.userMessageElements[messageId];
  if (isCurrentUserMessageElement(mapped)) return mapped;
  if (mapped) delete state.userMessageElements[messageId];
  if (!$messages) return null;
  for (const node of $messages.querySelectorAll(".message.user[data-msg-id]")) {
    if (node.dataset.msgId === messageId) {
      state.userMessageElements[messageId] = node;
      return node;
    }
  }
  return null;
}

function findPendingHumanMessage(requestId) {
  if (!requestId) return null;
  return state.pendingHumanMessages.find((entry) =>
    entry.sessionId === state.sessionId && !entry.messageId && entry.requestId === requestId) || null;
}

function applyUserMessageMeta(element, { timestamp, messageId } = {}) {
  if (!isCurrentUserMessageElement(element)) return;
  if (messageId) {
    element.dataset.msgId = messageId;
    state.userMessageElements[messageId] = element;
  }
  if (timestamp != null) {
    element.dataset.timestamp = timestamp;
    const timeEl = element.querySelector(".msg-time");
    if (timeEl) timeEl.textContent = formatTimeShort(timestamp);
  }
}

function confirmHumanMessageNode(pending, { messageId, text, timestamp }) {
  let element = findCurrentUserMessageElement(messageId);
  if (!element && isCurrentUserMessageElement(pending?.element)) {
    element = pending.element;
  }
  if (!element) {
    const fallbackText = typeof text === "string" ? text : (pending?.text || "");
    element = appendUserMessage(fallbackText, timestamp, messageId || null);
  }
  if (pending) {
    if (pending.element && pending.element !== element && isCurrentUserMessageElement(pending.element)) {
      pending.element.remove();
    }
    pending.element = element;
    if (messageId) pending.messageId = messageId;
  }
  if (messageId) applyUserMessageMeta(element, { timestamp, messageId });
  else if (timestamp != null) applyUserMessageMeta(element, { timestamp });
  return element;
}

function handleMissionMessage(message) {
  if (!message || typeof message !== "object") return;
  const existing = findCurrentUserMessageElement(message.id);
  const pending = message.source === "human" ? findPendingHumanMessage(message.requestId) : null;
  if (existing) {
    if (pending) {
      confirmHumanMessageNode(pending, { messageId: message.id, text: message.text, timestamp: message.timestamp });
    } else {
      applyUserMessageMeta(existing, { timestamp: message.timestamp });
    }
    return;
  }
  if (pending) {
    confirmHumanMessageNode(pending, { messageId: message.id || null, text: message.text, timestamp: message.timestamp });
    return;
  }
  appendUserMessage(message.text, message.timestamp, message.id || null);
}

function retryHumanEntries(sessionId) {
  const existing = state.retryHumanMessages[sessionId];
  if (Array.isArray(existing)) return existing;
  if (existing && typeof existing === "object") {
    const list = [{ requestId: existing.requestId, text: existing.text }];
    state.retryHumanMessages[sessionId] = list;
    return list;
  }
  return null;
}

function takeRetryHumanMessage(sessionId, text) {
  const entries = retryHumanEntries(sessionId);
  if (!entries) return null;
  const index = entries.findIndex((entry) => entry.text === text);
  if (index < 0) return null;
  const [entry] = entries.splice(index, 1);
  if (!entries.length) delete state.retryHumanMessages[sessionId];
  return entry;
}

function rememberRetryHumanMessage(sessionId, requestId, text) {
  const entries = retryHumanEntries(sessionId) || [];
  if (!entries.some((entry) => entry.requestId === requestId)) entries.push({ requestId, text });
  state.retryHumanMessages[sessionId] = entries;
}

function clearRetryHumanMessage(sessionId, requestId) {
  const entries = retryHumanEntries(sessionId);
  if (!entries) return;
  const remaining = requestId ? entries.filter((entry) => entry.requestId !== requestId) : [];
  if (remaining.length) state.retryHumanMessages[sessionId] = remaining;
  else delete state.retryHumanMessages[sessionId];
}

function handleMissionSendSuccess(pending, data) {
  state.pendingHumanMessages = state.pendingHumanMessages.filter((entry) => entry !== pending);
  const current = state.sessionId === pending.sessionId;
  if (current) {
    const messageId = data?.messageId;
    if (messageId) {
      confirmHumanMessageNode(pending, { messageId, text: pending.text, timestamp: data.timestamp });
    } else if (isCurrentUserMessageElement(pending.element)) {
      applyUserMessageMeta(pending.element, { timestamp: data?.timestamp });
    } else {
      appendUserMessage(pending.text, data?.timestamp);
    }
  }
  clearRetryHumanMessage(pending.sessionId, pending.requestId);
  if (!current) return;
  Promise.all([loadSessionMeta(), loadSessionList()]).catch(() => {});
}

function handleMissionSendFailure(pending, errorMessage) {
  state.pendingHumanMessages = state.pendingHumanMessages.filter((entry) => entry !== pending);
  if (pending.messageId) return;
  rememberRetryHumanMessage(pending.sessionId, pending.requestId, pending.text);
  if (state.sessionId !== pending.sessionId) return;
  if (isCurrentUserMessageElement(pending.element)) pending.element.remove();
  if (!$input.value.trim()) {
    $input.value = pending.text;
    autoResize($input);
  }
  appendErrorMessage("系统", errorMessage);
}

async function sendMissionMessage(text) {
  const requestSessionId = state.sessionId;
  const retry = takeRetryHumanMessage(requestSessionId, text);
  const requestId = retry ? retry.requestId : generateId();

  $input.value = "";
  autoResize($input);
  $mentionHints.classList.add("hidden");

  const userMsgEl = appendUserMessage(text);
  const pending = { requestId, sessionId: requestSessionId, text, element: userMsgEl, messageId: null };
  state.pendingHumanMessages.push(pending);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, sessionId: requestSessionId, requestId }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      handleMissionSendFailure(pending, err.error || "发送失败");
      return;
    }
    const data = await res.json();
    handleMissionSendSuccess(pending, data);
    if (state.sessionId !== requestSessionId) loadSessionList();
  } catch {
    handleMissionSendFailure(pending, "网络错误，无法发送消息");
  }
}

function applyPendingNormalDraftCarry(sessionId) {
  const pending = state.pendingNormalDraftCarry;
  if (!pending || pending.sessionId !== sessionId || !isSessionMetaReady(sessionId)) return;
  if (!state.sessionMeta?.missionManaged && typeof $input?.value === "string" && $input.value === "") {
    $input.value = pending.sourceDraft;
    autoResize($input);
  }
  state.pendingNormalDraftCarry = null;
}

async function activateSessionView(sessionId, isCurrent) {
  if (!isCurrent()) return false;
  $messages.innerHTML = `<div id="system-notice" class="system-notice">${buildSystemNoticeHtml()}</div>`;
  renderStats();
  renderCharStatuses();
  scheduleSessionRoleCardRefresh();
  setupMentionHints();
  renderStaticCharacterTexts();
  await loadHistory(sessionId);
  if (!isCurrent()) return false;
  await loadSessionList();
  if (!isCurrent()) return false;
  await loadSkillTraces();
  if (!isCurrent()) return false;
  connectSSE();
  return true;
}

async function retrySessionContext(sessionId) {
  const activationToken = sessionSwitchToken;
  const isCurrent = () => state.sessionId === sessionId && sessionSwitchToken === activationToken;
  const metaOk = isSessionMetaReady(sessionId) ? true : await loadSessionMeta();
  if (!isCurrent()) return false;
  const membersOk = isSessionMembersReady(sessionId) ? true : await loadSessionMembers();
  if (!isCurrent()) return false;
  if (!metaOk || !membersOk) return false;
  renderSessionMeta();
  applyPendingNormalDraftCarry(sessionId);
  return activateSessionView(sessionId, isCurrent);
}

async function sendMessage() {
  if (!isSessionReady()) {
    if (!isSessionLoadFailed()) return;
    const sessionId = state.sessionId;
    const loaded = await retrySessionContext(sessionId);
    if (!loaded || state.sessionId !== sessionId || !isSessionReady(sessionId)) return;
  }
  let rawText = $input.value.trim();
  if (!rawText) return;

  if (isMissionSession()) {
    await sendMissionMessage(rawText);
    return;
  }

  // 没有 @mention 时自动 @上一个说话的对象
  if (!hasMention(rawText) && state.lastSpeaker) {
    rawText = "@" + state.lastSpeaker + " " + rawText;
  }

  // "@所有人" 展开为当前会话成员的 @mention
  if (rawText.includes("@所有人")) {
    const allMentions = getSessionMemberNames().map(name => "@" + name).join(" ");
    rawText = rawText.replace(/@所有人/g, allMentions);
  }

  const text = rawText;

  $input.value = "";
  autoResize($input);
  $mentionHints.classList.add("hidden");

  const userMsgEl = appendUserMessage(rawText);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
          text,
          sessionId: state.sessionId,
        }),
    });

    if (!res.ok) {
      const err = await res.json();
      appendErrorMessage("系统", err.error);
    } else {
      const data = await res.json();
      if (data.timestamp && userMsgEl) {
        const timeEl = userMsgEl.querySelector(".msg-time");
        if (timeEl) timeEl.textContent = formatTimeShort(data.timestamp);
        userMsgEl.dataset.timestamp = data.timestamp;
      }
      await Promise.all([loadSessionMeta(), loadSessionList()]);
    }
  } catch {
    appendErrorMessage("系统", "网络错误，无法发送消息");
  }
}

// ── 消息渲染 ──────────────────────────────────────────────
function appendUserMessage(text, timestamp, messageId = null) {
  if (messageId && state.userMessageElements[messageId]) {
    return state.userMessageElements[messageId];
  }
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const time = formatTimeShort(timestamp || Date.now());
  const div = document.createElement("div");
  div.className = "message user";
  // 确认前只用浏览器时间显示时刻，排序等服务端时间。
  if (timestamp != null) div.dataset.timestamp = timestamp;
  if (messageId) div.dataset.msgId = messageId;
  div.innerHTML = `
    <div class="avatar user-avatar">铲</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name user-name">铲屎官</span>
          <span class="msg-time">${time}</span>
      </div>
      <div class="bubble">${escapeHtml(text)}</div>
    </div>
  `;
  $messages.appendChild(div);
  if (messageId) state.userMessageElements[messageId] = div;
  handlePostAppend({ shouldAutoScroll, force: true });
  state.stats.total++;
  renderStats();
  return div;
}

function appendAssistantMessage(character, text, replyId, threadId, aiMentions, timestamp) {
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);
  const time = formatTimeShort(timestamp || Date.now());
  const cli = state.characters[character]?.cli || "";
  const model = state.characters[character]?.model;
  const modelLabel = model ? `${cli} · ${model}` : cli;
  const msgId = replyId || generateId();

  const div = document.createElement("div");
  div.className = `message assistant ${charClass}`;
  div.dataset.msgId = msgId;
  div.dataset.timestamp = timestamp ?? Date.now();
  div.innerHTML = `
    <div class="avatar ${charClass}">${avatar}</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
        <span class="msg-time">${time}</span>
      </div>
      <div class="bubble markdown-body">${renderMarkdown(text)}</div>
      <div class="msg-model">${modelLabel}</div>
    </div>
  `;
  $messages.appendChild(div);
  renderMermaidBlocks(div);

  // 追踪消息元素
  state.messageElements[msgId] = div;
  if (threadId) div.dataset.threadId = threadId;

  // 如果这条消息中有 AI @mention，初始化 thread 数据（避免覆盖 loadHistory 已建好的）
  if (aiMentions && aiMentions.length > 0) {
    const tid = threadId || msgId;
    if (!state.threads[tid]) {
      state.threads[tid] = {
        originId: msgId,
        originChar: character,
        originText: text,
        replies: [],
        rootConfirmed: tid === msgId,
      };
    }
  }

  handlePostAppend({ shouldAutoScroll });
}

// depth 表示角色调用栈层级；回到主线后 depth=0 的消息仍可属于原回复链。
// 用 replyTo 指向线程根或已收录回复来认定续聊，避免旧 threadId 串入另一条用户指令。
function isThreadReply(threadId, replyId, replyTo, depth) {
  if (!threadId) return false;
  const thread = state.threads[threadId];
  if (replyId === threadId || replyId === thread?.originId) return false;
  if (depth > 0) return true; // 兼容旧日志中缺少 replyTo 的深层回复
  if (!thread || !replyTo) return false;
  // replyTo 命中线程根（直接引用根的续聊）或链内已收录回复（回到主线后的续聊）
  return replyTo === thread.originId || thread.replies.some((reply) => reply.id === replyTo);
}

// ── Thread 回复渲染（主聊天流中，带引用条） ──────────────
function appendThreadReply(data) {
  const { character, text, replyId, threadId, depth, timestamp } = data;
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);
  const time = formatTimeShort(timestamp || Date.now());
  const cli = state.characters[character]?.cli || "";
  const model = state.characters[character]?.model;
  const modelLabel = model ? `${cli} · ${model}` : cli;
  const msgId = replyId || generateId();

  // 更新 thread 数据（避免 loadHistory 时重复 push）
  // 空文本记录不算有效回复，与历史重建保持同一口径
  if (threadId && state.threads[threadId] && String(text || "").trim()) {
    const existing = state.threads[threadId].replies.find(r => r.id === msgId);
    if (!existing) {
      state.threads[threadId].replies.push({
        id: msgId, character, text, depth,
      });
    }
    if (!state.isLoadingHistory) {
      updateThreadReplyBar(threadId);
      updateThreadPanelIfOpen(threadId);
    }
  }

  // 引用条：显示原始消息的第一行
  let quoteHtml = "";
  if (threadId && state.threads[threadId]) {
    const origin = state.threads[threadId];
    const firstLine = (origin.originText || "").split("\n")[0].slice(0, 60);
    const originDisplayName = getDisplayName(origin.originChar);
    quoteHtml = `
      <div class="thread-quote" data-thread-id="${threadId}" onclick="openThread('${threadId}')">
        <span class="quote-char">${escapeHtml(originDisplayName)}:</span>
        <span class="quote-text">${escapeHtml(firstLine)}</span>
      </div>
    `;
  }

  const div = document.createElement("div");
  div.className = `message assistant ${charClass}`;
  div.dataset.msgId = msgId;
  div.dataset.timestamp = timestamp ?? Date.now();
  div.dataset.threadId = threadId || "";
  div.innerHTML = `
    <div class="avatar ${charClass}">${avatar}</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
        <span class="msg-time">${time}</span>
      </div>
      <div class="bubble markdown-body">${quoteHtml}${renderMarkdown(text)}</div>
      <div class="msg-model">${modelLabel}</div>
    </div>
  `;
  $messages.appendChild(div);
  renderMermaidBlocks(div);
  state.messageElements[msgId] = div;

  handlePostAppend({ shouldAutoScroll });
}

// ── AI 互@ 系统提示 ──────────────────────────────────────
function appendAIMentionNotice(from, to, threadId) {
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const fromName = getDisplayName(from);
  const toName = getDisplayName(to);

  const div = document.createElement("div");
  div.className = "ai-mention-notice";
  div.innerHTML = `<span class="mention-icon">🔗</span> ${escapeHtml(fromName)} 召唤了 ${escapeHtml(toName)}`;
  if (threadId) div.dataset.threadId = threadId;
  $messages.appendChild(div);
  handlePostAppend({ shouldAutoScroll });
}

function appendSystemNotice(text) {
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const div = document.createElement("div");
  div.className = "system-notice";
  div.dataset.timestamp = Date.now();
  div.textContent = text;
  $messages.appendChild(div);
  handlePostAppend({ shouldAutoScroll });
}

// ── Thread 回复计数条 ────────────────────────────────────
function updateThreadReplyBar(threadId) {
  const thread = state.threads[threadId];
  if (!thread) return;

  const originEl = state.messageElements[thread.originId];
  if (!originEl) return;

  // 找到或创建回复计数条（放在 bubble-wrapper 内部底部）
  let bar = originEl.querySelector(".thread-reply-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "thread-reply-bar";
    bar.onclick = () => openThread(threadId);
    const wrapper = originEl.querySelector(".bubble-wrapper") || originEl;
    wrapper.appendChild(bar);
  }

  const replyCount = thread.replies.length;
  const participants = [...new Set(thread.replies.map(r => r.character))];
  const avatarsHtml = participants.slice(0, 3).map(c => {
    const charClass = getCharClass(c);
    const av = getAvatar(c);
    return `<span class="thread-mini-avatar" style="background:var(--${charClass}-accent)">${escapeHtml(av)}</span>`;
  }).join("");

  bar.innerHTML = `
    <span class="thread-avatars">${avatarsHtml}</span>
    <span>💬 ${replyCount} 条回复${participants.length > 0 ? "  " + participants.map(c => getDisplayName(c)).join("·") : ""}</span>
    <svg class="thread-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
  `;
}

// 同步侧边面板展开状态：窄屏下据此错开设置按钮与面板关闭按钮的点击区域
function syncSidePanelOpenState() {
  const anyOpen = Boolean(
    $threadPanel?.classList.contains("open") || $diffPanel?.classList.contains("open")
  );
  document.body.classList.toggle("side-panel-open", anyOpen);
}

// ── Thread 面板 ──────────────────────────────────────────
function setupThreadPanel() {
  $threadCloseBtn.addEventListener("click", closeThread);
}

let _closeThreadTimer = null;

function openThread(threadId) {
  const thread = state.threads[threadId];
  if (!thread) return;

  // 取消可能残留的关闭定时器，防止竞态
  if (_closeThreadTimer) {
    clearTimeout(_closeThreadTimer);
    _closeThreadTimer = null;
  }

  state.activeThreadId = threadId;
  renderThreadPanel(threadId);

  $threadPanel.classList.add("open");
  syncSidePanelOpenState();
  // 用 rAF 来触发 CSS transition
  requestAnimationFrame(() => {
    $threadPanel.classList.add("visible");
  });
}

function closeThread() {
  state.activeThreadId = null;
  $threadPanel.classList.remove("visible");
  // 等动画结束再隐藏
  _closeThreadTimer = setTimeout(() => {
    $threadPanel.classList.remove("open");
    syncSidePanelOpenState();
    _closeThreadTimer = null;
  }, 250);
}

function renderThreadPanel(threadId) {
  const thread = state.threads[threadId];
  if (!thread) return;

  $threadMessages.innerHTML = "";

  // 1. 原始消息
  const originEl = buildThreadMessage(thread.originChar, thread.originText);
  $threadMessages.appendChild(originEl);

  // 分隔线
  const divider = document.createElement("div");
  divider.className = "thread-origin-divider";
  divider.textContent = `${thread.replies.length} 条回复`;
  $threadMessages.appendChild(divider);

  // 2. 所有回复
  for (const reply of thread.replies) {
    const replyEl = buildThreadMessage(reply.character, reply.text);
    $threadMessages.appendChild(replyEl);
  }

  $threadMessages.scrollTop = $threadMessages.scrollHeight;
  renderMermaidBlocks($threadMessages);
}

function buildThreadMessage(character, text) {
  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);
  const cli = state.characters[character]?.cli || "";
  const model = state.characters[character]?.model;
  const modelLabel = model ? `${cli} · ${model}` : cli;

  const div = document.createElement("div");
  div.className = `message assistant ${charClass}`;
  div.innerHTML = `
    <div class="avatar ${charClass}">${avatar}</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
      </div>
      <div class="bubble markdown-body">${renderMarkdown(text)}</div>
      <div class="msg-model">${modelLabel}</div>
    </div>
  `;
  return div;
}

function updateThreadPanelIfOpen(threadId) {
  if (state.activeThreadId === threadId) {
    renderThreadPanel(threadId);
  }
}

function appendErrorMessage(character, error, timestamp) {
  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const charClass = getCharClass(character);
  const avatar = getAvatar(character, "!");
  const displayName = getDisplayName(character);

  const div = document.createElement("div");
  div.className = `message assistant error-msg ${charClass}`;
  div.dataset.timestamp = timestamp ?? Date.now();
  div.innerHTML = `
    <div class="avatar ${charClass}" style="background:var(--error-text)">${avatar}</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name">${escapeHtml(displayName)}</span>
        <span class="msg-time">${formatTimeShort(timestamp || Date.now())}</span>
      </div>
      <div class="bubble">${escapeHtml(error)}</div>
    </div>
  `;
  $messages.appendChild(div);
  handlePostAppend({ shouldAutoScroll });
  return div;
}

// 无绑定回复的过程记录按首条事件时间定位；迟到事件只更新原容器，不推到消息末尾。
function positionProcessRecord(container, timestamp) {
  if (!container || timestamp == null || !Number.isFinite(Number(timestamp))) return;
  const eventTime = Number(timestamp);
  const previousTime = container.dataset.timestamp;
  if (previousTime != null && eventTime >= Number(previousTime)) return;
  container.dataset.timestamp = eventTime;
  // 已嵌入回复的记录跟随回复，不能搬回聊天流。
  if (container.parentElement !== $messages) return;
  const next = [...$messages.children].find((el) => el !== container
    && el.dataset.timestamp != null && Number(el.dataset.timestamp) > eventTime);
  if (next) $messages.insertBefore(container, next);
}

// ── Thinking ──────────────────────────────────────────────
function showThinking(character, messageId, timestamp) {
  const existing = document.getElementById(`thinking-${character}-${messageId}`)
    || (messageId && $messages.querySelector(`[id^="thinking-archive-${character}-${messageId}-"]`));
  if (existing) {
    positionProcessRecord(existing, timestamp);
    return existing;
  }

  const shouldAutoScroll = shouldAutoScrollOnAppend();
  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);

  const div = document.createElement("div");
  div.className = `message assistant ${charClass}`;
  div.id = `thinking-${character}-${messageId}`;
  div.dataset.character = character;
  div.innerHTML = `
    <div class="avatar ${charClass}">${avatar}</div>
    <div class="bubble-wrapper">
        <div class="msg-header">
          <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
          <span class="msg-time thinking-status"><span class="thinking-spinner"></span>处理中...</span>
          <button class="abort-btn" title="终止执行" data-character="${escapeHtml(character)}">终止</button>
          <svg class="thinking-toggle-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none"><path d="M9 18l6-6-6-6"/></svg>
        </div>
          <div class="thinking-scroll-area">
            <div class="thinking-live-content">
              <div class="process-log"></div>
              <div class="perm-container"></div>
            </div>
            <details class="thinking-process" hidden open>
              <summary>Thinking 过程</summary>
              <div class="thinking-content"></div>
            </details>
          </div>
      </div>
  `;
  // 绑定终止按钮
  div.querySelector(".abort-btn").addEventListener("click", () => {
    abortInvoke(character, messageId);
  });
  bindThinkingHeader(div);
  $messages.appendChild(div);
  positionProcessRecord(div, timestamp ?? Date.now());
  handlePostAppend({ shouldAutoScroll });
  return div;
}

// 点击已完成的过程记录头部时折叠/展开（参考 clowder-ai 的折叠交互）
function bindThinkingHeader(div) {
  const header = div.querySelector(".msg-header") || div.querySelector(".thinking-embed-header");
  if (!header) return;
  header.addEventListener("click", () => {
    if (!div.classList.contains("thinking-finished")) return;
    div.dataset.userToggled = "true";
    div.classList.toggle("expanded");
  });
}

// 更新过程记录头部的摘要：一行标题 + 执行记录条数
function updateThinkingSummary(el, status = "done") {
  const count = Math.max(
    el.querySelectorAll(".perm-card").length,
    el.querySelectorAll(".process-step").length,
  );
  const base = status === "error" ? "执行中断" : "过程记录";
  const timeEl = el.querySelector(".msg-time");
  if (timeEl) timeEl.textContent = count > 0 ? `${base} · ${count} 条执行记录` : base;
  const arrow = el.querySelector(".thinking-toggle-arrow");
  if (arrow) arrow.style.display = "";
}

// 历史渲染专用：直接创建已完成、默认折叠的过程记录容器，
// 让散落的执行记录重新嵌入它内部，位于绑定回复的上方
function showArchivedThinking(character, messageId, timestamp) {
  const existing = document.getElementById(`thinking-${character}-${messageId}`)
    || (messageId && $messages.querySelector(`[id^="thinking-archive-${character}-${messageId}-"]`));
  if (existing) {
    positionProcessRecord(existing, timestamp);
    return existing;
  }

  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);

  const div = document.createElement("div");
  div.className = `message assistant thinking-finished ${charClass}`;
  // 直接用归档 id：嵌入回复后仍能按前缀被 findThinkingElement 找到，
  // 且不会和实时 thinking 的 id 冲突
  div.id = `thinking-archive-${character}-${messageId}-${Date.now()}`;
  div.dataset.character = character;
  div.dataset.archived = "true";
  div.innerHTML = `
    <div class="avatar ${charClass}">${avatar}</div>
    <div class="bubble-wrapper">
      <div class="msg-header">
        <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
        <span class="msg-time">过程记录</span>
        <svg class="thinking-toggle-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
      </div>
        <div class="thinking-scroll-area">
          <div class="thinking-live-content">
            <div class="process-log"></div>
            <div class="perm-container"></div>
          </div>
          <details class="thinking-process" hidden>
            <summary>Thinking 过程</summary>
            <div class="thinking-content"></div>
          </details>
        </div>
    </div>
  `;
  bindThinkingHeader(div);
  $messages.appendChild(div);
  positionProcessRecord(div, timestamp ?? Date.now());
  return div;
}

function finalizeThinking(character, messageId, status = "done") {
  const el = document.getElementById(`thinking-${character}-${messageId}`);
  if (!el) return;
  const hasPerm = !!el.querySelector(".perm-card");
  const hasStep = !!el.querySelector(".process-step");
  const hasThinking = !!el.querySelector(".thinking-content")?.textContent?.trim();
  if (!hasPerm && !hasStep && !hasThinking) {
    el.remove();
    return;
  }

  el.classList.add("thinking-finished");
  el.dataset.archived = "true";
  el.id = `thinking-archive-${character}-${messageId}-${Date.now()}`;

  // 默认折叠；执行过程中用户手动展开过则保留其状态
  if (el.dataset.userToggled !== "true") el.classList.remove("expanded");
  const thinkingProcess = el.querySelector(".thinking-process");
  if (thinkingProcess) thinkingProcess.open = false;
  updateThinkingSummary(el, status);

  const buttons = el.querySelectorAll(".perm-summary-actions .perm-btn");
  for (const btn of buttons) btn.disabled = true;
}

function appendThinkingContent(container, { text, delta = false, timestamp }) {
  if (!container || typeof text !== "string" || !text.trim()) return;
  positionProcessRecord(container, timestamp);
  const details = container.querySelector(".thinking-process");
  const content = details?.querySelector(".thinking-content");
  if (!details || !content) return;
  details.hidden = false;
  if (!container.classList.contains("thinking-finished")) details.open = true;
  const separator = content.textContent && !delta ? "\n\n" : "";
  content.appendChild(document.createTextNode(separator + text));
  content.scrollTop = content.scrollHeight;
}

// 把过程记录嵌入到绑定回复内部（回复内容上方），不再另起一行角色记录；
// 同时解决执行期间插入其他消息导致的分离问题
function attachThinkingToReply(character, messageId, replyEl) {
  if (!replyEl || !messageId) return;
  const container = document.querySelector(`[id^="thinking-archive-${character}-${messageId}-"]`)
    || document.getElementById(`thinking-${character}-${messageId}`);
  if (!container) return;
  // 同角色对同父消息产生多条回复时，记录留在先渲染的回复里，不再整块搬移
  if (container.classList.contains("thinking-embed")) return;

  const header = replyEl.querySelector(".bubble-wrapper .msg-header");
  const scrollArea = container.querySelector(".thinking-scroll-area");
  if (!header || !scrollArea) return;

  // 摘要条：箭头 + 标题（标题沿用 .msg-time，方便 updateThinkingSummary 刷新条数）
  const summaryText = container.querySelector(".msg-time")?.textContent || "过程记录";
  const embed = document.createElement("div");
  embed.className = "thinking-embed thinking-finished";
  if (container.id) embed.id = container.id;
  if (container.dataset.character) embed.dataset.character = container.dataset.character;
  if (container.dataset.archived) embed.dataset.archived = container.dataset.archived;
  embed.innerHTML = `
    <div class="thinking-embed-header">
      <svg class="thinking-toggle-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
      <span class="msg-time">${escapeHtml(summaryText)}</span>
    </div>
  `;
  embed.appendChild(scrollArea);
  bindThinkingHeader(embed);
  header.after(embed);
  container.remove();
}

// ── 用户主动终止 AI 执行 ─────────────────────────────────
async function abortInvoke(character, messageId = null) {
  try {
    const res = await fetch("/api/abort-invoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        browserSessionId: state.sessionId,
        character,
        ...(messageId ? { messageId } : {}),
      }),
    });
    const data = await res.json();
    if (!data.ok) console.warn("[abort]", data.error);
  } catch (err) {
    console.error("[abort] 请求失败:", err);
  }
}

// ── 权限审批卡片（紧凑模式） ────────────────────────────
function getPermBrief(toolName, input) {
  if (toolName === "Bash" && input?.command) return input.command;
  if (toolName === "Read" && input?.file_path) return input.file_path;
  if (toolName === "Edit" && input?.file_path) return input.file_path;
  if (toolName === "Write" && input?.file_path) return input.file_path;
  if (toolName === "Glob" && input?.pattern) return input.pattern;
  if (toolName === "Grep" && input?.pattern) return input.pattern;
  if (toolName === "WebSearch" && input?.query) return input.query;
  return JSON.stringify(input || {}).slice(0, 80);
}

function getPermIntent(toolName, input) {
  // 从 description 字段提取 AI 的意图说明
  if (input?.description) return input.description;
  // 生成默认意图描述
  if (toolName === "Bash") return "执行系统命令";
  if (toolName === "Read") return "读取文件内容";
  if (toolName === "Edit") return "修改文件内容";
  if (toolName === "Write") return "创建/覆盖文件";
  if (toolName === "Glob") return "搜索匹配文件";
  if (toolName === "Grep") return "在文件中搜索内容";
  if (toolName === "WebSearch") return "搜索网页";
  return "执行工具操作";
}

function buildPermDetail(toolName, input) {
  let detail = "";
  if (toolName === "Bash" && input?.command) {
    if (input.cwd) {
      detail = `<div class="perm-detail-label">目录</div><div class="perm-desc mono">${escapeHtml(input.cwd)}</div>`;
    }
    detail += `<div class="perm-detail-label">命令</div><pre class="perm-code">${escapeHtml(input.command)}</pre>`;
    if (input.description) {
      detail += `<div class="perm-detail-label">说明</div><div class="perm-desc">${escapeHtml(input.description)}</div>`;
    }
  } else if ((toolName === "Edit" || toolName === "Write") && input?.file_path) {
    detail = `<div class="perm-detail-label">文件</div><div class="perm-desc mono">${escapeHtml(input.file_path)}</div>`;
    if (input.old_string) {
      detail += `<div class="perm-detail-label">替换</div><pre class="perm-code">${escapeHtml(truncate(input.old_string, 200))} → ${escapeHtml(truncate(input.new_string || "", 200))}</pre>`;
    } else if (input.content) {
      detail += `<div class="perm-detail-label">内容预览</div><pre class="perm-code">${escapeHtml(truncate(input.content, 300))}</pre>`;
    }
  } else if (toolName === "Read" && input?.file_path) {
    detail = `<div class="perm-detail-label">文件</div><div class="perm-desc mono">${escapeHtml(input.file_path)}</div>`;
  } else {
    const inputStr = JSON.stringify(input, null, 2);
    detail = `<div class="perm-detail-label">参数</div><pre class="perm-code">${escapeHtml(truncate(inputStr, 400))}</pre>`;
  }
  return detail;
}

function buildPermCardHtml(requestId, toolName, input) {
  const brief = getPermBrief(toolName, input);
  const intent = getPermIntent(toolName, input);
  const detail = buildPermDetail(toolName, input);
  return `
    <div class="perm-card" id="perm-card-${requestId}" data-request-id="${requestId}">
      <div class="perm-summary" onclick="togglePermDetail('${requestId}')">
        <svg class="perm-summary-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v2m0 4h.01M5.07 19h13.86c1.14 0 1.83-1.23 1.23-2.2L13.23 4.6a1.39 1.39 0 0 0-2.46 0L3.84 16.8c-.6.97.09 2.2 1.23 2.2z"/></svg>
        <span class="perm-summary-tool">${escapeHtml(toolName)}</span>
        <span class="perm-summary-brief">${escapeHtml(truncate(brief, 60))}</span>
        <svg class="perm-expand-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
        <div class="perm-summary-actions" id="perm-actions-${requestId}">
          <button class="perm-btn perm-deny" onclick="event.stopPropagation(); respondPermission('${requestId}', 'deny')">拒绝</button>
          <button class="perm-btn perm-allow" onclick="event.stopPropagation(); respondPermission('${requestId}', 'allow')">允许</button>
        </div>
      </div>
      <div class="perm-detail">
        <div class="perm-intent">${escapeHtml(intent)}</div>
        ${detail}
      </div>
    </div>
  `;
}

// 把一条执行记录嵌入指定的过程记录容器（调用方负责定位容器）
function appendPermRecord(container, { requestId, toolName, input, status = "pending", resolutionMessage, timestamp }) {
  positionProcessRecord(container, timestamp);
  const brief = getPermBrief(toolName, input);
  const processLog = container.querySelector(".process-log");
  if (processLog) {
    const step = document.createElement("div");
    step.className = "process-step";
    step.textContent = input?.description || `准备调用 ${toolName}：${truncate(brief, 80)}`;
    processLog.appendChild(step);
  }

  const permContainer = container.querySelector(".perm-container");
  if (permContainer) {
    permContainer.insertAdjacentHTML("beforeend", buildPermCardHtml(requestId, toolName, input));
    // 上方实时过程是独立滚动窗口；新步骤到达时只跟随该窗口到底部
    const liveContent = container.querySelector(".thinking-live-content");
    if (liveContent) liveContent.scrollTop = liveContent.scrollHeight;
  }

  if (status && status !== "pending") {
    markPermResolved(requestId, status, resolutionMessage);
  }
}

function showPermissionCard({ requestId, character, toolName, input, timestamp, messageId, status = "pending", resolutionMessage }) {
  const shouldAutoScroll = shouldAutoScrollOnAppend();

  // 用 character + messageId 精确定位 thinking 容器
  const thinkingEl = findThinkingElement(character, messageId);
  if (thinkingEl && thinkingEl.querySelector(".perm-container")) {
    appendPermRecord(thinkingEl, { requestId, toolName, input, status, resolutionMessage, timestamp });
  } else {
    // 降级：如果找不到 thinking 元素（极端边界情况），独立显示
    const cardHtml = buildPermCardHtml(requestId, toolName, input);
    const charClass = getCharClass(character);
    const avatar = getAvatar(character);
    const displayName = getDisplayName(character);
    const time = formatTimeShort(timestamp || Date.now());
    const div = document.createElement("div");
    div.className = `message assistant ${charClass}`;
    div.id = `perm-fallback-${requestId}`;
    div.innerHTML = `
      <div class="avatar ${charClass}">${avatar}</div>
      <div class="bubble-wrapper">
        <div class="msg-header">
          <span class="character-name ${charClass}">${escapeHtml(displayName)}</span>
          <span class="msg-time">${time}</span>
          <span class="perm-badge">需要权限</span>
        </div>
        ${cardHtml}
      </div>
    `;
    $messages.appendChild(div);
    positionProcessRecord(div, timestamp ?? Date.now());

    if (status && status !== "pending") {
      markPermResolved(requestId, status, resolutionMessage);
    }
  }

  handlePostAppend({ shouldAutoScroll });
}

// 找到指定角色当前正在显示的 thinking 元素
function findThinkingElement(character, messageId) {
  // 优先按精确 id 定位
  if (messageId) {
    const exact = document.getElementById(`thinking-${character}-${messageId}`);
    if (exact) return exact;
    // 已嵌入回复内部的过程记录（invoke 尚未结束、仍有权限请求到达）
    const embed = $messages.querySelector(`[id^="thinking-archive-${character}-${messageId}-"]`);
    if (embed) return embed;
    return null; // 已知调用 ID 时不能借用同角色的另一轮记录
  }
  // 降级：未提供调用 ID 时按角色取最新一个
  const candidates = $messages.querySelectorAll(`[id^="thinking-${character}-"]`);
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function togglePermDetail(requestId) {
  const card = document.getElementById(`perm-card-${requestId}`);
  if (card) card.classList.toggle("expanded");
}

async function respondPermission(requestId, behavior) {
  // 双入口共享同一 requestId：提交期间两处按钮同时禁用
  const actionsEls = [`perm-actions-${requestId}`, `perm-float-actions-${requestId}`]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  floatPermState.submitting.add(requestId);
  for (const el of actionsEls) {
    for (const btn of el.querySelectorAll(".perm-btn")) btn.disabled = true;
    el.querySelector(".perm-send-fail")?.remove();
  }

  let res = null;
  try {
    res = await fetch("/api/permission-response", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, behavior }),
    });
  } catch {
    res = null;
  }

  if (res?.ok) {
    floatPermState.submitting.delete(requestId);
    markPermResolved(requestId, behavior);
    return;
  }

  if (res?.status === 404) {
    // 另一入口/其他设备已处理或请求已失效：以服务端结果收敛，不作为可重试的待审批
    const data = await res.json().catch(() => null);
    floatPermState.submitting.delete(requestId);
    if (data?.resolved) {
      markPermResolved(requestId, data.resolved.behavior, data.resolved.message);
    } else {
      markPermResolved(requestId, "expired", "请求已失效");
      syncFloatPermsFromServer();
    }
    return;
  }

  // 网络失败：恢复按钮可点并提示重试，卡片保持待审批状态不折叠
  floatPermState.submitting.delete(requestId);
  for (const el of actionsEls) {
    for (const btn of el.querySelectorAll(".perm-btn")) btn.disabled = false;
    el.insertAdjacentHTML("beforeend", '<span class="perm-send-fail" style="color:var(--error-text);font-size:11px;align-self:center">发送失败，请重试</span>');
  }
}

function resolvePermissionCard(requestId, behavior, message) {
  // 自动通过的权限可能 permission 和 permission-resolved 几乎同时到达
  // 卡片可能还没渲染完，延迟一帧重试
  if (!document.getElementById(`perm-card-${requestId}`)) {
    requestAnimationFrame(() => markPermResolved(requestId, behavior, message));
  } else {
    markPermResolved(requestId, behavior, message);
  }
}

function getToolRecordsDetails(container) {
  const scrollArea = container.querySelector(".thinking-scroll-area");
  if (!scrollArea) return null;
  let details = scrollArea.querySelector(".tool-records");
  if (!details) {
    details = document.createElement("details");
    details.className = "tool-records";
    details.innerHTML = `
      <summary class="tool-records-summary"></summary>
      <div class="tool-records-content"></div>
    `;
    const liveContent = scrollArea.querySelector(".thinking-live-content");
    const permContainer = scrollArea.querySelector(".perm-container");
    if (liveContent) liveContent.after(details);
    else if (permContainer) permContainer.after(details);
    else scrollArea.appendChild(details);
  }
  return details;
}

// 已处理的工具卡片（所有 MCP 工具）移入二级折叠组（默认折叠，类似 Thinking 过程），并刷新条数
function foldResolvedPermCard(card) {
  const scrollArea = card.closest(".thinking-scroll-area");
  if (!scrollArea) return; // 降级独立卡片不折叠
  const details = getToolRecordsDetails(scrollArea.parentElement);
  if (!details) return;
  details.querySelector(".tool-records-content").appendChild(card);
  const count = details.querySelectorAll(".perm-card").length;
  details.querySelector(".tool-records-summary").textContent = `工具执行记录 · ${count} 条`;
}

function markPermResolved(requestId, behavior, message) {
  // 浮层只保留待审批项；执行记录保留"已允许/已拒绝"结果
  removeFloatPerm(requestId);
  const card = document.getElementById(`perm-card-${requestId}`);
  const actionsEl = document.getElementById(`perm-actions-${requestId}`);
  const isAuto = message && message.includes("默认授权");

  if (card) {
    card.classList.remove("expanded");
    card.classList.add("resolved");
    if (isAuto) card.classList.add("auto-resolved");
    // 处理完（允许/拒绝）即归入二级折叠；待审批的留在折叠外以便操作
    foldResolvedPermCard(card);
  }

  if (actionsEl) {
    const cls = behavior === "allow" ? "allowed" : behavior === "deny" ? "denied" : "expired";
    const label = behavior === "allow" ? "已允许" : behavior === "deny" ? "已拒绝" : "已处理";
    actionsEl.innerHTML = `<span class="perm-resolved-label ${cls}">${label}</span>`;
  }

  // 降级模式的独立卡片处理
  const fallbackEl = document.getElementById(`perm-fallback-${requestId}`);
  if (fallbackEl) {
    const badge = fallbackEl.querySelector(".perm-badge");
    if (badge) badge.remove();
    if (isAuto) {
      fallbackEl.classList.add("perm-auto-msg");
      const avatar = fallbackEl.querySelector(".avatar");
      if (avatar) avatar.style.display = "none";
      const header = fallbackEl.querySelector(".msg-header");
      if (header) header.style.display = "none";
    }
  }
}

// ── 审批浮层（输入框上方的第二审批入口，与执行记录卡片共享同一 requestId 状态）──
const FLOAT_PERM_MAX = 5;
const floatPermState = {
  items: new Map(),      // requestId -> 待审批数据（含 receivedAt 时钟值，用于快照合并守卫）
  elements: new Map(),   // requestId -> 浮层卡片元素（增量渲染，避免动画重放）
  submitting: new Set(), // 提交中的 requestId，两个入口的按钮同时禁用
  resolutions: new Map(),// requestId -> 已决时的时钟值（旧快照晚到不得放回已决项）
  clock: 0,              // 本地单调递增序号；Date.now() 同毫秒相等，不能作为事件顺序
  lastAppliedSyncSeq: 0, // 已应用的最新快照序号；更早发起的快照响应乱序晚到时丢弃
  pageOffset: 0,         // 0 = 最新一批；按 FLOAT_PERM_MAX 分批向较早翻页
};

function addFloatPerm(data) {
  // 只有手动待审批进浮层；自动通过/已决的记录仍只留在执行记录里
  if (!data?.requestId || (data.status && data.status !== "pending")) return;
  if (floatPermState.items.has(data.requestId)) return;
  floatPermState.items.set(data.requestId, { ...data, receivedAt: ++floatPermState.clock });
  renderFloatLayer();
}

function removeFloatPerm(requestId) {
  // 先记已决时钟再删卡片：即使项尚未进浮层，晚到的旧快照也不能把它放回来
  floatPermState.resolutions.set(requestId, ++floatPermState.clock);
  if (floatPermState.resolutions.size > 200) {
    floatPermState.resolutions.delete(floatPermState.resolutions.keys().next().value);
  }
  if (!floatPermState.items.has(requestId)) return;
  floatPermState.items.delete(requestId);
  floatPermState.submitting.delete(requestId);
  const el = floatPermState.elements.get(requestId);
  if (el) { el.remove(); floatPermState.elements.delete(requestId); }
  renderFloatLayer();
}

function clearFloatPerms() {
  floatPermState.items.clear();
  floatPermState.submitting.clear();
  floatPermState.pageOffset = 0;
  for (const el of floatPermState.elements.values()) el.remove();
  floatPermState.elements.clear();
  renderFloatLayer();
}

// 以服务端 pendingPermissions 快照为权威合并：移除已不存在的，补上遗漏的。
// syncSeq 是快照请求发起时的时钟值：之后收到的 SSE 新项不参与移除判定，
// 之后到达终态（removeFloatPerm 记录）的项不参与补入判定，避免旧快照回灌。
function syncFloatPerms(pendingList, syncSeq = ++floatPermState.clock) {
  // 并发快照乱序返回：已有更新的快照应用过时，更早发起的响应整体丢弃
  if (syncSeq < floatPermState.lastAppliedSyncSeq) return;
  floatPermState.lastAppliedSyncSeq = syncSeq;
  const server = new Map((pendingList || []).map((p) => [p.requestId, p]));
  for (const [id, item] of floatPermState.items) {
    if (!server.has(id) && (item.receivedAt || 0) < syncSeq) {
      floatPermState.items.delete(id);
      floatPermState.elements.get(id)?.remove();
      floatPermState.elements.delete(id);
    }
  }
  for (const [id, p] of server) {
    if (floatPermState.items.has(id)) continue;
    const resolvedSeq = floatPermState.resolutions.get(id);
    if (resolvedSeq !== undefined && resolvedSeq > syncSeq) continue;
    floatPermState.items.set(id, { ...p, receivedAt: ++floatPermState.clock });
  }
  renderFloatLayer();
}

async function syncFloatPermsFromServer() {
  const forSessionId = state.sessionId;
  if (!forSessionId) return;
  const syncSeq = ++floatPermState.clock;
  try {
    const res = await fetch(`/api/pending-permissions?sessionId=${encodeURIComponent(forSessionId)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (state.sessionId !== forSessionId) return;
    syncFloatPerms(data.pending, syncSeq);
  } catch {
    // 快照失败时保留现有浮层，等待 SSE 事件继续驱动
  }
}

function buildFloatPermCard(item) {
  const { requestId, character, toolName, input, timestamp } = item;
  const charClass = getCharClass(character);
  const avatar = getAvatar(character);
  const displayName = getDisplayName(character);
  const brief = getPermBrief(toolName, input);
  const intent = getPermIntent(toolName, input);
  const detail = buildPermDetail(toolName, input);
  const el = document.createElement("div");
  el.className = "perm-float-card";
  el.id = `perm-float-${requestId}`;
  el.dataset.requestId = requestId;
  el.innerHTML = `
    <div class="perm-float-main">
      <div class="perm-float-head" onclick="toggleFloatPermDetail('${requestId}')" title="展开详情">
        <span class="perm-float-avatar ${charClass}">${escapeHtml(avatar)}</span>
        <span class="perm-float-char">${escapeHtml(displayName)}</span>
        <span class="perm-summary-tool">${escapeHtml(toolName)}</span>
        <span class="perm-summary-brief">${escapeHtml(truncate(brief, 60))}</span>
        <span class="perm-float-wait" data-since="${timestamp || Date.now()}"></span>
        <svg class="perm-expand-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
      </div>
      <div class="perm-summary-actions perm-float-actions" id="perm-float-actions-${requestId}">
        <button class="perm-btn perm-deny" onclick="event.stopPropagation(); respondPermission('${requestId}', 'deny')">拒绝</button>
        <button class="perm-btn perm-allow" onclick="event.stopPropagation(); respondPermission('${requestId}', 'allow')">允许</button>
      </div>
    </div>
    <div class="perm-float-detail">
      <div class="perm-intent">${escapeHtml(intent)}</div>
      ${detail}
    </div>
  `;
  if (floatPermState.submitting.has(requestId)) {
    for (const btn of el.querySelectorAll(".perm-btn")) btn.disabled = true;
  }
  return el;
}

function toggleFloatPermDetail(requestId) {
  floatPermState.elements.get(requestId)?.classList.toggle("expanded");
}

function renderFloatLayer() {
  if (!$permFloatLayer) return;
  const items = [...floatPermState.items.values()].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const total = items.length;
  // 同屏最多 5 张：默认显示最新一批，溢出的按每批 5 张向较早翻页
  const maxPage = Math.max(0, Math.ceil(total / FLOAT_PERM_MAX) - 1);
  if (floatPermState.pageOffset > maxPage) floatPermState.pageOffset = maxPage;
  const pageOffset = floatPermState.pageOffset;
  const end = total - FLOAT_PERM_MAX * pageOffset;
  const start = Math.max(0, end - FLOAT_PERM_MAX);
  const visible = items.slice(start, end);
  const olderCount = start;
  const newerCount = total - end;

  $permFloatLayer.classList.toggle("hidden", total === 0);

  let chipRow = $permFloatLayer.querySelector(".perm-float-chips");
  if (olderCount > 0 || pageOffset > 0) {
    if (!chipRow) {
      chipRow = document.createElement("div");
      chipRow.className = "perm-float-chips";
      chipRow.innerHTML = `
        <button type="button" class="perm-float-overflow perm-float-older" hidden></button>
        <button type="button" class="perm-float-overflow perm-float-newer" hidden></button>
      `;
      chipRow.querySelector(".perm-float-older").addEventListener("click", () => {
        floatPermState.pageOffset += 1;
        renderFloatLayer();
      });
      chipRow.querySelector(".perm-float-newer").addEventListener("click", () => {
        floatPermState.pageOffset = 0;
        renderFloatLayer();
      });
      $permFloatLayer.prepend(chipRow);
    }
    const olderBtn = chipRow.querySelector(".perm-float-older");
    const newerBtn = chipRow.querySelector(".perm-float-newer");
    olderBtn.hidden = olderCount === 0;
    olderBtn.textContent = `另有 ${olderCount} 项待审批，点击查看较早`;
    newerBtn.hidden = pageOffset === 0;
    newerBtn.textContent = `返回最新 ${Math.min(FLOAT_PERM_MAX, total)} 项`;
  } else if (chipRow) {
    chipRow.remove();
  }

  const visibleIds = new Set(visible.map((i) => i.requestId));
  for (const [id, el] of floatPermState.elements) {
    if (!visibleIds.has(id)) { el.remove(); floatPermState.elements.delete(id); }
  }
  for (const item of visible) {
    let el = floatPermState.elements.get(item.requestId);
    if (!el) {
      el = buildFloatPermCard(item);
      floatPermState.elements.set(item.requestId, el);
    }
    // 按时间序 append：已存在的节点仅移动位置，不会重放入场动画
    $permFloatLayer.appendChild(el);
  }
  updateFloatWaitTimes();
}

function formatWaitDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}秒`;
  return `${Math.floor(s / 60)}分${String(s % 60).padStart(2, "0")}秒`;
}

function updateFloatWaitTimes() {
  if (!$permFloatLayer || floatPermState.items.size === 0) return;
  const now = Date.now();
  for (const el of $permFloatLayer.querySelectorAll(".perm-float-wait")) {
    const since = Number(el.dataset.since) || now;
    el.textContent = `等待 ${formatWaitDuration(now - since)}`;
  }
}

function setupPermFloatLayer() {
  if (!$permFloatLayer) return;
  const inputArea = document.getElementById("input-area");
  const place = () => {
    $permFloatLayer.style.bottom = `${inputArea.offsetHeight + 10}px`;
  };
  place();
  new ResizeObserver(place).observe(inputArea);
  setInterval(updateFloatWaitTimes, 1000);
}

// ── 文件修改 Diff（聚合编辑类工具的成功执行结果）────────────
const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);

function changeFilePath(rec) {
  return rec.execution?.filePath
    || (rec.toolName === "NotebookEdit" ? rec.input?.notebook_path : rec.input?.file_path)
    || null;
}

// 仅计入获批且执行成功的记录；before===after 的无变化操作不进入目录
function recordFileChange(rec) {
  if (!rec || !rec.character || !rec.messageId) return;
  if (!FILE_EDIT_TOOLS.has(rec.toolName)) return;
  const exec = rec.execution;
  if (!exec || exec.status !== "success") return;
  const filePath = changeFilePath(rec);
  if (!filePath) return;
  // 工具侧 hash 判定的无变化操作（含 oversized 大文件）不计入
  if (exec.changed === false) return;
  if (exec.diffAvailable && exec.before === exec.after) return;
  const key = `${rec.character}|${rec.messageId}`;
  if (!state.fileChanges[key]) state.fileChanges[key] = {};
  const files = state.fileChanges[key];
  if (!files[filePath]) files[filePath] = [];
  files[filePath].push({
    requestId: rec.requestId || rec.id,
    toolName: rec.toolName,
    input: rec.input,
    timestamp: rec.timestamp,
    execution: exec,
  });
  // 基线顺序（完成时间 → 回报序号）：真实先后由 orderFileChanges 按快照连续性重建，
  // 这里只保证实时（事件到达序）与历史（日志请求序）拿到同一份稳定输入
  files[filePath].sort((a, b) => (a.execution?.finishedAt ?? 0) - (b.execution?.finishedAt ?? 0)
    || (a.execution?.seq ?? 0) - (b.execution?.seq ?? 0));
}

// 行拆分：末尾换行不算独立行；空文件/缺失文件为零行
// eol: true=以换行结尾 / false=末尾无换行 / null=文件不存在
function splitDiffLines(text) {
  if (text == null) return { lines: [], eol: null };
  if (text === "") return { lines: [], eol: true };
  const eol = text.endsWith("\n");
  return { lines: (eol ? text.slice(0, -1) : text).split("\n"), eol };
}

const MAX_DIFF_MATRIX_CELLS = 10000000;
const MAX_DIFF_LINE_PAIRS = 10000 * 10000;
const MAX_SPARSE_MATCH_PAIRS = 250000;
const MAX_DENSE_DIFF_MS = 1000;

// 稀疏匹配用 Hunt–Szymanski 重建精确 LCS；常见的大文件编辑无需扫描整张矩阵。
function appendSparseDiff(a, aStart, aEnd, b, bStart, bEnd, lines) {
  const positions = new Map();
  for (let j = bStart; j < bEnd; j++) {
    if (!positions.has(b[j])) positions.set(b[j], []);
    positions.get(b[j]).push(j);
  }
  let pairCount = 0;
  for (let i = aStart; i < aEnd; i++) {
    pairCount += positions.get(a[i])?.length || 0;
    if (pairCount > MAX_SPARSE_MATCH_PAIRS) return false;
  }

  const tails = [];
  const nodes = [];
  for (let i = aStart; i < aEnd; i++) {
    const matches = positions.get(a[i]);
    if (!matches) continue;
    for (let k = matches.length - 1; k >= 0; k--) {
      const j = matches[k];
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (tails[middle] < j) low = middle + 1;
        else high = middle;
      }
      if (tails[low] === j) continue;
      const node = { oldIndex: i, newIndex: j, previous: low > 0 ? nodes[low - 1] : null };
      tails[low] = j;
      nodes[low] = node;
    }
  }

  const common = [];
  for (let node = nodes[nodes.length - 1]; node; node = node.previous) common.push(node);
  common.reverse();
  let oldIndex = aStart;
  let newIndex = bStart;
  for (const match of common) {
    while (oldIndex < match.oldIndex) lines.push({ type: "del", text: a[oldIndex++] });
    while (newIndex < match.newIndex) lines.push({ type: "add", text: b[newIndex++] });
    lines.push({ type: "ctx", text: a[oldIndex] });
    oldIndex++;
    newIndex++;
  }
  while (oldIndex < aEnd) lines.push({ type: "del", text: a[oldIndex++] });
  while (newIndex < bEnd) lines.push({ type: "add", text: b[newIndex++] });
  return true;
}

// 高重复内容用 Hirschberg 保留精确结果；超时则降级，避免阻塞页面。
const DIFF_TIME_LIMIT = Symbol("diff time limit");
function appendLinearSpaceDiff(a, aStart, aEnd, b, bStart, bEnd, lines, deadline) {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0) {
    for (let j = bStart; j < bEnd; j++) lines.push({ type: "add", text: b[j] });
    return;
  }
  if (m === 0) {
    for (let i = aStart; i < aEnd; i++) lines.push({ type: "del", text: a[i] });
    return;
  }
  if (n === 1) {
    let match = bStart;
    while (match < bEnd && a[aStart] !== b[match]) match++;
    if (match === bEnd) {
      lines.push({ type: "del", text: a[aStart] });
      for (let j = bStart; j < bEnd; j++) lines.push({ type: "add", text: b[j] });
    } else {
      for (let j = bStart; j < match; j++) lines.push({ type: "add", text: b[j] });
      lines.push({ type: "ctx", text: a[aStart] });
      for (let j = match + 1; j < bEnd; j++) lines.push({ type: "add", text: b[j] });
    }
    return;
  }

  const middle = aStart + Math.floor(n / 2);
  const lengths = (start, end, reverseA, reverseB) => {
    let previous = new Uint32Array(m + 1);
    let current = new Uint32Array(m + 1);
    for (let i = 0; i < end - start; i++) {
      if ((i & 63) === 0 && Date.now() > deadline) throw DIFF_TIME_LIMIT;
      const aLine = a[reverseA ? end - 1 - i : start + i];
      for (let j = 1; j <= m; j++) {
        const bLine = b[reverseB ? bEnd - j : bStart + j - 1];
        current[j] = aLine === bLine
          ? previous[j - 1] + 1
          : Math.max(previous[j], current[j - 1]);
      }
      [previous, current] = [current, previous];
    }
    return previous;
  };
  const left = lengths(aStart, middle, false, false);
  const right = lengths(middle, aEnd, true, true);
  let split = 0;
  let best = -1;
  for (let j = 0; j <= m; j++) {
    const score = left[j] + right[m - j];
    if (score > best) { best = score; split = j; }
  }
  appendLinearSpaceDiff(a, aStart, middle, b, bStart, bStart + split, lines, deadline);
  appendLinearSpaceDiff(a, middle, aEnd, b, bStart + split, bEnd, lines, deadline);
}

// 行级 diff：先剔除相同前后缀；变化区小则用矩阵，大则优先稀疏匹配并限时尝试线性内存 LCS。
// 变化区上限为 10000×10000 行对；末尾换行变化用 meta 行表示（不计入 +/-）。
function computeLineDiff(oldText, newText) {
  const a = splitDiffLines(oldText);
  const b = splitDiffLines(newText);
  const oldLines = a.lines;
  const newLines = b.lines;
  const n = oldLines.length;
  const m = newLines.length;
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix++;
  let oldEnd = n;
  let newEnd = m;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oldCount = oldEnd - prefix;
  const newCount = newEnd - prefix;
  if (oldCount * newCount > MAX_DIFF_LINE_PAIRS) {
    return { lines: null, degraded: true, reason: "size" };
  }

  const lines = [];
  for (let i = 0; i < prefix; i++) lines.push({ type: "ctx", text: oldLines[i] });
  if ((oldCount + 1) * (newCount + 1) > MAX_DIFF_MATRIX_CELLS) {
    if (!appendSparseDiff(oldLines, prefix, oldEnd, newLines, prefix, newEnd, lines)) {
      try {
        appendLinearSpaceDiff(oldLines, prefix, oldEnd, newLines, prefix, newEnd, lines, Date.now() + MAX_DENSE_DIFF_MS);
      } catch (error) {
        if (error === DIFF_TIME_LIMIT) return { lines: null, degraded: true, reason: "time" };
        throw error;
      }
    }
  } else {
    const dp = Array.from({ length: oldCount + 1 }, () => new Uint32Array(newCount + 1));
    for (let i = oldCount - 1; i >= 0; i--) {
      for (let j = newCount - 1; j >= 0; j--) {
        dp[i][j] = oldLines[prefix + i] === newLines[prefix + j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldCount && j < newCount) {
      if (oldLines[prefix + i] === newLines[prefix + j]) {
        lines.push({ type: "ctx", text: oldLines[prefix + i] }); i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push({ type: "del", text: oldLines[prefix + i] }); i++;
      } else {
        lines.push({ type: "add", text: newLines[prefix + j] }); j++;
      }
    }
    while (i < oldCount) { lines.push({ type: "del", text: oldLines[prefix + i] }); i++; }
    while (j < newCount) { lines.push({ type: "add", text: newLines[prefix + j] }); j++; }
  }
  for (let i = oldEnd; i < n; i++) lines.push({ type: "ctx", text: oldLines[i] });
  if (n > 0 && a.eol === false && b.eol !== false) {
    lines.push({ type: "meta", text: "\\ 修改前文件末尾无换行" });
  }
  if (m > 0 && b.eol === false && a.eol !== false) {
    lines.push({ type: "meta", text: "\\ 修改后文件末尾无换行" });
  }
  return { lines, degraded: false };
}

function diffStatLines(diff) {
  let added = 0;
  let removed = 0;
  for (const line of diff.lines || []) {
    if (line.type === "add") added++;
    else if (line.type === "del") removed++;
  }
  return { added, removed };
}

// 同文件修改顺序不能依赖 seq（那是"回报到达序"，并发工具的回报可能倒序）。
// 以快照连续性重建唯一链：每个 before/after 状态只出现一次时链可确定；
// 出现重复状态或成环则顺序不可判定，标为 orderUnknown —— 宁可不出净 Diff，也不给虚假合计。
function orderFileChanges(changes) {
  const cmpBaseline = (a, b) => {
    const ta = a.execution?.finishedAt ?? 0;
    const tb = b.execution?.finishedAt ?? 0;
    return ta - tb || (a.execution?.seq ?? 0) - (b.execution?.seq ?? 0);
  };
  const snapped = changes.filter((c) => c.execution?.diffAvailable);
  if (snapped.length <= 1) return { ordered: changes, orderUnknown: false };

  const byBefore = new Map();
  const byAfter = new Map();
  for (const c of snapped) {
    if (byBefore.has(c.execution.before) || byAfter.has(c.execution.after)) {
      return { ordered: changes, orderUnknown: true };
    }
    byBefore.set(c.execution.before, c);
    byAfter.set(c.execution.after, c);
  }

  const chains = [];
  const chained = new Set();
  for (const c of snapped) {
    if (byAfter.has(c.execution.before)) continue; // 有前驱，不是链首
    const chain = [];
    let cur = c;
    while (cur && !chained.has(cur)) {
      chain.push(cur);
      chained.add(cur);
      cur = byBefore.get(cur.execution.after);
    }
    chains.push(chain);
  }
  if (chained.size !== snapped.length) return { ordered: changes, orderUnknown: true }; // 成环

  // 链之间内容不连续（存在范围外修改），彼此先后只影响展示顺序，用完成时间做提示性排序
  chains.sort((x, y) => cmpBaseline(x[0], y[0]));
  const queue = chains.flat();
  const ordered = [];
  for (const c of [...changes].sort(cmpBaseline)) {
    ordered.push(c.execution?.diffAvailable ? queue.shift() : c);
  }
  return { ordered, orderUnknown: false };
}

// 逐对校验快照连续性（prev.after === next.before），不连续拆段；
// 无快照（oversized 等）的操作是断点，计入 uncovered
function buildFileDiffSegments(changes) {
  const segments = [];
  let current = null;
  let uncovered = 0;
  for (let idx = 0; idx < changes.length; idx++) {
    const exec = changes[idx].execution;
    if (!exec || !exec.diffAvailable) {
      uncovered++;
      if (current) { segments.push(current); current = null; }
      continue;
    }
    if (current && current.lastAfter === exec.before) {
      current.changes.push(idx);
      current.after = exec.after;
      current.lastAfter = exec.after;
    } else {
      if (current) segments.push(current);
      current = { before: exec.before, after: exec.after, lastAfter: exec.after, changes: [idx] };
    }
  }
  if (current) segments.push(current);
  return { segments, complete: segments.length === 1 && uncovered === 0, uncovered };
}

function summarizeFileChanges(changes) {
  const { ordered, orderUnknown } = orderFileChanges(changes);
  const uncoveredCount = ordered.filter((c) => !c.execution?.diffAvailable).length;
  if (orderUnknown) {
    return { orderUnknown, segments: [], complete: false, uncovered: uncoveredCount, added: 0, removed: 0, statsKnown: false, count: changes.length };
  }
  const { segments, complete, uncovered } = buildFileDiffSegments(ordered);
  let added = 0;
  let removed = 0;
  const segDiffs = segments.map((seg) => {
    const diff = computeLineDiff(seg.before, seg.after);
    if (!diff.degraded) {
      const s = diffStatLines(diff);
      added += s.added;
      removed += s.removed;
    }
    return { seg, diff };
  });
  const statsKnown = segDiffs.length > 0 && uncovered === 0 && segDiffs.every((s) => !s.diff.degraded);
  return { orderUnknown, segments: segDiffs, complete, uncovered, added, removed, statsKnown, count: changes.length };
}

function shortenFilePath(filePath) {
  const wd = state.sessionMeta?.workingDirectory;
  if (!wd) return filePath;
  const windowsPath = /^[a-z]:[\\/]|^\\\\/i.test(wd);
  const normalize = (value) => windowsPath ? value.replace(/\\/g, "/").toLowerCase() : value;
  const prefix = normalize(wd).replace(/\/+$/, "") + "/";
  if (normalize(filePath).startsWith(prefix)) return filePath.slice(prefix.length);
  return filePath;
}

// 目录渲染（幂等 upsert）：插入 bubble-wrapper 末尾（.msg-model 之后）
function renderFileDiffDirectory(character, messageId, replyEl) {
  if (!replyEl || !character || !messageId) return;
  const wrapper = replyEl.querySelector(".bubble-wrapper");
  if (!wrapper) return;
  wrapper.querySelector(".file-diff-dir")?.remove();
  const files = state.fileChanges[`${character}|${messageId}`];
  if (!files || Object.keys(files).length === 0) return;

  const dir = document.createElement("div");
  dir.className = "file-diff-dir";
  const title = document.createElement("div");
  title.className = "file-diff-dir-title";
  title.textContent = `已记录的文件修改 · ${Object.keys(files).length} 个`;
  dir.appendChild(title);

  const list = document.createElement("div");
  list.className = "file-diff-list";
  for (const filePath of Object.keys(files)) {
    const changes = files[filePath];
    const summary = summarizeFileChanges(changes);
    const item = document.createElement("button");
    item.type = "button";
    item.className = "file-diff-item";
    item.title = filePath;
    const statHtml = summary.orderUnknown
      ? `<span class="file-diff-unknown">顺序未知</span>`
      : summary.statsKnown
      ? `<span class="file-diff-add">+${summary.added}</span> <span class="file-diff-del">-${summary.removed}</span>`
      : `<span class="file-diff-unknown">增删未知</span>`;
    // 有无快照记录时，分段只是基线排序的推断（其位置不可证），不能当结论展示
    const segLabel = summary.uncovered === 0 && summary.segments.length > 1 ? " · 分段" : "";
    item.innerHTML = `
      <span class="file-diff-path">${escapeHtml(shortenFilePath(filePath))}</span>
      <span class="file-diff-stat">${statHtml}<span class="file-diff-times">${changes.length} 次${segLabel}</span></span>
    `;
    item.addEventListener("click", () => openDiffPanel(character, messageId, filePath));
    list.appendChild(item);
  }
  dir.appendChild(list);
  wrapper.appendChild(dir);
}

// 执行结果晚于回复到达时补挂/刷新目录；没有回复（被终止/出错）时落到过程记录容器
function refreshFileDiffDirectory(character, messageId) {
  if (!character || !messageId) return;
  const replyId = state.replyByThinking[`${character}|${messageId}`];
  if (replyId) {
    renderFileDiffDirectory(character, messageId, state.messageElements[replyId]);
    return;
  }
  renderFileDiffDirectoryIntoThinking(character, messageId);
}

// 被终止/出错等没有回复的轮次：目录改挂到过程记录容器（归档或进行中的 thinking）。
// 之后若回复仍到达，attachThinkingToReply 只搬走 scrollArea 并移除容器，
// 容器上的目录随之销毁，回复里的目录由 reply 流程重新渲染，不会重复。
function renderFileDiffDirectoryIntoThinking(character, messageId) {
  if (!character || !messageId) return;
  const fallbackKey = `${character}|${messageId}`;
  if (state.replyByThinking[fallbackKey]) return; // 有回复：由回复承载
  // 已挂过目录的错误气泡优先：历史里 permission 记录可能排在 error 消息之后，
  // 兜底仍落到同一气泡，位置与实时一致
  const recorded = state.diffDirFallbackHost[fallbackKey];
  if (recorded && recorded.isConnected) {
    renderFileDiffDirectory(character, messageId, recorded);
    return;
  }
  const container = document.querySelector(`[id^="thinking-archive-${character}-${messageId}-"]`)
    || document.getElementById(`thinking-${character}-${messageId}`);
  if (!container) return;
  // 已嵌入错误气泡的 embed 自身没有 .bubble-wrapper，归一化到宿主消息，
  // 否则 error 之后晚到的执行结果会被静默丢弃
  const host = container.classList.contains("thinking-embed") ? container.closest(".message") : container;
  if (!host) return;
  state.diffDirFallbackHost[fallbackKey] = host;
  renderFileDiffDirectory(character, messageId, host);
}

// 回复到达后目录由回复承载：清掉此前挂在过程记录/错误气泡上的兜底目录，避免重复
function clearDiffDirFallback(character, messageId, keepEl) {
  const key = `${character}|${messageId}`;
  const host = state.diffDirFallbackHost[key];
  if (host && host !== keepEl) host.querySelector(".file-diff-dir")?.remove();
  delete state.diffDirFallbackHost[key];
}

let $diffRail = null;
let _railResizeFrame = null;

function setupDiffPanel() {
  $diffCloseBtn.addEventListener("click", closeDiffPanel);
  $diffNavPrev.addEventListener("click", () => gotoDiffHunk((_diffNav?.index ?? 0) - 1));
  $diffNavNext.addEventListener("click", () => gotoDiffHunk((_diffNav?.index ?? 0) + 1));
  $diffRail = document.createElement("div");
  $diffRail.className = "diff-rail";
  $diffRail.hidden = true;
  $diffPanel.appendChild($diffRail);
  // 左缘拖动调宽：面板右缘贴着视口右边，宽度 = 视口宽 - 指针横坐标；
  // 宽度只写内联 style，CSS 的 max-width: 96vw 仍是上限
  let resizeDrag = null;
  $diffResizeHandle.addEventListener("mousedown", (e) => {
    resizeDrag = true;
    $diffResizeHandle.classList.add("active");
    document.body.style.userSelect = "none";
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!resizeDrag) return;
    const width = Math.max(DIFF_PANEL_MIN_WIDTH, Math.round(window.innerWidth - e.clientX));
    $diffPanel.style.width = `${width}px`;
  });
  window.addEventListener("mouseup", () => {
    if (!resizeDrag) return;
    resizeDrag = null;
    $diffResizeHandle.classList.remove("active");
    document.body.style.userSelect = "";
    // 宽度变化后长行换行改变、刻度比例失真，松手后按新布局重算一次（保留 scrollTop）
    if ($diffPanel.classList.contains("open")) rebuildDiffNav();
  });
  // resize 连续触发，刻度按布局比例定位必须重算；用 rAF 合并成一帧一次
  window.addEventListener("resize", () => {
    if (_railResizeFrame) return;
    _railResizeFrame = requestAnimationFrame(() => {
      _railResizeFrame = null;
      rebuildDiffNav();
    });
  });
}

let _closeDiffTimer = null;
// 打开面板的构建回调排队在 rAF 里，同一帧内连续打开/关闭必须只让最后一次生效
let _diffNavFrame = null;
let _diffOpenGen = 0;

// 单个 diff 块的渲染行数预算：LCS 单元格上限拦不住"窄而长"的内容
// （如 4 万个空行只产生 1×40001 矩阵），不限量会同步创建数万节点卡住面板
const MAX_DIFF_RENDER_LINES = 12000;
// 面板级总预算：单块上限拦不住"多段"场景（60 段 × 12000 行可达 72 万节点）
const MAX_PANEL_RENDER_LINES = 20000;

// 左缘拖动调宽的下限：再窄行号列 + 代码就没法看了
const DIFF_PANEL_MIN_WIDTH = 420;

function buildDiffCodeBlock(diff, budget) {
  const body = document.createElement("div");
  body.className = "diff-code";
  if (diff.degraded || !diff.lines) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = diff.reason === "time"
      ? "未计算行级 Diff（计算耗时过长）"
      : "未计算行级 Diff（内容过大）";
    body.appendChild(note);
    return body;
  }
  if (diff.lines.length === 0) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = "(无内容变化)";
    body.appendChild(note);
    return body;
  }
  const cap = budget ? Math.min(MAX_DIFF_RENDER_LINES, budget.left) : MAX_DIFF_RENDER_LINES;
  const shown = Math.max(0, Math.min(diff.lines.length, cap));
  for (let i = 0; i < shown; i++) {
    const line = diff.lines[i];
    const el = document.createElement("div");
    el.className = `diff-line ${line.type}`;
    if (line.type === "meta") {
      el.textContent = line.text;
    } else {
      const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      el.textContent = `${sign} ${line.text}`;
    }
    body.appendChild(el);
  }
  if (budget) budget.left -= shown;
  body.renderedLines = shown;
  // 预算耗尽的块只剩一行提示，给它撑最小高度会堆出大片空白滚动区
  if (shown > 0) body.classList.add("has-lines");
  if (diff.lines.length > shown) {
    // 单块上限与面板预算耗尽是两种不同原因，提示必须分开说
    const blockOnly = Math.min(diff.lines.length, MAX_DIFF_RENDER_LINES);
    const byPanel = budget && shown < blockOnly;
    body.truncatedBy = byPanel ? "panel" : "block";
    const note = document.createElement("div");
    note.className = "diff-note";
    if (byPanel) {
      note.textContent = shown === 0
        ? `未渲染该块（共 ${diff.lines.length} 行）：已达到面板渲染总行数上限 ${MAX_PANEL_RENDER_LINES}`
        : `仅渲染前 ${shown} 行（共 ${diff.lines.length} 行）：面板渲染总行数上限 ${MAX_PANEL_RENDER_LINES} 已用尽`;
    } else {
      note.textContent = `仅渲染前 ${shown} 行（共 ${diff.lines.length} 行）：单个 diff 块最多渲染 ${MAX_DIFF_RENDER_LINES} 行，其余未显示以避免界面卡顿`;
    }
    body.appendChild(note);
  }
  return body;
}

// 面板内容是唯一的纵向滚动轨道（代码块不再自己滚），目标行位置 = 代码块偏移 + 行内偏移
function centerDiffLine(container, target) {
  const code = target?.closest?.(".diff-code");
  if (!container || !target || !code) return null;
  const viewH = container.clientHeight || 0;
  if (viewH <= 0) return { code, target, top: null };
  const lineH = target.offsetHeight || 0;
  const top = (code.offsetTop || 0) + (target.offsetTop || 0);
  container.scrollTop = Math.max(0, top - Math.max(0, (viewH - lineH) / 2));
  return { code, target, top };
}

// 概览刻度轨：把每处修改按内容比例画在面板右侧（含当前视口位置），点击即跳转，
// 配「上一处 / i/N / 下一处」工具条。上千行上下文里只靠滚动条找不到下一处修改。
const MAX_RAIL_TICKS = 400;

function diffLineKind(line) {
  if (line.classList.contains("del")) return "del";
  if (line.classList.contains("add")) return "add";
  if (line.classList.contains("meta")) return "meta";
  return null;
}

// 连续的增/删/meta 行算一处修改；跨片段按面板顺序收集，所以跳转天然跨片段
function collectDiffHunks(container) {
  const hunks = [];
  for (const code of container.querySelectorAll(".diff-code.has-lines")) {
    let current = null;
    for (const line of code.querySelectorAll(".diff-line")) {
      const kind = diffLineKind(line);
      if (!kind) { current = null; continue; }
      if (current) { current.lines.push(line); current.last = line; continue; }
      current = { kind, code, first: line, last: line, lines: [line] };
      hunks.push(current);
    }
  }
  return hunks;
}

// 交替修改可能产生上千处，刻度节点必须有上界：超限时按顺序合并成等大的组
function groupHunksForRail(hunks, maxTicks = MAX_RAIL_TICKS) {
  if (hunks.length <= maxTicks) {
    return hunks.map((hunk, i) => ({ start: i, end: i, kind: hunk.kind }));
  }
  const per = Math.ceil(hunks.length / maxTicks);
  const groups = [];
  for (let start = 0; start < hunks.length; start += per) {
    const slice = hunks.slice(start, start + per);
    const kinds = new Set(slice.map((hunk) => hunk.kind));
    groups.push({ start, end: start + slice.length - 1, kind: kinds.size === 1 ? slice[0].kind : "mixed" });
  }
  return groups;
}

let _diffNav = null;

function clearDiffNav() {
  const nav = _diffNav;
  _diffNav = null;
  if (!nav) return;
  nav.container.removeEventListener("scroll", nav.onScroll);
  nav.toolbar.hidden = true;
  if (nav.active) for (const line of nav.active.lines) line.classList.remove("diff-current");
  nav.rail.innerHTML = "";
  nav.rail.hidden = true;
}

function setDiffNavIndex(index) {
  const nav = _diffNav;
  if (!nav) return null;
  const next = Math.max(0, Math.min(nav.hunks.length - 1, index));
  if (nav.active) for (const line of nav.active.lines) line.classList.remove("diff-current");
  nav.index = next;
  nav.active = nav.hunks[next];
  for (const line of nav.active.lines) line.classList.add("diff-current");
  nav.counter.textContent = `${next + 1}/${nav.hunks.length}`;
  nav.ticks.forEach((tick, i) => {
    const group = nav.groups[i];
    tick.classList.toggle("active", next >= group.start && next <= group.end);
  });
  return next;
}

function gotoDiffHunk(index) {
  const nav = _diffNav;
  if (!nav) return null;
  const next = Math.max(0, Math.min(nav.hunks.length - 1, index));
  centerDiffLine(nav.container, nav.hunks[next].first);
  return setDiffNavIndex(next);
}

// 滚动时同步当前处序号与视口指示器：以面板视口中线为准，取最后一个已越过中线的修改处
function syncDiffNavToScroll() {
  const nav = _diffNav;
  if (!nav) return;
  const { container, scale, viewport, tops } = nav;
  const scrollH = container.scrollHeight || 0;
  if (scrollH <= 0 || scale <= 0) return;
  viewport.style.top = `${container.scrollTop * scale}px`;
  viewport.style.height = `${Math.max(8, (container.clientHeight || 0) * scale)}px`;
  const middle = container.scrollTop + (container.clientHeight || 0) / 2;
  let index = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] > middle) break;
    index = i;
  }
  if (index !== nav.index) setDiffNavIndex(index);
}

function buildDiffNav(restoreScrollTop = null) {
  clearDiffNav();
  const container = $diffPanelContent;
  const rail = $diffRail;
  const hunks = collectDiffHunks(container);
  if (hunks.length === 0) { rail.hidden = true; $diffNav.hidden = true; return null; }
  // 上一处/下一处在面板标题行里（index.html），不占内容高度，度量前后都不影响偏移
  $diffNav.hidden = false;

  const scrollH = container.scrollHeight || 0;
  const viewH = container.clientHeight || 0;
  const scale = scrollH > 0 && viewH > 0 ? viewH / scrollH : 0;
  rail.style.top = `${container.offsetTop || 0}px`;
  rail.style.height = `${viewH}px`;
  rail.innerHTML = "";
  rail.hidden = scale <= 0;

  const tops = hunks.map((hunk) => (hunk.code.offsetTop || 0) + (hunk.first.offsetTop || 0));
  const groups = groupHunksForRail(hunks);
  const ticks = groups.map((group) => {
    const last = hunks[group.end];
    const bottom = (last.code.offsetTop || 0) + (last.last.offsetTop || 0) + (last.last.offsetHeight || 0);
    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = `diff-rail-tick ${group.kind}`;
    tick.style.top = `${tops[group.start] * scale}px`;
    tick.style.height = `${Math.max(3, (bottom - tops[group.start]) * scale)}px`;
    tick.title = group.start === group.end
      ? `第 ${group.start + 1}/${hunks.length} 处修改，点击定位`
      : `第 ${group.start + 1}–${group.end + 1} 处修改（共 ${hunks.length} 处，刻度已合并），点击定位`;
    tick.addEventListener("click", () => gotoDiffHunk(group.start));
    rail.appendChild(tick);
    return tick;
  });
  const viewport = document.createElement("div");
  viewport.className = "diff-rail-viewport";
  rail.appendChild(viewport);

  let frame = null;
  const onScroll = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = null; syncDiffNavToScroll(); });
  };
  container.addEventListener("scroll", onScroll, { passive: true });

  _diffNav = {
    container, rail, viewport, hunks, groups, ticks, tops, scale, onScroll,
    toolbar: $diffNav, prevBtn: $diffNavPrev, nextBtn: $diffNavNext, counter: $diffNavCount,
    index: -1, active: null,
  };

  if (restoreScrollTop != null) {
    container.scrollTop = restoreScrollTop;
    syncDiffNavToScroll();
  } else {
    gotoDiffHunk(0);
  }
  return _diffNav;
}

// 面板宽度/高度变化会改变换行与总高度，刻度比例必须重算，但要把用户留在原处
function rebuildDiffNav() {
  if (!$diffPanel.classList.contains("open") || !_diffNav) return null;
  return buildDiffNav($diffPanelContent.scrollTop);
}

function openDiffPanel(character, messageId, filePath) {
  const changes = state.fileChanges[`${character}|${messageId}`]?.[filePath] || [];
  if (_closeDiffTimer) {
    clearTimeout(_closeDiffTimer);
    _closeDiffTimer = null;
  }
  $diffPanelTitle.textContent = filePath.split(/[\\/]/).pop();
  $diffPanelSub.textContent = filePath;
  clearDiffNav();
  $diffPanelContent.innerHTML = "";

  const summary = summarizeFileChanges(changes);

  if (summary.orderUnknown) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = "同文件多次修改的先后顺序无法确定（快照状态重复或成环），未计算净 Diff 与合计";
    $diffPanelContent.appendChild(note);
  }
  // 只有"单段 + 全部操作都有快照"才配称文件本轮的净变化；
  // 存在无快照记录时其相对写入位置不可证，片段只能标为局部快照，不得暗示最终净变化
  const isNetDiff = summary.segments.length === 1 && summary.uncovered === 0;
  const segBudget = { left: MAX_PANEL_RENDER_LINES };
  let panelTruncated = 0;
  let blockTruncated = 0;
  if (summary.segments.length > 0) {
    const legend = document.createElement("div");
    legend.className = "diff-note diff-legend";
    legend.textContent = "行号：修改前 / 修改后（- 表示该行在对应文件中不存在）";
    $diffPanelContent.appendChild(legend);
  }
  summary.segments.forEach(({ diff }, idx) => {
    const label = document.createElement("div");
    label.className = "diff-seg-label";
    label.textContent = isNetDiff
      ? "净 Diff"
      : summary.uncovered > 0
      ? `局部快照片段 · 段 ${idx + 1}/${summary.segments.length}（该文件另有 ${summary.uncovered} 次修改无可用快照，相对位置不可证，不代表文件最终净变化）`
      : `净 Diff · 段 ${idx + 1}/${summary.segments.length}（段间存在范围外修改，未计入本轮工具变更）`;
    $diffPanelContent.appendChild(label);
    const block = buildDiffCodeBlock(diff, segBudget);
    if (block.truncatedBy === "panel") panelTruncated += 1;
    else if (block.truncatedBy === "block") blockTruncated += 1;
    $diffPanelContent.appendChild(block);
  });
  if (panelTruncated > 0) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = `片段区已达到面板渲染总行数上限 ${MAX_PANEL_RENDER_LINES}：${panelTruncated}/${summary.segments.length} 个片段未完整显示`;
    $diffPanelContent.appendChild(note);
  }
  if (blockTruncated > 0) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = `${blockTruncated}/${summary.segments.length} 个片段由单块渲染上限 ${MAX_DIFF_RENDER_LINES} 行截断`;
    $diffPanelContent.appendChild(note);
  }
  if (summary.uncovered > 0) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = `${summary.uncovered} 次修改无可用快照（旧记录受 80KB 限制、快照回报被拒、文件不可读或执行后已不存在），未计算行级 Diff；这些记录相对快照链的先后无法证明`;
    $diffPanelContent.appendChild(note);
  }
  if (!summary.orderUnknown && summary.segments.length === 0 && summary.uncovered === 0) {
    const note = document.createElement("div");
    note.className = "diff-note";
    note.textContent = "(无可用快照内容)";
    $diffPanelContent.appendChild(note);
  }

  $diffPanel.classList.add("open");
  syncSidePanelOpenState();
  if (_diffNavFrame) cancelAnimationFrame(_diffNavFrame);
  const gen = ++_diffOpenGen;
  _diffNavFrame = requestAnimationFrame(() => {
    _diffNavFrame = null;
    if (gen !== _diffOpenGen) return;
    // 刻度按布局比例定位，必须等面板 display:flex 之后才有 scrollHeight/clientHeight
    buildDiffNav();
    $diffPanel.classList.add("visible");
  });
}

function closeDiffPanel() {
  // 排队中的构建回调若继续执行，会把刚关掉的面板重新推成 visible
  if (_diffNavFrame) {
    cancelAnimationFrame(_diffNavFrame);
    _diffNavFrame = null;
  }
  _diffOpenGen += 1;
  $diffPanel.classList.remove("visible");
  if (_closeDiffTimer) clearTimeout(_closeDiffTimer);
  _closeDiffTimer = setTimeout(() => {
    $diffPanel.classList.remove("open");
    syncSidePanelOpenState();
    clearDiffNav();
    _closeDiffTimer = null;
  }, 250);
}

// 点击面板以外的区域时自动收起右侧面板；
// 打开入口（引用条/回复计数条/文件修改条目）自身处理开合，这里跳过；
// mousedown 起点在面板内的拖拽（如 diff 左缘调宽）不算"点击外部"
function setupOutsideClickDismiss() {
  let mouseDownTarget = null;
  document.addEventListener("mousedown", (e) => {
    mouseDownTarget = e.target;
  }, true);
  document.addEventListener("click", (e) => {
    if (mouseDownTarget?.closest?.("#thread-panel, #diff-panel, .mermaid-lightbox")) return;
    if (e.target.closest("#thread-panel, #diff-panel, .mermaid-lightbox")) return;
    if (e.target.closest(".thread-quote, .thread-reply-bar, .file-diff-item")) return;
    // 进入「设置」→「外观」并切换主题时保留已打开的回复/文件修改面板
    if (mouseDownTarget?.closest?.("#settings-btn, #settings-modal")) return;
    if (e.target.closest("#settings-btn, #settings-modal")) return;
    if ($threadPanel.classList.contains("open")) closeThread();
    if ($diffPanel.classList.contains("open")) closeDiffPanel();
  });
}

function truncate(str, max) {
  if (!str) return "";
  if (str.length <= max) return str;
  return str.slice(0, max) + "...";
}

// ── 右侧栏：角色状态 ─────────────────────────────────────
function setCharStatus(name, status) {
  state.charStatus[name] = status;
  renderCharStatuses();
}

function renderCharStatuses() {
  $charStatuses.innerHTML = "";

  const memberNames = getSessionMemberNames();
  for (const member of state.sessionMembers) {
    const name = member.name;
    const status = state.charStatus[name] || "online";
    const dotClass = status === "thinking" ? "thinking" : "online";
    const label = status === "thinking" ? "思考中" : "待命";
    const charClass = getCharClass(name);
    const metrics = member.runtimeMetrics || {};
    const cliLabel = member.model ? `${member.cli} · ${member.model}` : member.cli;
    const usageWindows = getUsageWindows(member, metrics);
    const contextTokens = metrics.contextTokens ?? null;
    const contextWindow = member.cli === "codex" && metrics.modelContextWindow > 0
      ? metrics.modelContextWindow
      : member.contextWindow;

    const usageSection = usageWindows.length > 0 ? `
      <div class="role-card-metrics">
        ${usageWindows.map((win, index) => renderMetricBar(win, index)).join("")}
      </div>
    ` : "";

    const footerSection = member.cli === "qodercn" && contextTokens === null
      ? ""
      : `
      <div class="role-card-footer">
        ${renderCtxBar(contextTokens, contextWindow)}
      </div>
    `;

    const div = document.createElement("div");
    div.className = "role-card";
    div.dataset.roleId = member.id;
    div.innerHTML = `
      <div class="role-card-header">
        <div class="status-dot ${dotClass}"></div>
        <span class="role-card-title" style="color: var(--${charClass}-accent)">${escapeHtml(name)}</span>
        <span class="role-card-meta" title="${escapeAttribute(cliLabel)}">${escapeHtml(cliLabel)}</span>
        <span class="role-card-status">${label}</span>
        <button class="btn-remove-member" title="移出会话" data-role-id="${member.id}" data-name="${escapeHtml(name)}">×</button>
      </div>
      <button class="mission-role-count" type="button" data-mission-role="${escapeAttribute(member.id)}">已完成任务 ${window.missionUI?.count(member.id) || 0}</button>
      ${usageSection}
      ${footerSection}
    `;

    div.querySelector(".btn-remove-member").addEventListener("click", async (e) => {
      const roleId = e.target.dataset.roleId;
      await fetch(`/api/sessions/${state.sessionId}/members/${roleId}`, { method: "DELETE" });
      await loadSessionMeta();
      await loadSessionMembers();
      renderCharStatuses();
      setupMentionHints();
    });
    $charStatuses.appendChild(div);
  }

  const invitable = Object.entries(state.characters).filter(([name, cfg]) =>
    !cfg.archived && !memberNames.includes(name)
  );
  if (invitable.length > 0) {
    const divider = document.createElement("div");
    divider.className = "invite-divider";
    divider.textContent = "可邀请";
    $charStatuses.appendChild(divider);

    for (const [name, cfg] of invitable) {
      const div = document.createElement("div");
      div.className = "char-status invitable";
      div.innerHTML = `
        <span class="char-status-name">${escapeHtml(name)} (${cfg.cli})</span>
        <button class="btn-invite-member" data-role-id="${cfg.id}">邀请</button>
      `;
      div.querySelector(".btn-invite-member").addEventListener("click", async (e) => {
        const roleId = e.target.dataset.roleId;
        await fetch(`/api/sessions/${state.sessionId}/members/${roleId}/invite`, { method: "POST" });
        await loadSessionMembers();
        renderCharStatuses();
        scheduleSessionRoleCardRefresh();
        setupMentionHints();
      });
      $charStatuses.appendChild(div);
    }
  }
}

function formatTokenK(value) {
  if (value === null || value === undefined) return '--';
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(value);
}

function formatBeijingTime(value) {
  if (value === null || value === undefined) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).format(date);
}

function formatFullBeijingTime(value) {
  if (value === null || value === undefined) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).format(date);
}

// 角色卡片额度维度由 metrics.usageWindows 驱动，支持任意窗口数量与命名：
// codex/claude = 5h + week，kimi = 5h + month，dsh = 余额充足度，qodercn = 余额 + ctx。
// 第一个窗口有重置时间时展示时间，否则展示维度名；其余窗口展示维度名。
// 旧数据缺 usageWindows 时按
// primary/secondary 兼容还原。
function getUsageWindows(member, metrics) {
  const windows = Array.isArray(metrics.usageWindows) ? metrics.usageWindows : [];
  if (windows.length > 0) return windows;
  const supported = metrics.supportsUsageWindows ?? (member.cli === "codex");
  if (!supported) return [];
  const legacy = [];
  if (metrics.primaryUsedPercent != null || metrics.primaryResetsAt != null) {
    legacy.push({ key: "5h", label: "5h", usedPercent: metrics.primaryUsedPercent ?? null, resetsAt: metrics.primaryResetsAt ?? null });
  }
  if (metrics.secondaryUsedPercent != null || metrics.secondaryResetsAt != null) {
    legacy.push({ key: "week", label: "week", usedPercent: metrics.secondaryUsedPercent ?? null, resetsAt: metrics.secondaryResetsAt ?? null });
  }
  return legacy;
}

// ctx 上下文占用条：橙色进度条，长度 = contextTokens / contextWindow。
// contextWindow 默认 256k，可在设置中按角色调整；无数据时显示 0%（不显示 --）。
function renderCtxBar(contextTokens, contextWindow) {
  const size = Number(contextWindow) > 0 ? Number(contextWindow) : 262144;
  if (contextTokens === null || contextTokens === undefined) {
    return `
      <div class="metric-bar metric-bar-primary">
        <span class="metric-bar-label">ctx</span>
        <div class="metric-bar-track">
          <div class="metric-bar-fill metric-bar-fill-ctx" style="width: 0%"></div>
        </div>
        <span class="metric-bar-value">0%</span>
      </div>
    `;
  }
  const used = Math.max(0, Number(contextTokens) || 0);
  const pct = Math.min(100, Math.round((used / size) * 100));
  return `
    <div class="metric-bar metric-bar-primary">
      <span class="metric-bar-label" title="${escapeHtml(`ctx ${formatTokenK(used)} / ${formatTokenK(size)}`)}">ctx</span>
      <div class="metric-bar-track">
        <div class="metric-bar-fill metric-bar-fill-ctx" style="width: ${pct}%"></div>
      </div>
      <span class="metric-bar-value">${pct}%</span>
    </div>
  `;
}
function renderMetricBar(win, index) {
  const pct = win.usedPercent ?? null;
  const isPrimary = index === 0;
  const variant = isPrimary ? "primary" : "secondary";
  const isCtx = win.key === "ctx";
  const fillVariant = isCtx ? "ctx" : variant;
  const lowClass = !isCtx && pct !== null && pct < 20 ? " metric-bar-fill-low" : "";
  // 余额为 0% 时保留 2% 红色细条提示已耗尽，数字仍显示 0%
  const emptyClass = !isCtx && pct === 0 ? " metric-bar-fill-empty" : "";
  const fillPct = pct === null ? 0 : (!isCtx && pct === 0 ? 2 : pct);
  const hasResetTime = win.resetsAt !== null && win.resetsAt !== undefined;
  // 只有 5h 短周期窗口把时间显示在标签位做倒计时（codex key=5h；
  // claude key=primary、label=5h，所以必须判 label 而非 key）；
  // month 等长周期窗口即使居首位且有 resetsAt 也显示维度名，重置时间留在 tooltip。
  const showResetAsLabel = isPrimary && hasResetTime && win.label === "5h";
  const labelText = showResetAsLabel
    ? formatBeijingTime(win.resetsAt)
    : (win.label || win.key || "");
  const labelClass = showResetAsLabel
    ? "metric-bar-label metric-time-label"
    : "metric-bar-label";
  const title = [
    labelText,
    win.detail,
    win.resetsAt != null ? `重置 ${formatFullBeijingTime(win.resetsAt)}` : null,
  ].filter(Boolean).join(" · ");
  return `
    <div class="metric-bar metric-bar-${variant}">
      <span class="${labelClass}" title="${escapeHtml(title)}">${escapeHtml(labelText)}</span>
      <div class="metric-bar-track">
        <div class="metric-bar-fill metric-bar-fill-${fillVariant}${lowClass}${emptyClass}" style="width: ${fillPct}%"></div>
      </div>
      <span class="metric-bar-value">${pct !== null ? pct + '%' : (isCtx ? '0%' : '--')}</span>
    </div>
  `;
}

// ── 右侧栏：统计 ─────────────────────────────────────────
function updateStats(character) {
  state.stats.total++;
  if (!state.stats.byRole[character]) state.stats.byRole[character] = 0;
  state.stats.byRole[character]++;
  renderStats();
}

function renderStats() {
  const $statsContainer = $("#message-stats");
  if (!$statsContainer) return;
  $statsContainer.innerHTML = `
    <div class="stat-row"><span>总数</span><span>${state.stats.total}</span></div>
    ${Object.entries(state.stats.byRole).map(([name, count]) =>
      `<div class="stat-row"><span>${escapeHtml(name)} 消息</span><span>${count}</span></div>`
    ).join("")}
  `;
}

// ── 左侧栏：会话列表 ─────────────────────────────────────
let sessionListLoading = false;
let sessionListRefreshTimer = null;
const groupCollapseOverrides = new Map();
const SESSION_GROUP_DEFAULT_EXPANDED_COUNT = 2;
const expandedSessionGroups = new Set();
const SESSION_GROUP_VISIBLE_COUNT = 5;
const SESSION_GROUP_LIST_VISIBLE_COUNT = 5;
let sessionGroupListExpanded = false;
const FOLDER_ICON_CLOSED = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 3h4.59l1.2 1.5h6.71c.41 0 .75.34.75.75v6.5c0 .41-.34.75-.75.75H1.75a.75.75 0 0 1-.75-.75v-8c0-.41.34-.75.75-.75z"/></svg>';
const FOLDER_ICON_OPEN = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 3h4.59l1.2 1.5h4.71c.41 0 .75.34.75.75V7H5.62L3 12.13V3.75A.75.75 0 0 1 1.75 3z"/><path d="M5.9 8h8.35c.38 0 .65.36.54.72l-1.67 4.5a.75.75 0 0 1-.71.53H3.53l2.37-5.75z"/></svg>';
const OTHER_GROUP_KEY = "__other__";
const GROUP_LIST_MORE_KEY = "__group_list_more__";

function buildSessionGroups(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const rawPath = s.workingDirectory || "";
    const trimmed = rawPath.trim() ? rawPath : "";
    const windowsPath = /^[a-z]:[\\/]|^\\\\/i.test(trimmed);
    const normalized = windowsPath ? trimmed.replace(/\\/g, "/") : trimmed;
    const dir = /^[a-z]:\/+$/i.test(normalized)
      ? trimmed.slice(0, 3)
      : trimmed.replace(windowsPath ? /[\\/]+$/ : /\/+$/, "") || (trimmed ? "/" : "");
    const key = windowsPath ? normalized.replace(/\/+$/, "").toLowerCase() : dir || OTHER_GROUP_KEY;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        dir,
        name: dir ? (normalized.replace(/\/+$/, "").split("/").pop() || dir) : "Other",
        sessions: [],
        lastMessageAt: 0,
      });
    }
    const group = groups.get(key);
    group.sessions.push(s);
    group.lastMessageAt = Math.max(group.lastMessageAt, s.lastMessageAt || 0);
  }
  return [...groups.values()].sort((a, b) => {
    if ((a.key === OTHER_GROUP_KEY) !== (b.key === OTHER_GROUP_KEY)) {
      return a.key === OTHER_GROUP_KEY ? 1 : -1;
    }
    return b.lastMessageAt - a.lastMessageAt;
  });
}

function createSessionGroupHeader(group, collapsed) {
  const header = document.createElement("div");
  header.className = `session-group-header${collapsed ? " collapsed" : ""}`;
  header.title = group.dir || "无工作目录";
  header.setAttribute("role", "button");
  header.setAttribute("tabindex", "0");
  header.setAttribute("aria-expanded", collapsed ? "false" : "true");
  header.dataset.groupKey = group.key;
  header.innerHTML = `
    <span class="session-group-arrow" aria-hidden="true">${collapsed ? FOLDER_ICON_CLOSED : FOLDER_ICON_OPEN}</span>
    <span class="session-group-name">${escapeHtml(group.name)}</span>
    <span class="session-group-count">${group.sessions.length}</span>
    <span class="session-group-add" role="button" tabindex="0" title="在此目录新建对话" aria-label="在 ${escapeAttribute(group.name)} 分组新建对话">+</span>
  `;
  const toggle = () => {
    const nextCollapsed = !collapsed;
    groupCollapseOverrides.set(group.key, nextCollapsed);
    if (nextCollapsed) expandedSessionGroups.delete(group.key);
    loadSessionList();
  };
  header.addEventListener("click", toggle);
  header.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  });
  const addBtn = header.querySelector(".session-group-add");
  addBtn.dataset.groupKey = group.key;
  const createInGroup = (e) => {
    e.stopPropagation();
    showNewSessionModal(group.dir);
  };
  addBtn.addEventListener("click", createInGroup);
  addBtn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      createInGroup(e);
    }
  });
  return header;
}

function createShowMoreButton(group) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "session-group-more";
  btn.textContent = "Show more";
  btn.dataset.groupKey = group.key;
  btn.setAttribute("aria-label", `展开 ${group.name} 分组的剩余对话`);
  const expand = () => {
    expandedSessionGroups.add(group.key);
    loadSessionList();
  };
  btn.addEventListener("click", expand);
  return btn;
}

function createShowMoreGroupsButton() {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "session-group-more session-group-more-root";
  btn.textContent = "Show more";
  btn.dataset.groupKey = GROUP_LIST_MORE_KEY;
  btn.setAttribute("aria-label", "展开剩余会话分组");
  const expand = () => {
    sessionGroupListExpanded = true;
    loadSessionList();
  };
  btn.addEventListener("click", expand);
  return btn;
}

function captureSessionListFocus() {
  const active = document.activeElement;
  if (!active || !$sessionList.contains(active)) return null;
  if (active.classList.contains("session-group-header")) {
    return { type: "header", key: active.dataset.groupKey };
  }
  if (active.classList.contains("session-group-add")) {
    return { type: "add", key: active.dataset.groupKey };
  }
  if (active.classList.contains("session-group-more")) {
    return { type: "more", key: active.dataset.groupKey };
  }
  if (active.classList.contains("session-item")) {
    return { type: "item", key: active.dataset.sessionId };
  }
  return null;
}

function restoreSessionListFocus(focus) {
  if (!focus) return;
  const match = (selector, attr) =>
    [...$sessionList.querySelectorAll(selector)].find((el) => el.dataset[attr] === focus.key);
  let target = null;
  if (focus.type === "header") target = match(".session-group-header", "groupKey");
  else if (focus.type === "item") target = match(".session-item", "sessionId");
  else if (focus.type === "add") {
    const header = match(".session-group-header", "groupKey");
    target = (header && header.querySelector(".session-group-add")) || header;
  } else if (focus.key === GROUP_LIST_MORE_KEY) {
    target = match(".session-group-more", "groupKey");
    if (!target) {
      const headers = [...$sessionList.querySelectorAll(".session-group-header")];
      target = headers[SESSION_GROUP_LIST_VISIBLE_COUNT] || headers[headers.length - 1] || null;
    }
  } else target = match(".session-group-more", "groupKey") || match(".session-group-header", "groupKey");
  if (target) target.focus();
}

function createSessionItem(s) {
  const isCurrent = s.sessionId === state.sessionId;
  const readCount = state.sessionReadCounts?.[s.sessionId] || 0;
  const unreadCount = isCurrent && document.visibilityState !== "hidden"
    ? 0
    : Math.max(0, (s.unreadMessageCount || 0) - readCount);
  const div = document.createElement("div");
  div.className = `session-item${isCurrent ? " active" : ""}`;
  div.dataset.sessionId = s.sessionId;
  const title = s.title || s.sessionId.slice(0, 12);
  const approvalBadge = s.pendingApprovalCount > 0
    ? `<span class="session-approval-badge" role="status" aria-label="${s.pendingApprovalCount} 个任务等待审批" title="${s.pendingApprovalCount} 个任务等待审批">审批</span>`
    : "";
  // 列表每次刷新都会重建 DOM，用基于墙钟的负 animation-delay 保持旋转相位连续，避免一帧突变
  const taskIndicator = s.activeTaskCount > 0
    ? `<span class="session-task-spinner" role="status" aria-label="${s.activeTaskCount} 个任务执行中" title="${s.activeTaskCount} 个任务执行中" style="animation-delay: -${Date.now() % 800}ms"></span>`
    : "";
  const unreadBadge = unreadCount > 0
    ? `<span class="session-unread-badge" aria-label="${unreadCount} 条未读消息" title="${unreadCount} 条未读消息">${unreadCount > 99 ? "99+" : unreadCount}</span>`
    : "";
  div.innerHTML = `
    <div class="session-title-row">
      <div class="session-preview" title="${escapeAttribute(title)}">${escapeHtml(title)}${isCurrent ? " (当前)" : ""}</div>
      <div class="session-indicators">${approvalBadge}${taskIndicator}${unreadBadge}</div>
    </div>
    <div class="session-meta">
      <span>${s.messageCount} 条消息</span>
      <span>${formatTime(s.lastMessageAt)}</span>
    </div>
  `;
  div.addEventListener("click", () => switchSession(s.sessionId));
  return div;
}

function ensureSessionReadCounts(sessions) {
  if (state.sessionReadCounts !== null) return;

  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_READ_COUNTS_KEY));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      state.sessionReadCounts = saved;
      return;
    }
  } catch {
    // 首次启用或旧数据损坏时，以当前消息数建立基线。
  }

  state.sessionReadCounts = Object.fromEntries(
    sessions.map((session) => [session.sessionId, session.unreadMessageCount || 0]),
  );
  persistSessionReadCounts();
}

function persistSessionReadCounts() {
  try {
    localStorage.setItem(SESSION_READ_COUNTS_KEY, JSON.stringify(state.sessionReadCounts || {}));
  } catch {
    // localStorage 不可用时仍可在当前页面周期内维护未读状态。
  }
}

function markSessionRead(sessionId, messageCount) {
  if (!sessionId || state.sessionReadCounts === null) return;
  const nextCount = Math.max(0, Number(messageCount) || 0);
  if ((state.sessionReadCounts[sessionId] || 0) >= nextCount) return;
  state.sessionReadCounts[sessionId] = nextCount;
  persistSessionReadCounts();
}

function startSessionListRefresh() {
  if (sessionListRefreshTimer) clearInterval(sessionListRefreshTimer);
  sessionListRefreshTimer = setInterval(loadSessionList, SESSION_LIST_REFRESH_MS);
}

async function loadSessionList() {
  if (sessionListLoading) return;
  sessionListLoading = true;

  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) throw new Error("加载会话列表失败");
    const data = await res.json();
    const sessions = data.sessions || [];

    if (sessions.length === 0) {
      $sessionList.innerHTML = '<div style="padding:16px;color:var(--text-light);font-size:13px">暂无对话</div>';
      return;
    }

    ensureSessionReadCounts(sessions);
    state.sessionSummaries = Object.fromEntries(sessions.map((session) => [session.sessionId, session]));

    const currentSummary = state.sessionSummaries[state.sessionId];
    if (currentSummary && document.visibilityState !== "hidden") {
      markSessionRead(state.sessionId, currentSummary.unreadMessageCount);
    }

    const listFocus = captureSessionListFocus();
    $sessionList.innerHTML = "";
    const groups = buildSessionGroups(sessions);
    const visibleGroups = sessionGroupListExpanded ? groups : groups.slice(0, SESSION_GROUP_LIST_VISIBLE_COUNT);
    for (const [index, group] of visibleGroups.entries()) {
      const collapsed = groupCollapseOverrides.has(group.key)
        ? groupCollapseOverrides.get(group.key)
        : index >= SESSION_GROUP_DEFAULT_EXPANDED_COUNT;
      $sessionList.appendChild(createSessionGroupHeader(group, collapsed));
      if (collapsed) continue;
      const expanded = expandedSessionGroups.has(group.key);
      const visible = expanded ? group.sessions : group.sessions.slice(0, SESSION_GROUP_VISIBLE_COUNT);
      for (const s of visible) {
        $sessionList.appendChild(createSessionItem(s));
      }
      if (!expanded && group.sessions.length > SESSION_GROUP_VISIBLE_COUNT) {
        $sessionList.appendChild(createShowMoreButton(group));
      }
    }
    if (!sessionGroupListExpanded && groups.length > SESSION_GROUP_LIST_VISIBLE_COUNT) {
      $sessionList.appendChild(createShowMoreGroupsButton());
    }
    restoreSessionListFocus(listFocus);
  } catch {
    // 保留上一次成功渲染的会话列表。
  } finally {
    sessionListLoading = false;
  }
}

async function switchSession(id) {
  const switchToken = ++sessionSwitchToken;
  const isCurrentSwitch = () => switchToken === sessionSwitchToken && state.sessionId === id;
  const previousSessionId = state.sessionId;
  const previousInput = typeof $input?.value === "string" ? $input.value : "";
  const previousMeta = state.sessionMetaCache[previousSessionId]
    || (isSessionMetaReady(previousSessionId) ? state.sessionMeta : null);
  const previousWasNormal = Boolean(previousMeta && !previousMeta.missionManaged);
  if (previousSessionId && previousSessionId !== id) {
    if (previousInput.trim()) state.inputDrafts[previousSessionId] = previousInput;
    else delete state.inputDrafts[previousSessionId];
  }
  state.sessionId = id;
  state.sessionMetaReady = false;
  state.sessionMetaSessionId = null;
  state.sessionMetaLoadFailed = false;
  state.missionRoleIds = null;
  state.missionRoleDetails = null;
  state.sessionMembersReady = false;
  state.sessionMembersSessionId = null;
  state.sessionMembersLoadFailed = false;
  if (previousSessionId !== id) {
    let targetHadDraft = false;
    const targetDraft = state.inputDrafts[id];
    const targetRetries = retryHumanEntries(id);
    if (typeof targetDraft === "string" && targetDraft.trim()) {
      $input.value = targetDraft;
      autoResize($input);
      targetHadDraft = true;
    } else if (targetRetries?.length) {
      $input.value = targetRetries[targetRetries.length - 1].text;
      autoResize($input);
      targetHadDraft = true;
    } else {
      $input.value = "";
      autoResize($input);
    }
    state.pendingNormalDraftCarry = !targetHadDraft && previousSessionId && previousWasNormal && previousInput.trim()
      ? { sessionId: id, sourceDraft: previousInput }
      : null;
  }
  renderSessionMeta();
  const summary = state.sessionSummaries[id];
  if (summary) markSessionRead(id, summary.unreadMessageCount);
  sessionStorage.setItem("sessionId", id);
  $sessionDisplay.textContent = id.slice(0, 8) + "...";
  clearUnreadIndicator();
  closeThread();
  closeEventSource();
  state.stats = { total: 0, byRole: {} };
  state.threads = {};
  state.messageElements = {};
  state.userMessageElements = {};
  state.fileChanges = {};
  state.permRequestIndex = {};
  state.replyByThinking = {};
  state.diffDirFallbackHost = {};
  clearFloatPerms();
  closeDiffPanel();
  $mentionHints?.classList.add("hidden");
  $messages.innerHTML = `<div id="system-notice" class="system-notice">正在加载会话...</div>`;
  renderStats();

  const metaOk = await loadSessionMeta();
  if (!isCurrentSwitch()) return;
  const membersOk = await loadSessionMembers();
  if (!isCurrentSwitch()) return;
  applyPendingNormalDraftCarry(id);
  if (!metaOk || !membersOk) {
    state.pendingNormalDraftCarry = null;
    $messages.innerHTML = `<div id="system-notice" class="system-notice">会话加载失败，发送将重试加载</div>`;
    renderStats();
    renderCharStatuses();
    renderSessionMeta();
    return;
  }
  await activateSessionView(id, isCurrentSwitch);
}

function showNewSessionModal(workingDirectory = "") {
  const roles = Object.entries(state.characters).filter(([, cfg]) => !cfg.archived);
  const modal = document.createElement("div");
  modal.className = "modal";
  modal.id = "new-session-modal";
  modal.innerHTML = `
    <div class="modal-backdrop" data-close="1"></div>
    <div class="modal-panel">
      <h3>新建会话</h3>
      <p class="modal-desc">选择要加入的角色（可在会话中随时邀请/移除）</p>
      <div class="session-meta-fields new-session-workdir">
        <label class="session-meta-label" for="new-session-workdir-input">工作目录</label>
        <div class="session-meta-row">
          <input id="new-session-workdir-input" class="session-meta-input" value="${escapeAttribute(workingDirectory || "")}" placeholder="/absolute/path">
          <button id="new-session-workdir-browse" class="btn-secondary" type="button">浏览</button>
        </div>
      </div>
      <div id="new-session-roles">
        ${roles.map(([name, cfg]) => `
          <label class="role-checkbox">
            <input type="checkbox" value="${cfg.id}" checked>
            <span class="role-check-name">${escapeHtml(name)}</span>
            <span class="role-check-cli">(${cfg.cli})</span>
          </label>
        `).join("")}
      </div>
      <div id="new-session-error" class="settings-error hidden" role="alert"></div>
      <div class="modal-actions">
        <button class="btn-secondary" id="new-session-cancel">取消</button>
        <button class="btn-primary" id="new-session-create">创建</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const $workdirInput = modal.querySelector("#new-session-workdir-input");
  modal.querySelector("[data-close]").addEventListener("click", () => modal.remove());
  modal.querySelector("#new-session-cancel").addEventListener("click", () => modal.remove());
  const $workdirBrowse = modal.querySelector("#new-session-workdir-browse");
  $workdirBrowse.addEventListener("click", () => openWorkspaceDirectoryPicker($workdirInput, null, $workdirBrowse));
  const errEl = modal.querySelector("#new-session-error");
  const createBtn = modal.querySelector("#new-session-create");
  const showErr = (msg) => {
    errEl.textContent = msg;
    errEl.classList.remove("hidden");
  };
  createBtn.addEventListener("click", async () => {
    const checked = modal.querySelectorAll('input[type="checkbox"]:checked');
    const memberIds = [...checked].map(cb => cb.value);
    const workdir = $workdirInput.value || "";
    const sessionId = generateId();

    createBtn.disabled = true;
    errEl.classList.add("hidden");
    try {
      const createRes = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, memberIds, workingDirectory: workdir }),
      });
      if (!createRes.ok) {
        const err = await createRes.json().catch(() => ({}));
        showErr(err.error || "新建会话失败");
        return;
      }
    } catch {
      showErr("网络错误，新建会话失败");
      return;
    } finally {
      createBtn.disabled = false;
    }

    modal.remove();
    switchSession(sessionId);
  });
}

// ── 历史记录加载 ──────────────────────────────────────────
async function loadHistory(forSessionId = state.sessionId) {
  const loadToken = sessionSwitchToken;
  try {
    const res = await fetch(`/api/history?sessionId=${forSessionId}`);
    const log = await res.json();
    // 快照返回时若目标会话或切换代次已变化，丢弃旧快照，避免覆盖新会话已渲染的 DOM
    if (state.sessionId !== forSessionId || loadToken !== sessionSwitchToken) return;
    state.lastEventSeq = log.lastSeq || 0;
    // 浮层以服务端内存快照为权威：历史日志中的 pending 不代表仍可审批
    //（服务重启后内存请求已不存在），不能单凭日志重建浮层
    syncFloatPerms(log.pendingApprovals || []);
    if (!log.messages || log.messages.length === 0) return;

    // 与历史同一份快照的"执行中"状态（刷新/切换会话后恢复"处理中"）
    const activeThinkingList = log.activeThinking || [];

    state.isLoadingHistory = true;
    clearUnreadIndicator();
    $messages.innerHTML = "";
    state.stats = { total: 0, byRole: {} };
    state.threads = {};
    state.messageElements = {};
    state.userMessageElements = {};
    state.fileChanges = {};
    state.permRequestIndex = {};
    state.replyByThinking = {};
    state.diffDirFallbackHost = {};
    closeDiffPanel();

    // 第一遍：重建 thread 数据结构
    // 线程根以 id === threadId 为准（服务端以自身 id 开线程）；旧日志缺这条时退化为
    // 该线程第一条召唤消息。同 threadId 的后续消息不得改写 originId，
    // 否则历史里的旧回复会被整体算到最新一条消息头上（计数条与面板都会错配）
    for (const msg of log.messages) {
      if (!msg.threadId || msg.depth > 0) continue;
      const isSelfRoot = msg.id === msg.threadId;
      const hasMentions = Array.isArray(msg.aiMentions) && msg.aiMentions.length > 0;
      if (!isSelfRoot && !hasMentions) continue;
      const existing = state.threads[msg.threadId];
      if (existing && (existing.rootConfirmed || !isSelfRoot)) continue;
      state.threads[msg.threadId] = {
        originId: msg.id,
        originChar: msg.character,
        originText: msg.text,
        replies: existing ? existing.replies : [],
        rootConfirmed: isSelfRoot,
      };
    }
    for (const msg of log.messages) {
      if ((msg.role === "assistant" || msg.role === "error") && state.threads[msg.threadId]
        && isThreadReply(msg.threadId, msg.id, msg.replyTo, msg.depth)) {
        // 空文本记录（如协议违规产生的 error）不构成有效回复，不进计数与面板
        if (!String(msg.text || "").trim()) continue;
        state.threads[msg.threadId].replies.push({
          id: msg.id,
          character: msg.character,
          text: msg.text,
          depth: msg.depth,
        });
      }
    }

    // 第二遍：渲染消息
    // 执行记录先按 角色+用户消息 暂存，渲染到绑定的回复/错误消息时
    // 再建容器，保证过程记录紧跟该回复，而不是留在执行期间的原位置；
    // 匹配不到回复的（如执行被中断）按原时间位置渲染
    const pendingPerms = new Map(); // key: character|messageId -> permission/thinking records[]
    const processHosts = new Map();
    const permKey = (character, messageId) => `${character}|${messageId}`;
    const activeKeys = new Set(activeThinkingList.map((t) => permKey(t.character, t.messageId)));
    // 快照 active 且回复已落盘的 key：恢复标记而不是新建空 thinking
    const activeRepliedKeys = new Set();
    const flushPerms = (character, messageId) => {
      if (!messageId) return;
      const records = pendingPerms.get(permKey(character, messageId));
      if (!records) return;
      pendingPerms.delete(permKey(character, messageId));
      const container = showArchivedThinking(character, messageId, records[0].timestamp);
      for (const rec of records) {
        if (rec.role === "thinking") appendThinkingContent(container, rec);
        else appendPermRecord(container, rec);
      }
    };

    // 预判哪些执行记录能匹配到回复/错误消息（replyTo + 角色）；
    // 召唤链的 thread 深层回复同样消费其执行记录
    const replyKeys = new Set();
    for (const msg of log.messages) {
      if (msg.role === "assistant" && msg.replyTo) {
        replyKeys.add(permKey(msg.character, msg.replyTo));
      } else if (msg.role === "error" && msg.replyTo) {
        replyKeys.add(permKey(msg.character, msg.replyTo));
      }
    }

    for (const msg of log.messages) {
      if (msg.role === "user") {
        appendUserMessage(msg.text, msg.timestamp, msg.id || null);
      } else if (msg.role === "assistant") {
        if (isThreadReply(msg.threadId, msg.id, msg.replyTo, msg.depth)) {
          // 召唤链的 thread 深层回复：执行记录同样嵌入该回复，不另起一行
          flushPerms(msg.character, msg.replyTo);
          appendThreadReply({
            character: msg.character,
            text: msg.text,
            replyId: msg.id,
            threadId: msg.threadId,
            depth: msg.depth,
            timestamp: msg.timestamp,
          });
          attachThinkingToReply(msg.character, msg.replyTo, state.messageElements[msg.id]);
        } else {
          flushPerms(msg.character, msg.replyTo);
          appendAssistantMessage(msg.character, msg.text, msg.id, msg.threadId, msg.aiMentions, msg.timestamp);
          // 嵌入回复内部（回复内容上方），不再另起一行
          attachThinkingToReply(msg.character, msg.replyTo, state.messageElements[msg.id]);
        }
        if (msg.replyTo) {
          const key = permKey(msg.character, msg.replyTo);
          if (!processHosts.has(key)) processHosts.set(key, state.messageElements[msg.id]);
          state.replyByThinking[permKey(msg.character, msg.replyTo)] = msg.id;
          renderFileDiffDirectory(msg.character, msg.replyTo, state.messageElements[msg.id]);
          clearDiffDirFallback(msg.character, msg.replyTo, state.messageElements[msg.id]);
        }
        // 快照仍 active 但回复已落盘（主线与 thread 深层回复都覆盖）：
        // 不再额外新建空 thinking，角色状态仍保持为 thinking
        const key = permKey(msg.character, msg.replyTo);
        if (msg.replyTo && activeKeys.has(key)) {
          activeRepliedKeys.add(key);
        }
        updateStats(msg.character);
        state.lastSpeaker = msg.character;
      } else if (msg.role === "error") {
        flushPerms(msg.character, msg.replyTo);
        const errorEl = appendErrorMessage(msg.character, msg.error, msg.timestamp);
        // 执行记录嵌入错误气泡内部（replyTo 即对应 thinking 的 messageId）
        if (msg.replyTo) {
          const key = permKey(msg.character, msg.replyTo);
          if (!processHosts.has(key)) processHosts.set(key, errorEl);
          attachThinkingToReply(msg.character, msg.replyTo, errorEl);
        }
        // 出错/被终止且没有回复的轮次同样展示已记录的文件修改目录；
        // 已有回复（回复落盘后 invoke 才失败）时目录仍由回复承载，不重复渲染
        if (msg.replyTo && !state.replyByThinking[permKey(msg.character, msg.replyTo)]) {
          renderFileDiffDirectory(msg.character, msg.replyTo, errorEl);
          state.diffDirFallbackHost[permKey(msg.character, msg.replyTo)] = errorEl;
        }
      } else if (msg.role === "permission") {
        // 仅聚合获批且执行成功的编辑记录；存量无 execution 的历史记录本期不展示
        if (msg.status === "allow" && msg.execution?.status === "success") recordFileChange(msg);
        else if (!msg.execution && msg.requestId && msg.status !== "deny") {
          // 审批已入历史快照但执行结果尚未回报：重建索引，
          // 否则晚到的 permission-executed 会因找不到请求而被丢弃（SSE 重连不重放历史事件）
          state.permRequestIndex[msg.requestId] = { ...msg, approved: msg.status === "allow" };
        }
        const key = permKey(msg.character, msg.messageId);
        if (processHosts.has(key)) {
          const container = showArchivedThinking(msg.character, msg.messageId, msg.timestamp);
          appendPermRecord(container, msg);
          attachThinkingToReply(msg.character, msg.messageId, processHosts.get(key));
        } else if (replyKeys.has(key)) {
          // 有绑定回复：暂存，等渲染到该回复时再建容器
          if (!pendingPerms.has(key)) pendingPerms.set(key, []);
          pendingPerms.get(key).push(msg);
        } else if (activeKeys.has(key)) {
          // 仍在执行中：渲染为活的 thinking 容器（处理中样式 + 终止按钮）
          showThinking(msg.character, msg.messageId, msg.timestamp);
          showPermissionCard(msg);
        } else {
          // 孤儿记录（无绑定回复且已结束）：按原时间位置渲染
          const container = showArchivedThinking(msg.character, msg.messageId, msg.timestamp);
          appendPermRecord(container, msg);
        }
      } else if (msg.role === "thinking") {
        const key = permKey(msg.character, msg.messageId);
        if (processHosts.has(key)) {
          const container = showArchivedThinking(msg.character, msg.messageId, msg.timestamp);
          appendThinkingContent(container, msg);
          attachThinkingToReply(msg.character, msg.messageId, processHosts.get(key));
        } else if (replyKeys.has(key)) {
          if (!pendingPerms.has(key)) pendingPerms.set(key, []);
          pendingPerms.get(key).push(msg);
        } else if (activeKeys.has(key)) {
          showThinking(msg.character, msg.messageId, msg.timestamp);
          const container = findThinkingElement(msg.character, msg.messageId);
          if (container) appendThinkingContent(container, msg);
        } else {
          const container = showArchivedThinking(msg.character, msg.messageId, msg.timestamp);
          appendThinkingContent(container, msg);
        }
      }
    }

    // 恢复仍在执行中的 invoke（含还没有任何执行记录的），保持"处理中"可见；
    // 已有回复落盘的不再新建空 thinking
    for (const t of activeThinkingList) {
      if (!activeRepliedKeys.has(permKey(t.character, t.messageId))
        && !findThinkingElement(t.character, t.messageId)) {
        const parent = log.messages.find((msg) => msg.id === t.messageId);
        showThinking(t.character, t.messageId, t.timestamp ?? parent?.timestamp);
      }
      setCharStatus(t.character, "thinking");
    }

    // 兜底：理论上已清空，防止异常导致暂存记录丢失
    for (const records of pendingPerms.values()) {
      const container = showArchivedThinking(records[0].character, records[0].messageId, records[0].timestamp);
      for (const rec of records) {
        if (rec.role === "thinking") appendThinkingContent(container, rec);
        else appendPermRecord(container, rec);
      }
    }

    // 收尾统一刷新所有文件修改目录：refreshFileDiffDirectory 幂等，
    // 有回复走回复、无回复走过程记录容器/错误气泡。
    // 不能跳过有回复的 key：回复条目可能排在 permission 之前，
    // 当时 fileChanges 还没填上，跳过了就再没有别处渲染
    for (const key of Object.keys(state.fileChanges)) {
      const sep = key.indexOf("|");
      refreshFileDiffDirectory(key.slice(0, sep), key.slice(sep + 1));
    }

    // 汇总每个过程记录容器的摘要（标题 + 条数），含嵌入回复内部的
    for (const el of $messages.querySelectorAll(".thinking-finished")) {
      updateThinkingSummary(el);
    }

    // 重建所有 thread 的回复计数条
    for (const threadId of Object.keys(state.threads)) {
      if (state.threads[threadId].replies.length > 0) {
        updateThreadReplyBar(threadId);
      }
    }

    scrollToBottom();
    clearUnreadIndicator();
  } catch { /* ignore */ }
  finally {
    state.isLoadingHistory = false;
  }
}

// ── @mention 提示 ─────────────────────────────────────────
function setupMentionHints() {
  $mentionHints.innerHTML = "";
  // 普通会话使用会话成员；Mission 直接使用配置范围内的可用角色，不依赖角色是否仍在会话成员中
  let candidates = state.sessionMembers.filter((member) => !member.archived);
  if (isMissionSession()) {
    if (Array.isArray(state.missionRoleDetails) && state.missionRoleDetails.length) {
      candidates = state.missionRoleDetails.filter((member) => !member.archived);
    } else if (Array.isArray(state.missionRoleIds) && state.missionRoleIds.length) {
      const allowed = new Set(state.missionRoleIds);
      candidates = candidates.filter((member) => allowed.has(member.id) || allowed.has(member.name));
    }
  }
  const memberNames = [...new Set(candidates.map((member) => member.name).filter(Boolean))];
  for (const name of memberNames) {
    const chip = document.createElement("span");
    chip.className = `hint-chip ${getCharClass(name)}`;
    chip.textContent = `@${name}`;
    chip.addEventListener("click", () => {
      const value = $input.value;
      const cursor = Number.isInteger($input.selectionStart) ? $input.selectionStart : value.length;
      const before = value.slice(0, cursor);
      const after = value.slice(cursor);
      const triggerAtCursor = before.endsWith("@");
      const withoutTrigger = triggerAtCursor ? before.slice(0, -1) + after : value;
      if (isMissionSession()) {
        const storedTrigger = mentionTrigger
          && mentionTrigger.sessionId === state.sessionId
          && mentionTrigger.value === value
          && value[mentionTrigger.index] === "@" ? mentionTrigger.index : -1;
        // Mission 只按消息开头的 @ 路由：优先替换打开菜单时的开头 @（即使之后移动了光标），
        // 其余情况仅在开头补目标，保留草稿正文（包括正文中已有的 @）。
        if (storedTrigger >= 0) {
          $input.value = value.slice(0, storedTrigger) + `@${name} ` + value.slice(storedTrigger + 1);
        } else if (triggerAtCursor && before.slice(0, -1).trim() === "") {
          $input.value = before.slice(0, -1) + `@${name} ` + after;
        } else {
          $input.value = withoutTrigger ? `@${name} ${withoutTrigger}` : `@${name} `;
        }
        mentionTrigger = null;
        $input.focus();
        $input.setSelectionRange($input.value.length, $input.value.length);
        $mentionHints.classList.add("hidden");
        return;
      }
      if (triggerAtCursor) {
        $input.value = before.slice(0, -1) + `@${name} ` + after;
      } else {
        $input.value = before + `@${name} ` + after;
      }
      mentionTrigger = null;
      $input.focus();
      $mentionHints.classList.add("hidden");
    });
    $mentionHints.appendChild(chip);
  }
}

// ── 输入事件 ──────────────────────────────────────────────
function setupInput() {
  $input.addEventListener("input", () => {
    autoResize($input);
    const cursor = $input.selectionStart;
    const textBefore = $input.value.slice(0, cursor);
    const atSupportedPosition = !isMissionSession()
      || (textBefore.endsWith("@") && textBefore.slice(0, -1).trim() === "");
    if (atSupportedPosition && textBefore.endsWith("@")) {
      mentionTrigger = isMissionSession()
        ? { sessionId: state.sessionId, index: cursor - 1, value: $input.value }
        : null;
      $mentionHints.classList.remove("hidden");
    } else {
      mentionTrigger = null;
      $mentionHints.classList.add("hidden");
    }
  });

  $input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      if (state.isComposing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      sendMessage();
    }
  });

  $input.addEventListener("compositionstart", () => {
    state.isComposing = true;
  });
  $input.addEventListener("compositionend", () => {
    state.isComposing = false;
  });

  $sendBtn.addEventListener("click", sendMessage);
}

function autoResize(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 120) + "px";
}

// ── 工具函数 ──────────────────────────────────────────────
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function escapeAttribute(str) {
  return escapeHtml(String(str ?? ""))
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ── Markdown 渲染 ─────────────────────────────────────────
function renderMarkdown(text) {
  if (!text) return "";
  try {
    const raw = marked.parse(text);
    return DOMPurify.sanitize(raw);
  } catch {
    return escapeHtml(text);
  }
}

// 初始化 marked 配置
(function initMarked() {
  if (typeof marked === "undefined") return;
  marked.use({ breaks: true, gfm: true });
  if (typeof markedHighlight !== "undefined" && typeof hljs !== "undefined") {
    marked.use(markedHighlight.markedHighlight({
      langPrefix: "hljs language-",
      highlight: function (code, lang) {
        // mermaid 代码块不做高亮：转义后原样保留源码，插入 DOM 后异步替换成图
        if (lang === "mermaid") return escapeHtml(code);
        if (lang && hljs.getLanguage(lang)) {
          try { return hljs.highlight(code, { language: lang }).value; } catch {}
        }
        try { return hljs.highlightAuto(code).value; } catch {}
        return "";
      },
    }));
  }
})();

// ── Mermaid 图形渲染 ─────────────────────────────────────
// Markdown 管线保持同步：mermaid 代码块先按普通代码块插入，
// 进入 DOM 后再异步替换为「图形 + 折叠源码」，失败回退为源码 + 提示
const MERMAID_MAX_SOURCE_CHARS = 20000;
let _mermaidModulePromise = null;
let _mermaidRenderSeq = 0;
let _mermaidQueue = Promise.resolve();
// 已排队/已处理的 <code> 节点；消息链重建会产生新节点，天然重新渲染
const _mermaidHandled = new WeakSet();

function loadMermaid() {
  // 测试钩子：jsdom 注入假实现，验证调度与回退逻辑
  if (typeof window !== "undefined" && window.__mermaidModuleForTest) {
    return Promise.resolve(window.__mermaidModuleForTest);
  }
  if (!_mermaidModulePromise) {
    _mermaidModulePromise = import("/vendor/mermaid/mermaid.esm.min.mjs").then((mod) => {
      const mermaid = mod.default || mod;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        suppressErrorRendering: true,
        flowchart: { htmlLabels: false },
        maxTextSize: MERMAID_MAX_SOURCE_CHARS,
        maxEdges: 300,
      });
      return mermaid;
    }).catch((err) => {
      _mermaidModulePromise = null; // 加载失败允许下次重试
      throw err;
    });
  }
  return _mermaidModulePromise;
}

// Mermaid 生成的 SVG 再过一次 DOMPurify：只留 SVG profile 的标签与属性，
// 禁 foreignObject / script / 事件属性 / javascript: 链接
function sanitizeMermaidSvg(svgText) {
  return DOMPurify.sanitize(svgText, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["foreignObject", "iframe", "object", "embed", "script", "audio", "video"],
  });
}

function renderMermaidBlocks(root) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  for (const codeEl of root.querySelectorAll(".markdown-body pre > code.language-mermaid")) {
    queueMermaidBlock(codeEl);
  }
}

function queueMermaidBlock(codeEl) {
  if (_mermaidHandled.has(codeEl)) return;
  _mermaidHandled.add(codeEl);
  const pre = codeEl.parentElement;
  if (!pre || !pre.parentNode) return;
  const source = codeEl.textContent || "";

  // 容器：图形区 + 折叠源码；源码直接搬移已清洗的 <pre> 节点，不做字符串注入
  const block = document.createElement("div");
  block.className = "mermaid-block";
  const figure = document.createElement("div");
  figure.className = "mermaid-figure";
  const details = document.createElement("details");
  details.className = "mermaid-source";
  const summary = document.createElement("summary");
  summary.textContent = "Mermaid 源码";
  details.appendChild(summary);
  block.appendChild(figure);
  block.appendChild(details);
  pre.parentNode.insertBefore(block, pre);
  details.appendChild(pre);

  const task = {
    block, figure, details, source,
    renderId: `mermaid-${Date.now().toString(36)}-${(++_mermaidRenderSeq).toString(36)}`,
  };
  // 串行队列：单图失败只回退该图，后续图继续渲染，不出现未处理 rejection
  _mermaidQueue = _mermaidQueue.then(() => renderMermaidTask(task)).catch((err) => {
    console.error("mermaid queue error", err);
  });
}

async function renderMermaidTask(task) {
  const { block, figure, source, renderId } = task;
  // 会话切换 / 面板重建后旧结果直接丢弃
  if (!block.isConnected) return;
  if (!source.trim()) return showMermaidError(task, "图源码为空");
  if (source.length > MERMAID_MAX_SOURCE_CHARS) {
    return showMermaidError(task, `源码超过 ${MERMAID_MAX_SOURCE_CHARS} 字符上限`);
  }
  let mermaid;
  try {
    mermaid = await loadMermaid();
  } catch {
    return showMermaidError(task, "组件加载失败");
  }
  if (!block.isConnected) return;
  // 异步期间用户是否仍停留在底部：贴近底部才跟随，已上翻不强制拉回
  const stickToBottom = $chatContainer?.contains(block) ? isNearBottom() : false;
  try {
    const { svg } = await mermaid.render(renderId, source);
    // mermaid 渲染时会在 body 挂 id 为 renderId 的临时测量节点，成功/失败都兜底清理
    document.getElementById(renderId)?.remove();
    document.getElementById(`d${renderId}`)?.remove();
    if (!block.isConnected) return;
    figure.innerHTML = sanitizeMermaidSvg(svg);
    if (!figure.querySelector("svg")) return showMermaidError(task, "渲染结果为空");
    block.dataset.mermaidState = "done";
    // 点击放大：绑定一次（同一节点不会重复排队，重建的消息会产生新节点）
    figure.title = "点击放大查看";
    figure.addEventListener("click", () => openMermaidLightbox(figure));
    if (stickToBottom) scrollToBottom();
  } catch (err) {
    document.getElementById(renderId)?.remove();
    document.getElementById(`d${renderId}`)?.remove();
    if (!block.isConnected) return;
    showMermaidError(task, err?.message ? String(err.message).slice(0, 120) : "语法错误");
  }
}

function showMermaidError(task, message) {
  const { block, figure, details } = task;
  block.dataset.mermaidState = "error";
  figure.textContent = "";
  const note = document.createElement("div");
  note.className = "mermaid-error";
  // textContent 赋值，Mermaid 的异常字符串不当 HTML 注入
  note.textContent = `Mermaid 渲染失败：${message}`;
  figure.appendChild(note);
  details.open = true; // 失败时源码直接可见
}

// ── Mermaid 图形放大查看 ──────────────────────────────────
// 点击已渲染的图形打开全屏浮层，SVG 克隆节点展示（已清洗的 DOM 直接复制，
// 不做字符串注入）。浮层按图形原始尺寸起步：mermaid 的行内 max-width /
// width:100% 在浮层里会把图缩得更小，必须显式覆写宽高。
// 缩放：触控板双指捏合（浏览器表现为 ctrlKey+wheel，Safari 为 gesture 事件）
// 或底部 ± 按钮；双指滚动走原生 overflow 平移；Esc / × / 点击遮罩关闭
let _mermaidLightbox = null;
let _mermaidZoomFrame = null;
let _mermaidLightboxCleanup = null;

function openMermaidLightbox(figure) {
  const svg = figure.querySelector("svg");
  if (!svg) return;
  closeMermaidLightbox();
  // 浮层下的原消息图也需要独立合成，否则更新遮罩上方内容会重绘底层大 SVG。
  figure.classList.add("mermaid-lightbox-source");

  const clone = svg.cloneNode(true);
  const naturalWidth = parseFloat(clone.style.maxWidth)
    || clone.viewBox?.baseVal?.width
    || clone.getBoundingClientRect().width
    || 800;
  const naturalHeight = parseFloat(clone.getAttribute("height"))
    || clone.viewBox?.baseVal?.height
    || naturalWidth * 0.6;

  const overlay = document.createElement("div");
  overlay.className = "mermaid-lightbox";
  const body = document.createElement("div");
  body.className = "mermaid-lightbox-body";
  // SVG 保持原始布局尺寸，仅用 transform 缩放；外层负责原生滚动范围，
  // 避免每个输入事件都重新布局整张 SVG（大型类图可有数千个子节点）。
  const stage = document.createElement("div");
  stage.className = "mermaid-lightbox-stage";
  stage.appendChild(clone);
  body.appendChild(stage);
  clone.style.maxWidth = "none";
  clone.style.width = `${naturalWidth}px`;
  clone.style.height = `${naturalHeight}px`;

  let zoom = 1; // 包含尚未绘制的输入，连续事件不会丢失增量
  let renderedZoom = 1;
  const ZOOM_MIN = 0.1;
  const ZOOM_MAX = 8;
  let zoomLabel = null;
  // 大图在缩放手势期间使用有像素上限的位图，停手后恢复原始 SVG。
  // 单纯 transform 仍会让浏览器反复遍历/绘制大型 SVG；预览不改变最终清晰度。
  let preview = null;
  let previewActive = false;
  let previewImage = null;
  let previewUrl = null;
  let previewTimer = null;
  let settleTimer = null;
  let closed = false;
  const svgDisplay = clone.style.display;
  const revokePreviewUrl = () => {
    if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  };
  const restoreVector = () => {
    settleTimer = null;
    if (!previewActive) return;
    clone.style.display = svgDisplay;
    preview.style.display = "none";
    previewActive = false;
  };
  const usePreview = () => {
    if (!preview) return;
    preview.style.transform = `scale(${renderedZoom})`;
    preview.style.display = "block";
    clone.style.display = "none";
    previewActive = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(restoreVector, 180);
  };
  const preparePreview = () => {
    previewTimer = null;
    // 小图沿用矢量绘制；不支持快照或快照失败时也继续正常缩放。
    if (closed || !URL.createObjectURL || clone.querySelectorAll("*").length < 500) return;
    try {
      const snapshot = clone.cloneNode(true);
      snapshot.style.transform = "none";
      snapshot.style.display = svgDisplay;
      previewUrl = URL.createObjectURL(new Blob(
        [new XMLSerializer().serializeToString(snapshot)], { type: "image/svg+xml" },
      ));
      const image = new Image();
      previewImage = image;
      image.onload = () => {
        image.onload = image.onerror = null;
        previewImage = null;
        revokePreviewUrl();
        if (closed) return;
        try {
          // 最多 400 万像素、单边 8192px，避免巨大类图分配整图高分辨率纹理。
          const ratio = Math.min(window.devicePixelRatio || 1,
            Math.sqrt(4000000 / (naturalWidth * naturalHeight)),
            8192 / Math.max(naturalWidth, naturalHeight));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(naturalWidth * ratio));
          canvas.height = Math.max(1, Math.floor(naturalHeight * ratio));
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          canvas.className = "mermaid-lightbox-preview";
          canvas.setAttribute("aria-hidden", "true");
          canvas.style.width = `${naturalWidth}px`;
          canvas.style.height = `${naturalHeight}px`;
          canvas.style.display = "none";
          stage.appendChild(canvas);
          preview = canvas;
        } catch {
          // 图像解码/绘制受限时保留 SVG，不影响关闭或后续缩放。
        }
      };
      image.onerror = () => {
        image.onload = image.onerror = null;
        previewImage = null;
        revokePreviewUrl();
      };
      image.src = previewUrl;
    } catch {
      revokePreviewUrl();
    }
  };
  _mermaidLightboxCleanup = () => {
    closed = true;
    figure.classList.remove("mermaid-lightbox-source");
    clearTimeout(previewTimer);
    clearTimeout(settleTimer);
    if (previewImage) {
      previewImage.onload = previewImage.onerror = null;
      previewImage.src = "";
      previewImage = null;
    }
    revokePreviewUrl();
    if (preview) preview.width = preview.height = 0;
  };
  const graphicRect = () => (previewActive ? preview : clone).getBoundingClientRect();
  const applyZoom = () => {
    stage.style.width = `${naturalWidth * zoom}px`;
    stage.style.height = `${naturalHeight * zoom}px`;
    clone.style.transform = `scale(${zoom})`;
    if (preview) preview.style.transform = `scale(${zoom})`;
    if (zoomLabel) zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    renderedZoom = zoom;
  };
  // 连续缩放固定图内锚点，避免滚动取整误差累计。每帧按实际位置补偿，
  // 同时兼容容器 padding、小图居中和滚动边界；平移或指针变化后重新测量。
  let zoomAnchor = null;
  let pendingAnchorPoint = null;
  const renderZoom = () => {
    _mermaidZoomFrame = null;
    if (zoom === renderedZoom) return;
    usePreview();
    const rect = body.getBoundingClientRect();
    const ax = pendingAnchorPoint ? pendingAnchorPoint.x : rect.left + rect.width / 2;
    const ay = pendingAnchorPoint ? pendingAnchorPoint.y : rect.top + rect.height / 2;
    if (!zoomAnchor || zoomAnchor.clientX !== ax || zoomAnchor.clientY !== ay) {
      const before = graphicRect();
      zoomAnchor = {
        clientX: ax,
        clientY: ay,
        relX: before.width > 0 ? Math.min(1, Math.max(0, (ax - before.left) / before.width)) : 0.5,
        relY: before.height > 0 ? Math.min(1, Math.max(0, (ay - before.top) / before.height)) : 0.5,
      };
    }
    applyZoom();
    const after = graphicRect();
    body.scrollLeft += (after.left + zoomAnchor.relX * after.width) - ax;
    body.scrollTop += (after.top + zoomAnchor.relY * after.height) - ay;
  };
  const setZoom = (next, anchorPoint = null) => {
    if (!Number.isFinite(next)) return;
    zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    pendingAnchorPoint = anchorPoint;
    if (_mermaidZoomFrame === null && zoom !== renderedZoom) {
      _mermaidZoomFrame = requestAnimationFrame(renderZoom);
    }
  };

  const mkBtn = (text, title, onClick, className = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = text;
    btn.title = title;
    if (className) btn.className = className;
    btn.addEventListener("click", onClick);
    return btn;
  };
  zoomLabel = mkBtn("100%", "重置为 100%", () => setZoom(1), "mermaid-zoom-label");
  const controls = document.createElement("div");
  controls.className = "mermaid-lightbox-controls";
  controls.append(
    mkBtn("−", "缩小", () => setZoom(zoom / 1.2)),
    zoomLabel,
    mkBtn("+", "放大", () => setZoom(zoom * 1.2)),
  );

  const closeBtn = mkBtn("×", "关闭", () => closeMermaidLightbox(), "mermaid-lightbox-close");
  overlay.appendChild(body);
  overlay.appendChild(controls);
  overlay.appendChild(closeBtn);

  // 只有点遮罩本体才关闭：点图形、缩放按钮不关闭
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeMermaidLightbox();
  });
  // 触控板捏合 → ctrlKey+wheel，以指针位置为锚点缩放；
  // 普通双指滚动不拦截，留给原生平移；deltaY 为 0 的横向滚动不是缩放，不拦截
  overlay.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) {
      zoomAnchor = null; // 平移手势：正在看的内容变了，重新测量锚点
      return;
    }
    if (e.deltaY === 0) return;
    e.preventDefault();
    // 按实际增量连续缩放，小幅捏合不会再强制跳变 8%；统一滚轮的单位。
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? body.clientHeight : 1;
    const delta = Math.max(-600, Math.min(600, e.deltaY * unit));
    setZoom(zoom * Math.exp(-delta * 0.002), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  // 按下拖动（鼠标/触摸平移）同样重置锚点
  body.addEventListener("pointerdown", () => { zoomAnchor = null; });
  // Safari 的捏合走专有 gesture 事件；新一轮捏合重置锚点
  let gestureBaseZoom = 1;
  overlay.addEventListener("gesturestart", (e) => {
    e.preventDefault();
    gestureBaseZoom = zoom;
    zoomAnchor = null;
  });
  overlay.addEventListener("gesturechange", (e) => {
    e.preventDefault();
    setZoom(gestureBaseZoom * e.scale);
  });

  document.addEventListener("keydown", onMermaidLightboxKeydown);
  applyZoom();
  document.body.appendChild(overlay);
  _mermaidLightbox = overlay;
  previewTimer = setTimeout(preparePreview, 0);
}

function closeMermaidLightbox() {
  if (!_mermaidLightbox) return;
  if (_mermaidZoomFrame !== null) {
    cancelAnimationFrame(_mermaidZoomFrame);
    _mermaidZoomFrame = null;
  }
  _mermaidLightboxCleanup?.();
  _mermaidLightboxCleanup = null;
  _mermaidLightbox.remove();
  _mermaidLightbox = null;
  document.removeEventListener("keydown", onMermaidLightboxKeydown);
}

function onMermaidLightboxKeydown(e) {
  if (e.key === "Escape") closeMermaidLightbox();
}

function initProfiles() {
  // Profiles are now managed server-side via role system
  state.profiles = {};
}

function getDisplayName(character) {
  return character;
}

function getAvatar(character, fallback = "") {
  const displayName = getDisplayName(character);
  const derived = deriveAvatarFromName(displayName);
  return derived || fallback || character?.[0] || "?";
}


function buildSystemNoticeHtml() {
  const memberNames = getSessionMemberNames();
  if (memberNames.length === 0) return "暂无角色，请在右侧栏邀请角色加入会话";
  return "输入 " + memberNames.map(name => {
    const cli = state.characters[name]?.cli || "";
    return `<code>@${escapeHtml(name)}</code> 调用 ${cli}`;
  }).join("，");
}

function renderStaticCharacterTexts() {
  renderSessionMeta();
  const noticeEl = $("#system-notice");
  if (noticeEl) noticeEl.innerHTML = buildSystemNoticeHtml();
}

async function refreshSettingsSkills() {
  // 只刷新 Skill 内容，不改动当前页签，避免旧请求把已切到「外观」的设置框切回
  await loadSkillsOverview();
  await loadSkillTraces();
}

function setupSettings() {
  $settingsBtn.addEventListener("click", () => {
    renderSettingsForm();
    setSettingsTab(state.settingsTab || "roles");
    hideSettingsError();
    $settingsModal.classList.remove("hidden");
    refreshSettingsSkills();
  });

  $settingsCancelBtn.addEventListener("click", () => {
    hideSettingsError();
    $settingsModal.classList.add("hidden");
  });

  $settingsModal.addEventListener("click", (e) => {
    if (e.target?.dataset?.close === "1") {
      hideSettingsError();
      $settingsModal.classList.add("hidden");
    }
  });

  document.querySelectorAll(".settings-tab[data-settings-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTab = btn.dataset.settingsTab || "roles";
      // 先更新页签界面，再按需异步刷新 Skill 内容
      setSettingsTab(nextTab);
      hideSettingsError();
      if (nextTab === "skills") refreshSettingsSkills();
    });
  });

  $settingsSaveBtn.addEventListener("click", async () => {
    if (state.settingsTab !== "roles") return;

    const rows = $settingsForm.querySelectorAll(".setting-row[data-role-id]");
    const nameMap = new Map();
    const updates = [];

    for (const row of rows) {
      const roleId = row.getAttribute("data-role-id");
      const name = row.querySelector(".name-input")?.value?.trim();
      const model = row.querySelector(".model-input")?.value?.trim() || "";
      const ctxK = Number(row.querySelector(".ctx-input")?.value);
      if (!roleId || !name) continue;

      const key = name.toLocaleLowerCase();
      if (!nameMap.has(key)) nameMap.set(key, []);
      nameMap.get(key).push(roleId);
      updates.push({ roleId, name, model, contextWindow: Number.isFinite(ctxK) && ctxK > 0 ? Math.round(ctxK * 1024) : undefined });
    }

    for (const [key, ids] of nameMap.entries()) {
      if (ids.length > 1) {
        showSettingsError(`角色名重复：${key}。请给每个角色设置不同名称。`);
        return;
      }
    }

    hideSettingsError();

    for (const { roleId, name, model, contextWindow } of updates) {
      try {
        const res = await fetch(`/api/roles/${roleId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, model, ...(contextWindow !== undefined ? { contextWindow } : {}) }),
        });
        if (!res.ok) {
          const data = await res.json();
          showSettingsError(data.error || "更新失败");
          return;
        }
      } catch (err) {
        showSettingsError(`更新失败: ${err.message}`);
        return;
      }
    }

    await loadCharacters();
    await loadSessionMembers();
    renderStaticCharacterTexts();
    renderCharStatuses();
    setupMentionHints();
    renderStats();
    renderSettingsForm();
    $settingsModal.classList.add("hidden");
  });
}

function setSettingsTab(tab) {
  const normalizedTab = tab === "skills" || tab === "appearance" ? tab : "roles";
  state.settingsTab = normalizedTab;
  document.querySelectorAll(".settings-tab[data-settings-tab]").forEach((btn) => {
    const isActive = btn.dataset.settingsTab === normalizedTab;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", isActive ? "true" : "false");
  });

  const isRolesTab = normalizedTab === "roles";
  const isSkillsTab = normalizedTab === "skills";
  const isAppearanceTab = normalizedTab === "appearance";
  const tabCopy = {
    roles: {
      title: "角色管理",
      subtitle: "管理角色名称、模型配置。可归档、恢复和新增角色。",
    },
    skills: {
      title: "SKILL 面板",
      subtitle: "查看最近命中的 Skill 和当前已加载的 Skill 绑定关系。",
    },
    appearance: {
      title: "外观",
      subtitle: "选择界面主题，更改会立即生效并保存在当前浏览器中。",
    },
  }[normalizedTab];

  if ($settingsTitle) {
    $settingsTitle.textContent = tabCopy.title;
  }
  if ($settingsSubtitle) {
    $settingsSubtitle.textContent = tabCopy.subtitle;
  }
  if ($settingsForm) {
    $settingsForm.style.display = isRolesTab ? "grid" : "none";
    $settingsForm.classList.toggle("hidden", !isRolesTab);
  }
  if ($settingsSkillsPanel) {
    $settingsSkillsPanel.style.display = isSkillsTab ? "grid" : "none";
    $settingsSkillsPanel.classList.toggle("hidden", !isSkillsTab);
  }
  if ($settingsAppearancePanel) {
    $settingsAppearancePanel.style.display = isAppearanceTab ? "grid" : "none";
    $settingsAppearancePanel.classList.toggle("hidden", !isAppearanceTab);
  }
  if ($settingsSaveBtn) {
    $settingsSaveBtn.style.display = isRolesTab ? "inline-flex" : "none";
    $settingsSaveBtn.classList.toggle("hidden", !isRolesTab);
  }
}

function renderSettingsForm() {
  $settingsForm.innerHTML = "";
  // 表头
  const header = document.createElement("div");
  header.className = "setting-row";
  header.style.cssText = "font-size:12px;color:var(--text-light);font-weight:500;";
  header.innerHTML = `<div>CLI</div><div>角色名</div><div>模型</div><div>上下文(k)</div><div></div>`;
  $settingsForm.appendChild(header);

  const allRoles = Object.entries(state.characters).map(([name, cfg]) => ({
    id: cfg.id, name, cli: cfg.cli, model: cfg.model || "", archived: cfg.archived || false,
    contextWindow: cfg.contextWindow || 262144,
  }));

  for (const role of allRoles) {
    const row = document.createElement("div");
    row.className = `setting-row${role.archived ? " archived" : ""}`;
    row.setAttribute("data-role-id", role.id);
    row.innerHTML = `
      <div class="setting-cli">${role.cli}</div>
      <input class="name-input" type="text" value="${escapeHtml(role.name)}" placeholder="角色名" ${role.archived ? "disabled" : ""}>
      <input class="model-input" type="text" value="${escapeHtml(role.model)}" placeholder="模型" ${role.archived ? "disabled" : ""}>
      <input class="ctx-input" type="number" min="1" step="1" value="${Math.round((role.contextWindow || 262144) / 1024)}" title="最大上下文长度（k tokens）" ${role.archived ? "disabled" : ""}>
      <div class="setting-actions">
        ${role.archived
          ? `<button class="btn-restore" data-role-id="${role.id}" title="恢复">恢复</button>`
          : `<button class="btn-archive" data-role-id="${role.id}" title="归档">归档</button>`
        }
      </div>
    `;
    $settingsForm.appendChild(row);
  }

  // 归档/恢复按钮事件
  $settingsForm.querySelectorAll(".btn-archive").forEach(btn => {
    btn.addEventListener("click", async () => {
      await fetch(`/api/roles/${btn.dataset.roleId}/archive`, { method: "POST" });
      await loadCharacters();
      await loadSessionMembers();
      renderSettingsForm();
      renderCharStatuses();
      setupMentionHints();
      renderStaticCharacterTexts();
    });
  });
  $settingsForm.querySelectorAll(".btn-restore").forEach(btn => {
    btn.addEventListener("click", async () => {
      await fetch(`/api/roles/${btn.dataset.roleId}/restore`, { method: "POST" });
      await loadCharacters();
      await loadSessionMembers();
      renderSettingsForm();
      renderCharStatuses();
      setupMentionHints();
      renderStaticCharacterTexts();
    });
  });

  // 新增角色按钮
  const addBtn = document.createElement("button");
  addBtn.className = "btn-add-role";
  addBtn.textContent = "+ 新增角色";
  addBtn.addEventListener("click", () => showCreateRoleModal());
  $settingsForm.appendChild(addBtn);
}

function showCreateRoleModal() {
  const modal = document.createElement("div");
  modal.className = "modal";
  modal.id = "create-role-modal";
  modal.innerHTML = `
    <div class="modal-backdrop" data-close="1"></div>
    <div class="modal-panel">
      <h3>新增角色</h3>
      <div class="create-role-form">
        <label>角色名 <input type="text" id="new-role-name" placeholder="例如: 小助手"></label>
        <label>CLI <select id="new-role-cli">
          <option value="claude">claude</option>
          <option value="trae">trae</option>
          <option value="codex">codex</option>
          <option value="qodercn">qodercn</option>
          <option value="qwen">qwen</option>
          <option value="dsh">dsh</option>
          <option value="kimi">kimi</option>
        </select></label>
        <label>模型 <input type="text" id="new-role-model" placeholder="可选"></label>
        <div id="create-role-error" class="settings-error hidden"></div>
      </div>
      <div class="modal-actions">
        <button class="btn-secondary" id="create-role-cancel">取消</button>
        <button class="btn-primary" id="create-role-submit">创建</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  modal.querySelector("[data-close]").addEventListener("click", () => modal.remove());
  modal.querySelector("#create-role-cancel").addEventListener("click", () => modal.remove());
  modal.querySelector("#create-role-submit").addEventListener("click", async () => {
    const name = modal.querySelector("#new-role-name").value.trim();
    const cli = modal.querySelector("#new-role-cli").value;
    const model = modal.querySelector("#new-role-model").value.trim();
    const errEl = modal.querySelector("#create-role-error");

    if (!name) {
      errEl.textContent = "角色名不能为空";
      errEl.classList.remove("hidden");
      return;
    }

    try {
      const res = await fetch("/api/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, cli, model }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "创建失败");
      }

      modal.remove();
      await loadCharacters();
      renderSettingsForm();
      renderCharStatuses();
      setupMentionHints();
      renderStaticCharacterTexts();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });
}

function deriveAvatarFromName(name) {
  const text = String(name || "").trim();
  if (!text) return "";
  const firstChinese = text.match(/[\u3400-\u9FFF]/);
  if (firstChinese) return firstChinese[0];
  const firstVisible = [...text].find((ch) => /\S/.test(ch));
  return firstVisible || "";
}

function showSettingsError(text) {
  if (!$settingsError) return;
  $settingsError.textContent = text;
  $settingsError.classList.remove("hidden");
}

function hideSettingsError() {
  if (!$settingsError) return;
  $settingsError.textContent = "";
  $settingsError.classList.add("hidden");
}



function getCharClass(character) {
  const cli = state.characters[character]?.cli;
  if (cli === "trae") return "qijige";
  if (cli === "codex") return "yyf";
  if (cli === "qodercn") return "qodercn";
  if (cli === "qwen") return "qwen";
  if (cli === "dsh") return "dsh";
  if (cli === "kimi") return "kimi";
  return "faker";
}

function scrollToBottom() {
  if (!$chatContainer) return;
  $chatContainer.scrollTop = $chatContainer.scrollHeight;
}

function setupChatScroll() {
  if (!$chatContainer || !$jumpToLatestBtn) return;
  $chatContainer.addEventListener("scroll", () => {
    if (isNearBottom()) clearUnreadIndicator();
  });
  $jumpToLatestBtn.addEventListener("click", () => {
    scrollToBottom();
    clearUnreadIndicator();
  });
}

function handlePostAppend({ shouldAutoScroll = true, force = false } = {}) {
  if (state.isLoadingHistory) return;
  if (force || shouldAutoScroll) {
    scrollToBottom();
    clearUnreadIndicator();
    return;
  }
  increaseUnreadIndicator();
}

function shouldAutoScrollOnAppend() {
  return isNearBottom(BOTTOM_THRESHOLD_PX);
}

function isNearBottom(threshold = BOTTOM_THRESHOLD_PX) {
  if (!$chatContainer) return true;
  const distance = $chatContainer.scrollHeight - $chatContainer.scrollTop - $chatContainer.clientHeight;
  return distance <= threshold;
}

function increaseUnreadIndicator() {
  if (!$jumpToLatestBtn) return;
  state.unreadCount += 1;
  $jumpToLatestBtn.textContent = state.unreadCount > 1 ? `${state.unreadCount} 条新消息` : "有新消息";
  $jumpToLatestBtn.classList.add("show");
}

function clearUnreadIndicator() {
  if (!$jumpToLatestBtn) return;
  state.unreadCount = 0;
  $jumpToLatestBtn.classList.remove("show");
}

function formatTimeShort(ts) {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

// ── 启动 ──────────────────────────────────────────────────
init();
