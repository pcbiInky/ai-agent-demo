const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { invoke, initMcpRegistrations, cleanupMcpRegistrations } = require("./invoke");
const { getRoleCardMetrics } = require("./lib/role-metrics");
const { mergeQodercnContextMetrics } = require("./lib/qodercn-metrics");
const roleStore = require("./role-system/roles");
const sessionStore = require("./role-system/sessions");
const { ensureRoleSystemInitialized } = require("./role-system/migrations");
const {
  loadSkills,
  printSkillStartupLog,
  getSkillConfig,
  getAllSkills,
  getSkillDetailById,
  buildSkillTypeInjection,
} = require("./skill-loader");
const { resolveRequestSkills } = require("./skill-router");
const { createAccessGate, resolveAccessToken, resolveInternalHost } = require("./lib/access-gate");
const {
  resolveWorkspaceRoots,
  createWorkspaceDirectoriesHandler,
  isWithinRoot,
} = require("./lib/workspace-browser");
const { createMissionWorkflow } = require("./lib/mission-workflow");
const { registerMissionRoutes, missionPrompt, missionDiscussionPrompt } = require("./lib/mission-routes");
const deepseekWebSearch = require("./lib/deepseek-web-search");

const app = express();
// 工作目录浏览器使用平台默认根目录，WORKSPACE_BROWSER_ROOTS 可覆盖该默认值
const WORKSPACE_BROWSER_ROOTS = resolveWorkspaceRoots({
  envRoots: process.env.WORKSPACE_BROWSER_ROOTS,
  cwd: process.cwd(),
});
const PORT = process.env.PORT ?? 3000;
// 默认只监听回环；显式设置非回环 HOST 即对外暴露，此时 /api/sessions、/api/history、
// /api/events 与 chat-logs 中的完整文件快照都会对同网段可见，因此统一由 ACCESS_TOKEN
// 门禁保护。门禁不看请求来源地址：绑定回环 + 本机 TLS 反代对外发布同样需要令牌，
// 显式配置 ACCESS_TOKEN 即启用（即使 HOST 仍是 127.0.0.1）
const HOST = process.env.HOST ?? "127.0.0.1";
const access = resolveAccessToken({
  host: HOST,
  envToken: process.env.ACCESS_TOKEN,
  envInternalToken: process.env.PERMISSION_INTERNAL_TOKEN,
  allowedHosts: process.env.ALLOWED_HOSTS,
});
// 门禁启用时本机 permission-server / MCP 回报也要凭证：把内部令牌交给子进程，
// 它只在 /api/permission-request、/api/permission-response、/api/tool-result、
// /api/mcp-send-message、/api/web-search 和 /api/missions/mcp 上有效，读不到会话历史与文件快照
if (access.enabled && access.internalToken) {
  process.env.PERMISSION_INTERNAL_TOKEN = access.internalToken;
}
// 子进程回报时要连实际监听的地址：绑定具体网卡或 ::1 时 127.0.0.1 连不上
process.env.PERMISSION_SERVER_HOST = process.env.PERMISSION_SERVER_HOST || resolveInternalHost(HOST);
// 搜索凭据默认值：未显式配置 DEEPSEEK_API_KEY / DEEPSEEK_SEARCH_CREDENTIALS_FILE 时，
// 回落到本机 dsh 已保存的凭据文件（仅文件存在时生效；不存在则仍走"未配置凭据"报错路径）
const DEFAULT_DSH_CREDENTIALS_FILE = path.join(os.homedir(), ".dsh", ".credentials.yaml");
if (!process.env.DEEPSEEK_API_KEY && !process.env.DEEPSEEK_SEARCH_CREDENTIALS_FILE && fs.existsSync(DEFAULT_DSH_CREDENTIALS_FILE)) {
  process.env.DEEPSEEK_SEARCH_CREDENTIALS_FILE = DEFAULT_DSH_CREDENTIALS_FILE;
  console.log(`[web-search] 使用默认搜索凭据文件: ${DEFAULT_DSH_CREDENTIALS_FILE}`);
}
const LOG_DIR = path.join(__dirname, "chat-logs");

// ── 角色系统初始化 ────────────────────────────────────────
const legacyNameMap = ensureRoleSystemInitialized();

/**
 * 获取所有活跃角色（未归档），返回 { name -> { cli, avatar, id } } 格式
 * 兼容旧代码中 CHARACTERS 的用法
 */
function getActiveRoles() {
  const roles = roleStore.listRoles();
  const result = {};
  for (const role of roles) {
    result[role.name] = { cli: role.cli, avatar: role.avatar, id: role.id };
  }
  return result;
}

/**
 * 获取所有角色（含归档），同样格式
 */
function getAllRoles() {
  const roles = roleStore.listRoles({ includeArchived: true });
  const result = {};
  for (const role of roles) {
    result[role.name] = { cli: role.cli, avatar: role.avatar, id: role.id, archived: role.archived };
  }
  return result;
}

/**
 * 按角色名查找角色配置（兼容旧消息中的 character 字段）
 */
function normalizeWorkingDirectory(input) {
  if (typeof input !== "string") return "";
  const trimmed = input.trim();
  if (!trimmed) return "";
  // 先按原值解析，保留合法的首尾空格目录名；原值不可用时再回落到去空白后的手输路径
  const candidates = [input];
  if (input !== trimmed) candidates.push(trimmed);
  let firstError = null;
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      if (!firstError) firstError = new Error("工作目录不存在");
      continue;
    }
    if (!stat.isDirectory()) {
      if (!firstError) firstError = new Error("工作目录必须是目录");
      continue;
    }
    return resolved;
  }
  throw firstError || new Error("工作目录不存在");
}

function getRoleConfig(characterName) {
  const role = roleStore.getRoleByName(characterName) || roleStore.getRoleByAlias(characterName);
  if (role) {
    return {
      cli: role.cli,
      avatar: role.avatar,
      id: role.id,
      name: role.name,
      model: role.model,
      aliases: role.aliases || [],
    };
  }

  const roleId = legacyNameMap[characterName];
  if (roleId) {
    const legacyRole = roleStore.getRoleById(roleId);
    if (legacyRole) {
      return {
        cli: legacyRole.cli,
        avatar: legacyRole.avatar,
        id: legacyRole.id,
        name: legacyRole.name,
        model: legacyRole.model,
        aliases: legacyRole.aliases || [],
      };
    }
  }

  return null;
}

function getSessionMentionableRoles(sessionId, { excludeCharacter = null } = {}) {
  const memberIds = sessionStore.getSessionMembers(sessionId);
  const excludedRoleId = excludeCharacter ? getRoleConfig(excludeCharacter)?.id : null;

  return memberIds
    .map((id) => roleStore.getRoleById(id))
    .filter((role) => role && !role.archived)
    .filter((role) => role.id !== excludedRoleId);
}

function getSessionMentionableNames(sessionId, options) {
  return getSessionMentionableRoles(sessionId, options).map((role) => role.name);
}

function isMentionAllowedInSession(sessionId, characterName, { excludeCharacter = null } = {}) {
  return getSessionMentionableNames(sessionId, { excludeCharacter }).includes(characterName);
}

// ── AI 互@ 链式调用限制 ──────────────────────────────────
const MAX_AI_CHAIN_CALLS = 5;  // 每轮用户消息最多触发的 AI→AI 交互次数
const MAX_DEPTH = 2;           // 最大唤醒深度（depth=0: 用户@, depth=1: AI@, depth=2: 被AI@的回复，不能再@）
// 所有 CLI 统一走 MCP SendMessage 发消息（不再支持非 MCP fallback 的旧路径）

// ── 状态管理 ──────────────────────────────────────────────
// browserSessionId:roleId -> Promise 链（串行队列）
const invokeQueues = new Map();
// browserSessionId -> Set<Response>（SSE 客户端）
const sseClients = new Map();
// requestId -> { resolve, timer, data }（等待用户审批的权限请求）
const pendingPermissions = new Map();
// requestId -> { behavior, message, ts }（近期已决审批，供重复提交时返回权威结果）
const recentlyResolvedPermissions = new Map();
const RESOLVED_PERMISSION_RETENTION_MS = 10 * 60_000;

function rememberResolvedPermission(requestId, behavior, message) {
  const now = Date.now();
  for (const [id, rec] of recentlyResolvedPermissions) {
    if (now - rec.ts > RESOLVED_PERMISSION_RETENTION_MS) recentlyResolvedPermissions.delete(id);
  }
  recentlyResolvedPermissions.set(requestId, { behavior, message, ts: now });
}

// 读取时同样校验过期：无新决策触发清理时，超期记录不得再作为权威结果返回
function getResolvedPermission(requestId) {
  const rec = recentlyResolvedPermissions.get(requestId);
  if (!rec) return null;
  if (Date.now() - rec.ts > RESOLVED_PERMISSION_RETENTION_MS) {
    recentlyResolvedPermissions.delete(requestId);
    return null;
  }
  return rec;
}
// browserSessionId:character -> { messageId, timestamp }（关联权限卡片并恢复执行位置）
const activeThinking = new Map();
// sessionId:thinkingRecordId -> 累积中的 thinking 日志；SSE 即时推送，磁盘按窗口节流写入
const pendingThinkingLogs = new Map();
const THINKING_LOG_FLUSH_MS = 400;
// browserSessionId -> { seq, journal }（近期 SSE 事件，供刷新/断线后按序号续订）
const sseStreams = new Map();
const SSE_JOURNAL_LIMIT = 200;
// requestId -> { browserSessionId, character, toolName, replyToMessageId, expireAt }（已批准的权限请求，一次性消费）
const approvedRequests = new Map();
// browserSessionId:roleId -> AbortController（当前 invoke 的提前终止控制器）
const invokeAbortControllers = new Map();
// browserSessionId:character -> number（该角色在当前会话通过 MCP SendMessage 成功发消息次数）
const mcpSendCounts = new Map();
// browserSessionId:character -> { depth, threadId, lineage }
// 当前 invoke 的链路上下文：所在线程、当前深度，以及从主线到当前节点的角色路径
const invokeChainCallers = new Map();
// browserSessionId:character -> Mission 讨论上下文（仅讨论 invoke 执行期间存在）
const invokeDiscussionContexts = new Map();
// browserSessionId:character（当前 invoke 是否已成功使用过一次 SendMessage）
const invokeSendGuards = new Set();
// sessionId:parentCharacter -> queued child return events waiting to re-invoke parent
const parentReturnQueues = new Map();
// sessionId:parentCharacter -> active drain promise
const parentReturnProcessors = new Map();
// browserSessionId:roleId -> 角色运行时指标（内存缓存）
const roleRuntimeMetrics = new Map();
// browserSessionId:roleId -> 线程指标变更计数，用于丢弃异步刷新得到的旧线程指标
const roleRuntimeMetricsVersions = new Map();
// sessionId -> 最近的 Skill 路由命中记录
const recentSkillTraces = new Map();
const MAX_SKILL_TRACE_PER_SESSION = 20;

const { isSafeBashCommand, shouldAutoAllowPermission } = require("./safe-command");

// ── 聊天室成员追踪（委托到 sessionStore）──────────────────
function addSessionMember(sessionId, character) {
  const role = getRoleConfig(character);
  if (role) {
    sessionStore.inviteToSession(sessionId, role.id);
  }
}

function isSessionMember(sessionId, character) {
  const role = getRoleConfig(character);
  if (!role) return false;
  const members = sessionStore.getSessionMembers(sessionId);
  return members.includes(role.id);
}

function getMcpSendCount(sessionId, character) {
  return mcpSendCounts.get(`${sessionId}:${character}`) || 0;
}

function markMcpSend(sessionId, character) {
  const key = `${sessionId}:${character}`;
  const next = getMcpSendCount(sessionId, character) + 1;
  mcpSendCounts.set(key, next);
  return next;
}

function getInvokeSendGuardKey(sessionId, character) {
  return `${sessionId}:${character}`;
}

function resetInvokeSendGuard(sessionId, character) {
  invokeSendGuards.delete(getInvokeSendGuardKey(sessionId, character));
}

function consumeInvokeSendQuota(sessionId, character) {
  const key = getInvokeSendGuardKey(sessionId, character);
  if (invokeSendGuards.has(key)) return false;
  invokeSendGuards.add(key);
  return true;
}

function releaseInvokeSendQuota(sessionId, character) {
  invokeSendGuards.delete(getInvokeSendGuardKey(sessionId, character));
}

function getActiveThinkingKey(sessionId, character) {
  return `${sessionId}:${character}`;
}

function setActiveThinking(sessionId, character, messageId, threadId = null) {
  if (!messageId) return;
  const active = { messageId, timestamp: Date.now() };
  activeThinking.set(getActiveThinkingKey(sessionId, character), active);
  emitSSE(sessionId, "thinking", {
    character,
    ...active,
    ...(threadId && { threadId }),
  });
}

function clearActiveThinking(sessionId, character, messageId = null) {
  const key = getActiveThinkingKey(sessionId, character);
  if (messageId && activeThinking.get(key)?.messageId !== messageId) return;
  activeThinking.delete(key);
}

// ── 审批记录管理（一次性消费 + TTL）────────────────────────
const APPROVAL_TTL_MS = 30_000; // 30 秒过期

function normalizePermissionToolName(toolName) {
  return String(toolName || "").replace(/^mcp__permission__/i, "");
}

function storeApproval(requestId, browserSessionId, character, toolName, replyToMessageId, input) {
  const normalizedToolName = normalizePermissionToolName(toolName);
  approvedRequests.set(requestId, {
    browserSessionId,
    character,
    toolName: normalizedToolName,
    replyToMessageId,
    // WebSearch 额外绑定规范化 query：/api/web-search 执行前必须一致，
    // 避免用户批准 A 之后实际搜索 B
    ...(normalizedToolName === "WebSearch" ? { query: deepseekWebSearch.normalizeQuery(input?.query) } : {}),
    expireAt: Date.now() + APPROVAL_TTL_MS,
  });
  // 自动清理过期记录
  setTimeout(() => approvedRequests.delete(requestId), APPROVAL_TTL_MS);
}

// ── 编辑类工具执行结果关联（/api/tool-result 用，独立于短 TTL 的 approvedRequests）──
const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);
const toolResultCorrelations = new Map();
const TOOL_RESULT_CORRELATION_TTL_MS = 2 * 60 * 60 * 1000;
// 执行完成顺序的服务端单调序号（初值取时钟，进程重启后仍单调），
// 前端按它排序再做快照连续性校验，避免并发编辑时实时与历史净 Diff 不一致
let executionSeqCounter = Date.now();

function nextExecutionSeq() {
  executionSeqCounter += 1;
  return executionSeqCounter;
}

function registerToolResultCorrelation(requestId, { browserSessionId, character, toolName, messageId }) {
  if (!FILE_EDIT_TOOLS.has(toolName)) return;
  toolResultCorrelations.set(requestId, { browserSessionId, character, toolName, messageId, createdAt: Date.now() });
  const timer = setTimeout(() => toolResultCorrelations.delete(requestId), TOOL_RESULT_CORRELATION_TTL_MS);
  timer.unref?.();
}

function buildPermissionLogEntry({
  requestId,
  character,
  toolName,
  input,
  timestamp,
  messageId,
  status = "pending",
  resolutionMessage,
}) {
  return {
    id: requestId,
    role: "permission",
    requestId,
    character: character || "unknown",
    toolName,
    input,
    timestamp: timestamp || Date.now(),
    messageId: messageId || null,
    status,
    ...(resolutionMessage ? { resolutionMessage } : {}),
  };
}

function appendPermissionToLog(sessionId, payload) {
  appendToLog(sessionId, buildPermissionLogEntry(payload));
}

function getThinkingLogKey(sessionId, recordId) {
  return `${sessionId}:${recordId}`;
}

function scheduleThinkingLogFlush(key) {
  const pending = pendingThinkingLogs.get(key);
  if (!pending || pending.timer) return;
  const retryDelay = THINKING_LOG_FLUSH_MS * Math.min(4, 2 ** pending.retryCount);
  pending.timer = setTimeout(() => flushThinkingToLog(key), retryDelay);
  pending.timer.unref?.();
}

function appendThinkingToLog(sessionId, payload) {
  const { id, character, messageId, threadId, text, delta = false, timestamp } = payload;
  if (!id || !messageId || typeof text !== "string" || !text.trim()) return;

  const key = getThinkingLogKey(sessionId, id);
  let pending = pendingThinkingLogs.get(key);
  if (!pending) {
    pending = {
      sessionId,
      id,
      character,
      messageId,
      threadId,
      timestamp: timestamp || Date.now(),
      text: "",
      dirty: false,
      finalRequested: false,
      retryCount: 0,
      timer: null,
    };
    pendingThinkingLogs.set(key, pending);
  }

  const separator = pending.text && !delta ? "\n\n" : "";
  pending.text += separator + text;
  pending.dirty = true;
  pending.retryCount = 0;
  scheduleThinkingLogFlush(key);
}

function flushThinkingToLog(key, { final = false } = {}) {
  const pending = pendingThinkingLogs.get(key);
  if (!pending) return;

  if (final) pending.finalRequested = true;
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  if (!pending.dirty) {
    if (pending.finalRequested) pendingThinkingLogs.delete(key);
    return;
  }

  const filePath = path.join(LOG_DIR, `${pending.sessionId}.json`);
  try {
    const log = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    let record = log.messages.find((message) => message.id === pending.id);
    if (!record) {
      record = {
        id: pending.id,
        role: "thinking",
        character: pending.character,
        messageId: pending.messageId,
        text: "",
        timestamp: pending.timestamp,
        ...(pending.threadId && { threadId: pending.threadId }),
      };
      log.messages.push(record);
    }
    record.text = pending.text;
    fs.writeFileSync(filePath, JSON.stringify(log, null, 2));
    pending.dirty = false;
    pending.retryCount = 0;
  } catch (err) {
    pending.retryCount += 1;
    console.error(`[thinking-log] 写入失败，将保留缓冲重试: ${err?.message || err}`);
  }

  if (!pending.dirty && pending.finalRequested) {
    pendingThinkingLogs.delete(key);
  } else if (pending.dirty) {
    scheduleThinkingLogFlush(key);
  }
}

function flushPendingThinkingForSession(sessionId) {
  for (const [key, pending] of pendingThinkingLogs) {
    if (pending.sessionId === sessionId) flushThinkingToLog(key);
  }
}

function updatePermissionInLog(sessionId, requestId, updates) {
  updateMessageInLog(sessionId, requestId, updates);
}

function consumeApproval(requestId, requiredToolName) {
  const record = approvedRequests.get(requestId);
  if (!record) return null;
  if (record.expireAt < Date.now()) {
    approvedRequests.delete(requestId);
    return null;
  }
  if (record.toolName !== requiredToolName) return null;
  // 一次性消费
  approvedRequests.delete(requestId);
  return record;
}

// ── 中间件 ────────────────────────────────────────────────
// 门禁必须早于静态资源与路由：跨设备模式下页面、接口、SSE 一并受保护
app.use(createAccessGate(access));
// 编辑快照不再按 80KB 截断；只放宽执行结果回报的传输上限，其他接口仍用默认 100KB。
app.use("/api/tool-result", express.json({ limit: "100mb" }));
app.use("/api/missions/mcp", express.json({ limit: "512kb" }));
app.use("/api/missions/drafts", express.json({ limit: "512kb" }));
app.use("/api/missions", express.json({ limit: "512kb" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
// Markdown 使用同源浏览器资源，仅提供页面用到的文件。
const markdownAssets = {
  "marked.js": ["marked", "lib", "marked.umd.js"],
  "marked-highlight.js": ["marked-highlight", "lib", "index.umd.js"],
  "purify.js": ["dompurify", "dist", "purify.min.js"],
  "github-dark.css": ["@highlightjs", "cdn-assets", "styles", "github-dark.min.css"],
  "highlight.js": ["@highlightjs", "cdn-assets", "highlight.min.js"],
};
for (const [name, segments] of Object.entries(markdownAssets)) {
  const assetPath = path.join(__dirname, "node_modules", ...segments);
  app.get(`/vendor/${name}`, (_req, res) => res.sendFile(assetPath));
}
// Mermaid 前端库：只开放 dist 目录（浏览器按需 import ESM 主文件及其内部 chunks），
// 路由注册在门禁之后，不公开整个 node_modules
app.use("/vendor/mermaid", express.static(path.join(__dirname, "node_modules", "mermaid", "dist")));

// ── API: 工作目录浏览（只读，注册在访问门禁之后）──────────
app.get("/api/workspace/directories", createWorkspaceDirectoriesHandler({ roots: WORKSPACE_BROWSER_ROOTS }));

const missionWorkflow = process.getBuiltinModule?.("node:sqlite") && createMissionWorkflow({
  storage: process.env.MISSION_DB_PATH || path.join(__dirname, "role-system", "data", "missions.sqlite"),
  getRole: roleStore.getRoleById,
  resolveDirectory(value) {
    const directory = fs.realpathSync(normalizeWorkingDirectory(value));
    const allowed = WORKSPACE_BROWSER_ROOTS.some((root) => {
      try { return isWithinRoot(directory, fs.realpathSync(root.path)); } catch { return false; }
    });
    if (!allowed) throw new Error("目标代码目录超出可浏览范围");
    return directory;
  },
  openSession(mission) {
    const memberIds = [...new Set(Object.values(mission.roles))];
    const session = sessionStore.getOrCreateSession(mission.sessionId, memberIds, { workingDirectory: mission.repo.directory });
    if (!session.titleCustomized) {
      sessionStore.updateSessionMeta(mission.sessionId, { title: `Mission · ${mission.title} · ${mission.id.slice(0, 8)}` });
    }
    for (const roleId of memberIds) {
      if (!session.members[roleId]) sessionStore.inviteToSession(mission.sessionId, roleId);
    }
  },
  postEvent(sessionId, entry) {
    if (readLogMessages(sessionId).some((message) => message.id === entry.id)) return;
    if (entry.source === "discussion-error") {
      const message = {
        id: entry.id,
        role: "error",
        character: entry.character || entry.roleId,
        error: entry.error,
        replyTo: entry.replyTo || entry.messageId,
        timestamp: entry.timestamp,
        source: "mission-discussion",
      };
      appendToLog(sessionId, message);
      emitSSE(sessionId, "error", {
        character: message.character,
        messageId: message.replyTo,
        error: message.error,
        timestamp: message.timestamp,
      });
      return;
    }
    const human = entry.source === "human";
    const message = human
      ? { ...entry, role: "user", source: "human" }
      : { ...entry, role: "user", source: "mission", text: "Mission · " + entry.text };
    appendToLog(sessionId, message);
    emitSSE(sessionId, "mission-message", message);
  },
  runRole(task) {
    return new Promise((resolve, reject) => {
      const prompt = missionPrompt(task.context);
      const name = task.role.name;
      enqueueInvoke(task.sessionId, task.role.cli, prompt, name, resolve, reject, {
        missionRun: { id: task.runId, tree: task.tree, cwd: task.cwd, onSpawn: task.onSpawn, previousSession: task.previousSession },
        externalSignal: task.signal,
        skillDecision: buildSkillDecision(task.sessionId, prompt, name),
        thinkingMessageId: task.messageId,
      });
    });
  },
  runDiscussion(task) {
    return new Promise((resolve, reject) => {
      const role = task.role;
      const prompt = () => {
        const fresh = missionWorkflow.get(task.missionId);
        if (missionEntryRevision(fresh) !== task.requirementRevision) {
          const error = new Error("需求版本已更新，请按新版本提问");
          error.code = "DISCUSSION_STALE_REVISION";
          throw error;
        }
        const currentRole = roleStore.getRoleById(task.roleId);
        if (!currentRole || currentRole.archived) {
          const error = new Error("讨论目标角色已失效，请选择其他可用角色");
          error.code = "DISCUSSION_TARGET_INVALID";
          throw error;
        }
        return missionDiscussionPrompt(buildMissionDiscussionContext(fresh, task, currentRole));
      };
      enqueueInvoke(task.sessionId, role.cli, prompt, role.name, resolve, reject, {
        discussion: {
          missionId: task.missionId,
          messageId: task.messageId,
          roleId: task.roleId,
          requirementRevision: task.requirementRevision,
          stage: task.stage,
          blockedReason: task.blockedReason,
        },
        externalSignal: task.signal,
        skillDecision: buildSkillDecision(task.sessionId, `Mission 讨论：${task.context?.title || ""}`, role.name),
        thinkingMessageId: task.messageId,
      });
    });
  },
  hasReply(sessionId, messageId) {
    return readLogMessages(sessionId).some((message) =>
      message && message.role === "assistant" && message.replyTo === messageId);
  },
  readMessages: readLogMessages,
});

if (missionWorkflow) {
  registerMissionRoutes(app, missionWorkflow, () => {
    const sessionIds = [...new Set([...pendingPermissions.values()].map((entry) => entry.browserSessionId))];
    return sessionIds.flatMap((id) => listPendingPermissions(id).map((entry) => ({ ...entry, sessionId: id })));
  });
} else {
  app.use("/api/missions", (_req, res) => res.status(503).json({ error: "Mission 工作流需要 Node.js 22.13 或更新版本" }));
}

// ── API: 角色列表（兼容旧前端 + 新前端）─────────────────
app.get("/api/characters", (_req, res) => {
  const roles = roleStore.listRoles({ includeArchived: true });
  const result = {};
  for (const role of roles) {
    result[role.name] = { cli: role.cli, avatar: role.avatar, id: role.id, archived: role.archived, model: role.model, contextWindow: role.contextWindow };
  }
  res.json({ characters: result });
});

// ── API: 角色 CRUD ────────────────────────────────────────
app.get("/api/roles", (_req, res) => {
  const roles = roleStore.listRoles({ includeArchived: true });
  res.json({ roles });
});

app.post("/api/roles", async (req, res) => {
  try {
    const role = await roleStore.createRole(req.body);
    res.json({ role });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/roles/:roleId", async (req, res) => {
  try {
    const role = await roleStore.updateRole(req.params.roleId, req.body);
    res.json({ role });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/roles/:roleId/archive", async (req, res) => {
  try {
    const role = await roleStore.archiveRole(req.params.roleId);
    res.json({ role });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/roles/:roleId/restore", async (req, res) => {
  try {
    const role = await roleStore.restoreRole(req.params.roleId);
    res.json({ role });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── API: 会话成员 ─────────────────────────────────────────
function sessionMissionRoleDetails(sessionId) {
  const ids = missionWorkflow?.sessionRoles?.(sessionId);
  if (!Array.isArray(ids)) return null;
  return ids.map((id) => roleStore.getRoleById(id)).filter(Boolean);
}

app.get("/api/sessions/:sessionId/members", (req, res) => {
  const memberIds = sessionStore.getSessionMembers(req.params.sessionId);
  const members = memberIds.map(id => roleStore.getRoleById(id)).filter(Boolean);
  // 附带 runtimeMetrics
  const membersWithMetrics = members.map(member => ({
    ...member,
    runtimeMetrics: sessionStore.getMemberRuntimeMetrics(req.params.sessionId, member.id) || null,
  }));
  const missionRoles = missionWorkflow?.sessionRoles?.(req.params.sessionId) || null;
  const missionRoleMembers = sessionMissionRoleDetails(req.params.sessionId);
  res.json({
    members: membersWithMetrics,
    ...(missionRoles && { missionRoles }),
    ...(missionRoleMembers && { missionRoleMembers }),
  });
});

app.post("/api/sessions/:sessionId/members/:roleId/invite", (req, res) => {
  const role = roleStore.getRoleById(req.params.roleId);
  if (!role) return res.status(404).json({ error: "角色不存在" });
  if (role.archived) return res.status(400).json({ error: "已归档角色不可邀请" });
  sessionStore.inviteToSession(req.params.sessionId, req.params.roleId);
  res.json({ ok: true });
});

app.post("/api/sessions/:sessionId/runtime-metrics/refresh", async (req, res) => {
  try {
    const refreshed = await refreshSessionRoleMetrics(req.params.sessionId);
    res.json({ ok: true, refreshed });
  } catch (err) {
    res.status(500).json({ error: err.message || "刷新角色卡片指标失败" });
  }
});

app.delete("/api/sessions/:sessionId/members/:roleId", (req, res) => {
  sessionStore.removeFromSession(req.params.sessionId, req.params.roleId);
  res.json({ ok: true });
});

app.get("/api/sessions/:sessionId", (req, res) => {
  const sessionId = req.params.sessionId;
  const session = sessionStore.getOrCreateSession(sessionId);
  const memberIds = sessionStore.getSessionMembers(sessionId);
  const members = memberIds.map(id => roleStore.getRoleById(id)).filter(Boolean);
  const missionRoles = missionWorkflow?.sessionRoles?.(sessionId) || null;
  const missionRoleMembers = sessionMissionRoleDetails(sessionId);
  res.json({
    session: {
      ...withDisplayTitle(sessionId, session),
      missionManaged: missionWorkflow?.hasSession(sessionId),
      ...(missionRoles && { missionRoles }),
      ...(missionRoleMembers && { missionRoleMembers }),
    },
    members,
  });
});

app.patch("/api/sessions/:sessionId", (req, res) => {
  try {
    const updates = {};
    if (typeof req.body.title === "string") updates.title = req.body.title;
    if (typeof req.body.workingDirectory === "string") {
      updates.workingDirectory = normalizeWorkingDirectory(req.body.workingDirectory);
    }
    const sessionId = req.params.sessionId;
    const session = sessionStore.updateSessionMeta(sessionId, updates);
    res.json({ session: withDisplayTitle(sessionId, session) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── API: 创建会话（带成员选择与可选工作目录）─────────────
app.post("/api/sessions", (req, res) => {
  const { sessionId, memberIds } = req.body;
  if (!sessionId) return res.status(400).json({ error: "sessionId 不能为空" });

  // 先校验工作目录再写会话，避免创建成功但工作目录非法的半成品会话
  let workingDirectory;
  if (typeof req.body.workingDirectory === "string") {
    try {
      workingDirectory = normalizeWorkingDirectory(req.body.workingDirectory);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  // 默认加入所有未归档角色
  const defaultIds = memberIds || roleStore.listRoles().map(r => r.id);
  // 保留 get-or-create 语义：工作目录只在首次创建会话时写入，重复请求不覆盖已有会话
  sessionStore.getOrCreateSession(sessionId, defaultIds, { workingDirectory });
  res.json({ ok: true, sessionId });
});

// ── API: SSE 事件流 ───────────────────────────────────────
app.get("/api/events", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) return res.status(400).end();

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write("\n");

  if (!sseClients.has(sessionId)) sseClients.set(sessionId, new Set());
  sseClients.get(sessionId).add(res);

  // 按序号续订：EventSource 自动重连会带 Last-Event-ID，
  // 首次加载用查询参数 afterSeq（快照序号）。
  // 区分"未提供 cursor"（不补发）与"cursor 为 0"（补发全部 seq > 0）；
  // 两者都提供时取最大合法值
  const parseSeq = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const headerSeq = parseSeq(req.headers["last-event-id"]);
  const querySeq = parseSeq(req.query.afterSeq);
  if (headerSeq !== null || querySeq !== null) {
    const after = Math.max(headerSeq ?? 0, querySeq ?? 0);
    const journal = sseStreams.get(sessionId)?.journal || [];
    const oldest = journal.length > 0 ? journal[0].seq : null;
    if (oldest !== null && after < oldest - 1) {
      // 缺失区间超出 journal 容量，通知前端整体重新同步
      res.write("event: resync\ndata: {}\n\n");
    } else {
      for (const entry of journal) {
        if (entry.seq <= after) continue;
        res.write(`id: ${entry.seq}\nevent: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`);
      }
    }
  }

  const heartbeat = setInterval(() => {
    res.write(`event: heartbeat\ndata: {}\n\n`);
  }, 30_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.get(sessionId)?.delete(res);
  });
});

function emitSSE(sessionId, event, data) {
  // 先落事件日志（单调序号），再推送：客户端可按序号续订，刷新/断线不丢事件
  let stream = sseStreams.get(sessionId);
  if (!stream) {
    stream = { seq: 0, journal: [] };
    sseStreams.set(sessionId, stream);
  }
  stream.seq += 1;
  stream.journal.push({ seq: stream.seq, event, data });
  if (stream.journal.length > SSE_JOURNAL_LIMIT) stream.journal.shift();

  const clients = sseClients.get(sessionId);
  if (!clients) return;
  for (const res of clients) {
    res.write(`id: ${stream.seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

// ── 角色运行时指标更新 ────────────────────────────────────
const THREAD_METRIC_FIELDS = ["contextTokens", "totalTokens", "modelContextWindow", "contextCompactedAt"];

function hasThreadMetricFields(metrics) {
  return Boolean(metrics)
    && THREAD_METRIC_FIELDS.some((field) => metrics[field] !== undefined && metrics[field] !== null);
}

function stripThreadMetricFields(metrics) {
  const stripped = { ...(metrics || {}) };
  for (const field of THREAD_METRIC_FIELDS) delete stripped[field];
  return stripped;
}

function updateRoleRuntimeMetrics(sessionId, roleId, patch) {
  const key = `${sessionId}:${roleId}`;
  const existing = roleRuntimeMetrics.get(key) || sessionStore.getMemberRuntimeMetrics(sessionId, roleId) || {};
  const role = roleStore.getRoleById(roleId);
  // null 占位字段不参与合并：额度刷新（如 dsh 余额）会带 contextTokens: null，
  // 不能覆盖 ACP usage_update 已上报的 ctx 指标
  const incoming = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v !== null) incoming[k] = v;
  }
  const effectivePatch = role?.cli === "qodercn"
    ? mergeQodercnContextMetrics(existing, incoming)
    : incoming;
  const sanitized = {};
  for (const [k, v] of Object.entries(effectivePatch || {})) {
    if (v !== null) sanitized[k] = v;
  }
  if (hasThreadMetricFields(sanitized)) {
    roleRuntimeMetricsVersions.set(key, (roleRuntimeMetricsVersions.get(key) || 0) + 1);
  }
  const updated = { ...existing, ...sanitized, updatedAt: Date.now() };
  roleRuntimeMetrics.set(key, updated);
  // 落盘到 sessionStore
  sessionStore.patchMemberRuntimeMetrics(sessionId, roleId, updated);
  // 通过 SSE 推送到前端
  emitSSE(sessionId, "role-metrics", {
    roleId,
    character: role?.name || roleId,
    metrics: updated,
  });
  return updated;
}

async function refreshSessionRoleMetrics(sessionId) {
  const memberIds = sessionStore.getSessionMembers(sessionId);
  const refreshed = [];

  for (const roleId of memberIds) {
    const role = roleStore.getRoleById(roleId);
    if (!role) continue;

    let providerSessionId;
    let missionCodexThread = false;
    const key = `${sessionId}:${roleId}`;
    if (role.cli === "codex" && missionWorkflow) {
      const threadId = missionWorkflow.codexThreadId(sessionId, roleId);
      if (threadId !== undefined) {
        missionCodexThread = true;
        providerSessionId = threadId;
      }
    }
    if (!missionCodexThread) {
      providerSessionId = sessionStore.getProviderSessionId(sessionId, roleId);
    }
    const metricsVersion = roleRuntimeMetricsVersions.get(key) || 0;
    const metrics = await getRoleCardMetrics(role, { providerSessionId });
    let patch = metrics;
    if (role.cli === "codex") {
      const latestVersion = roleRuntimeMetricsVersions.get(key) || 0;
      const threadSwitched = missionCodexThread
        && missionWorkflow.codexThreadId(sessionId, roleId) !== providerSessionId;
      if (latestVersion !== metricsVersion || threadSwitched) {
        // 刷新期间已有新的线程指标上报，或 Mission 已保存到新线程：
        // 只合并本次刷新的额度字段，避免旧线程用量覆盖新阶段。
        patch = stripThreadMetricFields(metrics);
      }
    }
    const updated = updateRoleRuntimeMetrics(sessionId, roleId, patch);
    refreshed.push({ roleId, metrics: updated });
  }

  return refreshed;
}


// ── API: 权限请求（MCP permission-server 调用）─────────────
// 长轮询：MCP server POST 权限请求 → 存入 pending → SSE 通知前端 → 等待用户响应
const PERMISSION_TIMEOUT_MS = 120_000; // 120 秒用户无操作则自动拒绝

app.post("/api/permission-request", (req, res) => {
  const { toolName, toolUseId, input, browserSessionId, character, timestamp } = req.body;

  if (!toolUseId || !browserSessionId) {
    return res.status(400).json({ behavior: "deny", message: "缺少必要参数" });
  }

  if (/^(?:mcp__permission__)?web_?fetch$/i.test(String(toolName))) {
    return res.status(403).json({ behavior: "deny", message: "该工具已停用" });
  }

  const requestId = toolUseId; // 使用 tool_use_id 作为唯一标识
  const normalizedToolName = normalizePermissionToolName(toolName);
  const discussionContext = invokeDiscussionContexts.get(`${browserSessionId}:${character}`) || null;
  if (discussionContext && normalizedToolName !== "SendMessage") {
    console.log(`[权限拒绝] 讨论模式仅允许 SendMessage: ${character || "unknown"} → ${toolName} (${requestId})`);
    return res.status(403).json({ behavior: "deny", message: "讨论模式仅允许回复所需的 SendMessage 工具" });
  }

  // 查找当前角色正在思考的 messageId，用于前端精确定位 thinking 容器
  const thinkingMessageId = activeThinking.get(getActiveThinkingKey(browserSessionId, character))?.messageId ?? null;

  console.log(`[权限请求] ${character || "unknown"} → ${toolName} (${requestId}) messageId=${thinkingMessageId}`);

  const permContext = {
    isChatMember: isSessionMember(browserSessionId, character),
    workingDirectory: sessionStore.readSession(browserSessionId)?.workingDirectory || "",
  };

  if (shouldAutoAllowPermission(normalizedToolName, input, permContext)) {
    console.log(`[权限自动通过] ${toolName} (${requestId})`);
    // 存储审批记录（供 /api/mcp-send-message、/api/web-search 校验身份与输入）
    storeApproval(requestId, browserSessionId, character, toolName, thinkingMessageId, input);
    registerToolResultCorrelation(requestId, { browserSessionId, character, toolName, messageId: thinkingMessageId });
    appendPermissionToLog(browserSessionId, {
      requestId,
      character,
      toolName,
      input,
      timestamp,
      messageId: thinkingMessageId,
      status: "allow",
      resolutionMessage: "安全命令默认授权",
    });
    // 先发 permission 事件让前端创建卡片（用户能看到 AI 在做什么）
    emitSSE(browserSessionId, "permission", {
      requestId,
      character: character || "unknown",
      toolName,
      input,
      timestamp: timestamp || Date.now(),
      messageId: thinkingMessageId,
      status: "allow",
      resolutionMessage: "安全命令默认授权",
    });
    // 紧接着发 resolved 事件，前端会将卡片标记为自动通过的极简样式
    emitSSE(browserSessionId, "permission-resolved", {
      requestId,
      behavior: "allow",
      message: "安全命令默认授权",
    });
    return res.json({ behavior: "allow", message: "安全命令默认授权", requestId });
  }

  appendPermissionToLog(browserSessionId, {
    requestId,
    character,
    toolName,
    input,
    timestamp,
    messageId: thinkingMessageId,
  });

  // 先登记 pending 再推送 SSE：避免用户刚看到卡片就点击审批时偶发 404
  const permissionPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      // 超时自动拒绝
      pendingPermissions.delete(requestId);
      console.log(`[权限超时] ${toolName} (${requestId}) — 自动拒绝`);
      updatePermissionInLog(browserSessionId, requestId, {
        status: "deny",
        resolutionMessage: "用户未在时限内响应，自动拒绝",
      });
      rememberResolvedPermission(requestId, "deny", "用户未在时限内响应，自动拒绝");
      emitSSE(browserSessionId, "permission-resolved", {
        requestId,
        behavior: "deny",
        message: "用户未在时限内响应，自动拒绝",
      });
      resolve({ behavior: "deny", message: "权限请求超时，自动拒绝" });
    }, PERMISSION_TIMEOUT_MS);

    pendingPermissions.set(requestId, {
      resolve,
      timer,
      browserSessionId,
      character,
      toolName,
      input,
      timestamp: timestamp || Date.now(),
      messageId: thinkingMessageId,
    });
  });

  // 通过 SSE 通知前端
  emitSSE(browserSessionId, "permission", {
    requestId,
    character: character || "unknown",
    toolName,
    input,
    timestamp: timestamp || Date.now(),
    messageId: thinkingMessageId,
    status: "pending",
  });

  // 等待用户决定后返回给 MCP server
  permissionPromise.then((result) => {
    res.json(result);
  });
});

// ── API: 权限响应（前端用户操作）────────────────────────────
app.post("/api/permission-response", (req, res) => {
  const { requestId, behavior, message } = req.body;

  if (!requestId || !behavior) {
    return res.status(400).json({ error: "requestId 和 behavior 不能为空" });
  }
  if (behavior !== "allow" && behavior !== "deny") {
    return res.status(400).json({ error: "behavior 仅支持 allow/deny" });
  }

  const pending = pendingPermissions.get(requestId);
  if (!pending) {
    // 双入口/多设备竞争时第二次提交会走到这里：返回首次决策，让前端收敛到服务端状态
    const resolved = getResolvedPermission(requestId);
    return res.status(404).json({
      error: "权限请求不存在或已过期",
      ...(resolved && { resolved: { behavior: resolved.behavior, message: resolved.message } }),
    });
  }

  // 清除超时定时器
  clearTimeout(pending.timer);
  pendingPermissions.delete(requestId);

  console.log(`[权限响应] ${requestId} → ${behavior}`);

  const resolutionMessage = message || (behavior === "allow" ? "已允许" : "已拒绝");
  rememberResolvedPermission(requestId, behavior, resolutionMessage);
  updatePermissionInLog(pending.browserSessionId, requestId, {
    status: behavior,
    resolutionMessage,
  });

  // 通知前端权限已处理
  emitSSE(pending.browserSessionId, "permission-resolved", {
    requestId,
    behavior,
    message: resolutionMessage,
  });

  // 如果批准，存储审批记录（供 /api/mcp-send-message、/api/web-search 等后续调用校验身份）
  if (behavior === "allow" && pending.toolName) {
    const thinkingMsgId = activeThinking.get(getActiveThinkingKey(pending.browserSessionId, pending.character))?.messageId ?? null;
    storeApproval(requestId, pending.browserSessionId, pending.character, pending.toolName, thinkingMsgId, pending.input);
    registerToolResultCorrelation(requestId, {
      browserSessionId: pending.browserSessionId,
      character: pending.character,
      toolName: pending.toolName,
      messageId: thinkingMsgId,
    });
  }

  // 返回给 MCP server
  pending.resolve({
    behavior,
    ...(resolutionMessage && { message: resolutionMessage }),
    requestId,
  });

  res.json({ ok: true });
});

// ── API: 编辑类工具执行结果回报（MCP permission-server 调用）──
// 关联只在审批通过时注册：被拒绝/超时的请求回报一律 404，不会写入成功记录
app.post("/api/tool-result", (req, res) => {
  const { requestId, toolName, ok, error, filePath, before, after, oversized, snapshotError, changed, finishedAt } = req.body;
  if (!requestId) {
    return res.status(400).json({ ok: false, error: "requestId 不能为空" });
  }

  const corr = toolResultCorrelations.get(requestId);
  if (!corr) {
    return res.status(404).json({ ok: false, error: "requestId 无关联记录、已回报或已过期" });
  }
  if (!toolName || corr.toolName !== toolName) {
    return res.status(400).json({ ok: false, error: "工具名缺失或与关联记录不匹配" });
  }
  if (typeof ok !== "boolean") {
    return res.status(400).json({ ok: false, error: "ok 必须为布尔值" });
  }
  if (typeof filePath !== "string" || !filePath) {
    return res.status(400).json({ ok: false, error: "filePath 不能为空" });
  }
  const noContent = Boolean(oversized) || Boolean(snapshotError);
  // after 必须是字符串：null 意味着读取失败，应由上报方标记 snapshotError 而非伪装成空文件
  const snapshotValid = (before === null || typeof before === "string") && typeof after === "string";
  if (ok && !noContent && !snapshotValid) {
    return res.status(400).json({ ok: false, error: "快照字段缺失或类型错误" });
  }
  // 一次性消费：重复回报直接 404
  toolResultCorrelations.delete(requestId);

  const execution = {
    status: ok ? "success" : "error",
    ...(error ? { error } : {}),
    filePath,
    ...(ok && !noContent ? { before: before ?? null, after } : {}),
    ...(oversized ? { oversized: true } : {}),
    ...(snapshotError ? { snapshotError: true } : {}),
    ...(typeof changed === "boolean" ? { changed } : {}),
    diffAvailable: Boolean(ok && !noContent),
    seq: nextExecutionSeq(),
    finishedAt: finishedAt || Date.now(),
  };

  updateMessageInLog(corr.browserSessionId, requestId, { execution });
  emitSSE(corr.browserSessionId, "permission-executed", { requestId, execution });
  res.json({ ok: true });
});

// ── API: 发送消息 ─────────────────────────────────────────
app.post("/api/chat", (req, res) => {
  const body = req.body || {};
  const { text, sessionId, requestId } = body;
  if (typeof sessionId !== "string" || !sessionId) {
    return res.status(400).json({ error: "text 和 sessionId 不能为空" });
  }
  if (typeof text !== "string") {
    return res.status(400).json({ error: "text 须为文本" });
  }

  if (missionWorkflow?.hasSession(sessionId)) {
    try {
      const result = missionWorkflow.sendHumanMessage(sessionId, { text, requestId });
      return res.json({
        messageId: result.messageId,
        timestamp: result.timestamp,
        mentions: [],
        resumed: result.resumed,
      });
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
  }

  if (!text) {
    return res.status(400).json({ error: "text 和 sessionId 不能为空" });
  }

  // 确保会话存在（如果是旧会话没有 session 文件，用所有未归档角色初始化）
  const allActiveIds = roleStore.listRoles().map((r) => r.id);
  sessionStore.getOrCreateSession(sessionId, allActiveIds);

  const mentions = parseMentions(text, sessionId);
  if (mentions.length === 0) {
    const mentionableNames = getSessionMentionableNames(sessionId);
    return res.status(400).json({
      error: "未找到有效的 @mention，可用角色: " + mentionableNames.join(", "),
    });
  }

  const messageId = crypto.randomUUID();
  const userTimestamp = Date.now();

  // 保存用户消息
  appendToLog(sessionId, {
    id: messageId,
    role: "user",
    text,
    mentions: mentions.map((m) => m.character),
    timestamp: userTimestamp,
  });

  // 立即返回，后台异步处理
  res.json({ messageId, mentions, timestamp: userTimestamp });

  // 串行处理每个 @mention，带共享记忆 + AI 互@ 链式唤醒
  const chainCounter = { count: 0 };

  (async () => {
    for (const { character, prompt } of mentions) {
      const config = getRoleConfig(character);
      if (!config) continue;
      const skillDecision = buildSkillDecision(sessionId, prompt, character);
      const contextPrompt = buildContextPrompt(sessionId, prompt, character, {
        depth: 0,
        skillDecision,
      });

      await new Promise((resolve) => {
        enqueueInvoke(sessionId, config.cli, contextPrompt, character, async (result) => {
          setCharStatus(sessionId, character, "online");
          await processAIChain(sessionId, character, result, messageId, null, 0, chainCounter);
          resolve();
        }, (err) => {
          setCharStatus(sessionId, character, "online");
          // 用户终止（排队期间或 ACP 执行中）属正常终止：abort SSE 已提示，不再产生 error 气泡
          if (!err.invokeAborted && !err.aborted) {
            emitSSE(sessionId, "error", {
              character,
              messageId,
              error: err.message,
            });

            appendToLog(sessionId, {
              id: crypto.randomUUID(),
              role: "error",
              character,
              error: err.message,
              replyTo: messageId,
              timestamp: Date.now(),
            });
          }
          resolve();
        }, {
          skillDecision,
          thinkingMessageId: messageId,
        });
      });
    }
  })();
});

// ── API: 聊天历史 ─────────────────────────────────────────
app.get("/api/history", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) return res.status(400).json({ error: "sessionId 不能为空" });

  // thinking SSE 先于节流落盘；生成快照前同步刷新本会话缓冲，
  // 保证 lastSeq 覆盖的 thinking 事件也已经进入历史，不留刷新丢失窗口。
  flushPendingThinkingForSession(sessionId);
  const filePath = path.join(LOG_DIR, `${sessionId}.json`);
  try {
    // 先读日志文件，再取事件序号：日志先于快照序号返回，
    // 因此快照里已有的消息其事件序号必然 <= lastSeq，续订时不会重复
    const log = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    res.json({
      ...log,
      lastSeq: sseStreams.get(sessionId)?.seq || 0,
      activeThinking: listActiveThinking(sessionId),
      pendingApprovals: listPendingPermissions(sessionId),
    });
  } catch {
    res.json({
      sessionId,
      createdAt: Date.now(),
      messages: [],
      lastSeq: sseStreams.get(sessionId)?.seq || 0,
      activeThinking: listActiveThinking(sessionId),
      pendingApprovals: listPendingPermissions(sessionId),
    });
  }
});

// ── API: 所有会话列表 ─────────────────────────────────────
function listActiveThinking(sessionId) {
  const prefix = `${sessionId}:`;
  const thinking = [];
  for (const [key, active] of activeThinking) {
    if (!key.startsWith(prefix)) continue;
    thinking.push({ character: key.slice(prefix.length), ...active });
  }
  return thinking;
}

// 统计会话中等待铲屎官手动审批的权限请求数（自动通过的不会进入 pendingPermissions）
function countPendingApprovals(sessionId) {
  let count = 0;
  for (const pending of pendingPermissions.values()) {
    if (pending.browserSessionId === sessionId) count++;
  }
  return count;
}

// 当前会话待审批快照（浮层恢复的权威数据源；内存中的请求才是"仍可审批"的依据）
function listPendingPermissions(sessionId) {
  const list = [];
  for (const [requestId, pending] of pendingPermissions) {
    if (pending.browserSessionId !== sessionId) continue;
    list.push({
      requestId,
      character: pending.character || "unknown",
      toolName: pending.toolName,
      input: pending.input,
      timestamp: pending.timestamp,
      messageId: pending.messageId,
      status: "pending",
    });
  }
  list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return list;
}

app.get("/api/pending-permissions", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) return res.status(400).json({ error: "sessionId 不能为空" });
  res.json({ pending: listPendingPermissions(sessionId) });
});

// 会话参与角色：元数据成员 ∪ 聊天记录推导（发言过的角色 + 被 @ 的角色），
// 按首次出现排序；链式 @ 唤醒但未登记进 members 的角色也能显示
function deriveSessionParticipants(log, sessionMeta, roleNameById) {
  const seen = new Set();
  const participants = [];
  const push = (name) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      participants.push(name);
    }
  };
  for (const roleId of Object.keys(sessionMeta?.members || {})) {
    push(roleNameById.get(roleId));
  }
  for (const msg of log?.messages || []) {
    if (msg.character && msg.role !== "user") push(msg.character);
    for (const mention of msg.mentions || []) push(mention);
    for (const target of msg.aiMentions || []) push(target);
  }
  return participants;
}

function buildMentionableRoleNames(roles) {
  return roles
    .flatMap((role) => [role.name, ...(Array.isArray(role.aliases) ? role.aliases : [])])
    .filter(Boolean);
}

app.get("/api/sessions", (_req, res) => {
  ensureLogDir();
  // 每请求只建一次角色映射，避免每个会话都同步读 roles.json
  const roles = roleStore.listRoles({ includeArchived: true });
  const roleNameById = new Map(roles.map((role) => [role.id, role.name]));
  const mentionableNames = buildMentionableRoleNames(roles);
  const files = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith(".json"));
  const sessions = files.map((f) => {
    try {
      const log = JSON.parse(fs.readFileSync(path.join(LOG_DIR, f), "utf-8"));
      const lastMsg = log.messages[log.messages.length - 1];
      const sessionMeta = sessionStore.readSession(log.sessionId);
      const unreadMessageCount = log.messages.filter(
        (message) => message.role === "assistant" || message.role === "error",
      ).length;
      return {
        sessionId: log.sessionId,
        title: resolveSessionTitle(sessionMeta, log, mentionableNames),
        workingDirectory: sessionMeta?.workingDirectory || "",
        createdAt: log.createdAt,
        lastMessageAt: lastMsg?.timestamp || log.createdAt,
        messageCount: log.messages.length,
        unreadMessageCount,
        activeTaskCount: listActiveThinking(log.sessionId).length,
        pendingApprovalCount: countPendingApprovals(log.sessionId),
        memberNames: deriveSessionParticipants(log, sessionMeta, roleNameById),
      };
    } catch {
      return null;
    }
  }).filter(Boolean);

  sessions.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  res.json({ sessions });
});

// ── @mention 解析 ─────────────────────────────────────────
function buildMentionPattern(names) {
  if (names.length === 0) return null;
  const escaped = names
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`@(${escaped.join("|")})`, "g");
}

function parseMentions(text, sessionId) {
  const names = getSessionMentionableNames(sessionId);
  const pattern = buildMentionPattern(names);
  if (!pattern) return [];

  const positions = [];
  let match;
  while ((match = pattern.exec(text)) !== null) {
    positions.push({
      character: match[1],
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  const mentionsWithPrompt = [];
  const mentionsWithoutPrompt = [];
  const globalPrompt = positions.length > 0 ? text.slice(positions[positions.length - 1].end).trim() : text.trim();

  for (let i = 0; i < positions.length; i += 1) {
    const promptStart = positions[i].end;
    const promptEnd = i + 1 < positions.length ? positions[i + 1].start : text.length;
    const prompt = text.slice(promptStart, promptEnd).trim();
    if (prompt.length > 0) {
      mentionsWithPrompt.push({ character: positions[i].character, prompt });
    } else {
      mentionsWithoutPrompt.push({ character: positions[i].character });
    }
  }

  for (const mention of mentionsWithoutPrompt) {
    mentionsWithPrompt.push({ character: mention.character, prompt: globalPrompt || "" });
  }

  const charOrder = positions.map((position) => position.character);
  mentionsWithPrompt.sort((a, b) => charOrder.indexOf(a.character) - charOrder.indexOf(b.character));

  const seen = new Set();
  const mentions = [];
  for (const mention of mentionsWithPrompt) {
    if (!seen.has(mention.character)) {
      seen.add(mention.character);
      mentions.push(mention);
    }
  }

  return mentions;
}

// ── invoke 串行队列 ───────────────────────────────────────
// 回调兜底：同步 throw 与异步 rejection 都在队列内部消化，
// 保证 enqueueInvoke 链本身永不 rejected（防止毒化同 key 的后续链）
function runQueueCallback(callback, arg, label) {
  if (typeof callback !== "function") return;
  try {
    const returned = callback(arg);
    if (returned && typeof returned.catch === "function") {
      returned.catch((err) => {
        console.error(`[invoke-queue] ${label} 异步异常: ${err?.message || err}`);
      });
    }
  } catch (err) {
    console.error(`[invoke-queue] ${label} 同步异常: ${err?.message || err}`);
  }
}

function enqueueInvoke(browserSessionId, cli, prompt, character, onResult, onError, options = {}) {
  const {
    skillDecision = null,
    invokeContext = null,
    thinkingMessageId = null,
    thinkingThreadId = null,
    missionRun = null,
    discussion = null,
    externalSignal = null,
  } = options;
  const roleConfig = getRoleConfig(character);
  const roleId = roleConfig?.id || character;
  const key = `${browserSessionId}:${roleId}`;
  // 从 Map 取出的 prev 若为 rejected（历史链意外拒绝），集中消化并记录，
  // 保证无论前链结果如何，本次队列任务都照常执行（不毒化后续链）
  const prev = (invokeQueues.get(key) || Promise.resolve()).catch((err) => {
    console.error(`[invoke-queue] 前链 rejected 已消化: ${err?.message || err}`);
  });

  // 模型从角色配置读取
  const model = roleConfig?.model || undefined;
  // 注意：roleStore.getRoleByName 返回完整 role 对象（含 model）
  const fullRole = roleStore.getRoleByName(character);
  const roleModel = fullRole?.model || model;

  const abortController = new AbortController();
  abortController.meta = {
    kind: discussion ? "discussion" : (missionRun ? "stage" : "normal"),
    messageId: thinkingMessageId || null,
    discussionMessageId: discussion?.messageId || null,
    character,
    roleId,
    sessionId: browserSessionId,
  };
  const abortExternal = () => abortController.abort();
  if (externalSignal?.aborted) abortExternal();
  else externalSignal?.addEventListener("abort", abortExternal, { once: true });
  // 同一角色可能有排队中的 invoke：控制器按 key 收进 Set，终止时对排队与
  // 执行中的实例一并生效；直接 set 覆盖会让正在跑的那个收不到终止
  let abortControllers = invokeAbortControllers.get(key);
  if (!abortControllers) {
    abortControllers = new Set();
    invokeAbortControllers.set(key, abortControllers);
  }
  abortControllers.add(abortController);

  // 任务体整体包 try：setup、invoke、回调与失败清理都在内部消化异常，
  // 保证 next 恒为 fulfilled，不会以 rejected 状态毒化后续链
  const next = prev.then(async () => {
    let chainKey = null;
    const thinkingRecordId = crypto.randomUUID();
    const thinkingLogKey = getThinkingLogKey(browserSessionId, thinkingRecordId);
    try {
      // 排队期间被终止的实例出队时直接失败，不再启动 CLI；
      // invokeAborted 标记让上层把它当正常终止，不产生 error 气泡（abort SSE 已提示）
      if (abortController.signal.aborted) {
        const err = new Error("invoke 已被终止（排队期间）");
        err.invokeAborted = true;
        throw err;
      }
      // 讨论调用不恢复阶段 provider session，也不写入阶段 contexts；通过近期聊天记录承接追问。
      const cliSessionId = discussion
        ? undefined
        : (missionRun ? missionRun.previousSession : sessionStore.getProviderSessionId(browserSessionId, roleId));
      const resolvedPrompt = typeof prompt === "function" ? prompt() : prompt;
      const sendCountBefore = getMcpSendCount(browserSessionId, character);
      resetInvokeSendGuard(browserSessionId, character);
      setActiveThinking(browserSessionId, character, thinkingMessageId, thinkingThreadId);
      // 在串行队列内绑定 invoke 上下文，确保不会被并发覆盖
      chainKey = `${browserSessionId}:${character}`;
      if (invokeContext) {
        invokeChainCallers.set(chainKey, invokeContext);
      } else {
        invokeChainCallers.delete(chainKey);
      }
      if (discussion) {
        invokeDiscussionContexts.set(chainKey, { ...discussion, character, roleId });
      } else {
        invokeDiscussionContexts.delete(chainKey);
      }
      const workingDirectory = missionRun?.cwd || sessionStore.readSession(browserSessionId)?.workingDirectory || "";
      const result = await invoke(cli, resolvedPrompt, cliSessionId || undefined, {
        browserSessionId,
        character,
        model: roleModel,
        permissionServerPort: String((missionRun || discussion) ? serverInstance.address()?.port || PORT : PORT),
        workingDirectory,
        missionRun: discussion ? null : missionRun,
        discussion,
        signal: abortController.signal,
        skillDecision,
        onRuntimeEvent: (runtimeEvent) => {
          // server.js 层绑定 roleId
          if (runtimeEvent.type === "metrics") {
            updateRoleRuntimeMetrics(browserSessionId, roleId, runtimeEvent.data);
          } else if (runtimeEvent.type === "context_compacted") {
            updateRoleRuntimeMetrics(browserSessionId, roleId, runtimeEvent.data);
          } else if (runtimeEvent.type === "thinking" && thinkingMessageId && runtimeEvent.text) {
            const thinkingPayload = {
              id: thinkingRecordId,
              character,
              messageId: thinkingMessageId,
              ...(thinkingThreadId && { threadId: thinkingThreadId }),
              text: runtimeEvent.text,
              delta: runtimeEvent.delta === true,
              timestamp: runtimeEvent.timestamp || Date.now(),
            };
            appendThinkingToLog(browserSessionId, thinkingPayload);
            emitSSE(browserSessionId, "thinking-content", thinkingPayload);
          }
        },
      });
      const sendCountAfter = getMcpSendCount(browserSessionId, character);
      result.usedMcpSendMessage = sendCountAfter > sendCountBefore;
      // 落盘 provider sessionId（讨论与阶段都不写入会话 provider session）
      if (!missionRun && !discussion) sessionStore.setProviderSessionId(browserSessionId, roleId, result.sessionId);
      recordSkillTrace(browserSessionId, skillDecision, "ok");
      flushThinkingToLog(thinkingLogKey, { final: true });
      clearActiveThinking(browserSessionId, character, thinkingMessageId);
      // 完成事件携带 messageId，前端按 character + messageId 精确清理 live thinking
      emitSSE(browserSessionId, "status", { character, status: "online", messageId: thinkingMessageId });
      runQueueCallback(onResult, result, "onResult");
      resetInvokeSendGuard(browserSessionId, character);
    } catch (err) {
      // 失败清理自身再兜一层，防止清理路径抛错把 next 变成 rejected
      try {
        recordSkillTrace(browserSessionId, skillDecision, "error");
        resetInvokeSendGuard(browserSessionId, character);
        flushThinkingToLog(thinkingLogKey, { final: true });
        clearActiveThinking(browserSessionId, character, thinkingMessageId);
        emitSSE(browserSessionId, "status", { character, status: "online", messageId: thinkingMessageId });
      } catch (teardownErr) {
        console.error(`[invoke-queue] ${character} 失败清理异常: ${teardownErr?.message || teardownErr}`);
      }
      runQueueCallback(onError, err, "onError");
    } finally {
      externalSignal?.removeEventListener("abort", abortExternal);
      abortControllers.delete(abortController);
      if (abortControllers.size === 0) invokeAbortControllers.delete(key);
      if (chainKey) {
        invokeChainCallers.delete(chainKey);
        invokeDiscussionContexts.delete(chainKey);
      }
    }
  });

  invokeQueues.set(key, next);
  // 链空闲后回收：双分支清理同时覆盖 fulfilled/rejected，不派生未处理 rejection；
  // 身份校验确保只删除自己入队的链，避免旧链误删后来并发入队的新链
  const cleanup = () => {
    if (invokeQueues.get(key) === next) {
      invokeQueues.delete(key);
    }
  };
  next.then(cleanup, cleanup);
}

function buildInvokeContext(character, threadId, depth, lineage) {
  return {
    depth,
    threadId,
    lineage: Array.isArray(lineage) && lineage.length > 0 ? lineage : [character],
  };
}

function getParentFrame(invokeContext) {
  const lineage = Array.isArray(invokeContext?.lineage) ? invokeContext.lineage : [];
  if (lineage.length <= 1) return null;
  return {
    character: lineage[lineage.length - 2],
    depth: Math.max(0, Number(invokeContext?.depth || 0) - 1),
    lineage: lineage.slice(0, -1),
    threadId: invokeContext?.threadId || null,
  };
}

function getParentReturnQueueKey(sessionId, parentCharacter) {
  const parentRole = getRoleConfig(parentCharacter);
  return `${sessionId}:${parentRole?.id || parentCharacter}`;
}

function enqueueParentReturnEvent(event) {
  if (!event?.sessionId || !event?.parentCharacter || !event?.childMessageId) return;

  const normalizedEvent = {
    sessionId: event.sessionId,
    parentCharacter: event.parentCharacter,
    fromCharacter: event.fromCharacter,
    threadId: event.threadId || null,
    parentMessageId: event.parentMessageId || null,
    childMessageId: event.childMessageId,
    depth: Number(event.depth || 0),
    lineage: Array.isArray(event.lineage) ? [...event.lineage] : [event.parentCharacter],
  };

  const key = getParentReturnQueueKey(
    normalizedEvent.sessionId,
    normalizedEvent.parentCharacter
  );
  const queue = parentReturnQueues.get(key) || [];
  queue.push(normalizedEvent);
  parentReturnQueues.set(key, queue);

  if (!parentReturnProcessors.has(key)) {
    const drainPromise = drainParentReturnQueue(
      normalizedEvent.sessionId,
      normalizedEvent.parentCharacter
    ).catch((err) => {
      console.error(`[parent-return-queue] ${normalizedEvent.parentCharacter}: ${err.message}`);
    }).finally(() => {
      parentReturnProcessors.delete(key);
    });

    parentReturnProcessors.set(key, drainPromise);
  }
}

function shiftParentReturnEvent(sessionId, parentCharacter) {
  const key = getParentReturnQueueKey(sessionId, parentCharacter);
  const queue = parentReturnQueues.get(key) || [];
  const event = queue.shift() || null;
  if (queue.length > 0) {
    parentReturnQueues.set(key, queue);
  } else {
    parentReturnQueues.delete(key);
  }
  return event;
}

function buildParentReturnSourcePrompt(event) {
  return [
    "【回归事件】",
    `来自: ${event.fromCharacter}`,
    `threadId: ${event.threadId || "(none)"}`,
    `childMessageId: ${event.childMessageId}`,
    `parentMessageId: ${event.parentMessageId || "(none)"}`,
    "请优先查看这次子回复，再继续主线。",
  ].join("\n");
}

async function dispatchParentFollowUpFromEvent(event) {
  if (!event) return;

  const parentConfig = getRoleConfig(event.parentCharacter);
  if (!parentConfig) return;

  const followUpSourcePrompt = buildParentReturnSourcePrompt(event);
  const followUpSkillDecision = buildSkillDecision(event.sessionId, followUpSourcePrompt, event.parentCharacter);
  const followUpPrompt = buildContextPrompt(
    event.sessionId,
    followUpSourcePrompt,
    event.parentCharacter,
    {
      depth: event.depth,
      fromCharacter: event.fromCharacter,
      skillDecision: followUpSkillDecision,
    }
  );

  await new Promise((resolve) => {
    enqueueInvoke(event.sessionId, parentConfig.cli, followUpPrompt, event.parentCharacter, async (followResult) => {
      setCharStatus(event.sessionId, event.parentCharacter, "online");
      removeThinking(event.sessionId, event.parentCharacter, event.childMessageId);
      await processAIChain(event.sessionId, event.parentCharacter, followResult, event.childMessageId, event.threadId, event.depth, { count: 0 });
      resolve();
    }, (err) => {
      setCharStatus(event.sessionId, event.parentCharacter, "online");
      removeThinking(event.sessionId, event.parentCharacter, event.childMessageId);
      // 用户终止（排队期间或 ACP 执行中）属正常终止：不产生 error 气泡
      if (!err.invokeAborted && !err.aborted) {
        emitSSE(event.sessionId, "error", { character: event.parentCharacter, messageId: event.childMessageId, error: err.message, threadId: event.threadId });
        appendToLog(event.sessionId, {
          id: crypto.randomUUID(),
          role: "error",
          character: event.parentCharacter,
          error: err.message,
          replyTo: event.childMessageId,
          timestamp: Date.now(),
          ...(event.threadId && { threadId: event.threadId }),
          ...(event.depth > 0 && { depth: event.depth }),
        });
      }
      resolve();
    }, {
      skillDecision: followUpSkillDecision,
      thinkingMessageId: event.childMessageId,
      thinkingThreadId: event.threadId,
      invokeContext: buildInvokeContext(event.parentCharacter, event.threadId, event.depth, event.lineage),
    });
  });
}

async function drainParentReturnQueue(sessionId, parentCharacter) {
  while (true) {
    const event = shiftParentReturnEvent(sessionId, parentCharacter);
    if (!event) return;
    await dispatchParentFollowUpFromEvent(event);
  }
}

// ── 聊天记录持久化 ────────────────────────────────────────
function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}

function readChatLog(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(LOG_DIR, `${sessionId}.json`), "utf-8"));
  } catch {
    return null;
  }
}

function resolveSessionTitle(session, log, roleNames) {
  return sessionStore.resolveDisplayTitle(session, log?.messages || [], roleNames);
}

function withDisplayTitle(sessionId, session, log = readChatLog(sessionId)) {
  const roleNames = buildMentionableRoleNames(roleStore.listRoles({ includeArchived: true }));
  return {
    ...session,
    displayTitle: resolveSessionTitle(session, log, roleNames),
  };
}

function readLogMessages(sessionId) {
  try {
    const log = JSON.parse(fs.readFileSync(path.join(LOG_DIR, `${sessionId}.json`), "utf-8"));
    return Array.isArray(log.messages) ? log.messages : [];
  } catch {
    return [];
  }
}

function missionEntryRevision(entry) {
  return Number.isInteger(entry?.requirementRevision) && entry.requirementRevision > 1
    ? entry.requirementRevision : (Number.isInteger(entry?.revision) && entry.revision > 1 ? entry.revision : 1);
}

function buildMissionDiscussionContext(mission, task, role) {
  const revision = missionEntryRevision(mission);
  const humanMessages = Array.isArray(mission.humanMessages) ? mission.humanMessages : [];
  const sameRevision = humanMessages.filter((entry) => missionEntryRevision(entry) === revision);
  const current = sameRevision.find((entry) => entry.id === task.messageId)
    || humanMessages.find((entry) => entry.id === task.messageId)
    || null;
  const log = readLogMessages(mission.sessionId);
  const recentQa = sameRevision.slice(-5).map((entry) => ({
    id: entry.id,
    text: entry.text,
    timestamp: entry.timestamp,
    stage: entry.stage,
    blockedReason: entry.blockedReason ?? null,
    roleId: entry.roleId || entry.targetRoleId || null,
    replies: log
      .filter((message) => message && message.role === "assistant" && message.replyTo === entry.id)
      .map((message) => ({
        id: message.id,
        character: message.character,
        text: message.text,
        timestamp: message.timestamp,
      })),
  }));
  return {
    id: mission.id,
    number: mission.number,
    title: mission.title,
    requirement: mission.requirement,
    criteria: mission.criteria,
    requirementRevision: revision,
    sessionId: mission.sessionId,
    status: mission.status,
    stage: task.stage || mission.stage,
    execution: mission.execution,
    blockedReason: task.blockedReason ?? null,
    error: mission.error || null,
    roleId: task.roleId,
    roleName: role.name,
    message: {
      id: task.messageId,
      text: current?.text || "",
      timestamp: current?.timestamp ?? Date.now(),
      stage: task.stage || current?.stage || mission.stage,
      blockedReason: task.blockedReason ?? current?.blockedReason ?? null,
      revision,
      roleId: task.roleId,
      roleName: role.name,
    },
    recentQa,
  };
}

// 客户端传来的 threadId 可能是上一轮遗留的旧线程：只有能用 replyTo 证实父子关系才沿用，
// 否则新一轮召唤以自身 id 开线程，避免历史回复被算到最新一条消息头上
function isThreadContinuation(messages, threadId, replyToMessageId) {
  if (!threadId || !replyToMessageId) return false;
  if (threadId === replyToMessageId) {
    return messages.some((m) => m.id === threadId);
  }
  const parent = messages.find((m) => m.id === replyToMessageId);
  return Boolean(parent && parent.threadId === threadId);
}

function appendToLog(sessionId, message) {
  ensureLogDir();
  const filePath = path.join(LOG_DIR, `${sessionId}.json`);

  let log;
  try {
    log = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    log = { sessionId, createdAt: Date.now(), messages: [] };
  }

  if (message?.id && Array.isArray(log.messages) && log.messages.some((entry) => entry.id === message.id)) {
    return;
  }
  log.messages.push(message);
  fs.writeFileSync(filePath, JSON.stringify(log, null, 2));
}

function getSkillBindings(skillId) {
  const config = getSkillConfig();
  const roles = Object.entries(config.roles || {})
    .filter(([, skillIds]) => skillIds.includes(skillId))
    .map(([roleName]) => roleName);
  const scenes = Object.entries(config.scenes || {})
    .filter(([, skillIds]) => skillIds.includes(skillId))
    .map(([sceneName]) => sceneName);

  return {
    global: (config.global || []).includes(skillId),
    roles,
    scenes,
  };
}

function buildSkillDecision(sessionId, prompt, character) {
  const roleConfig = getRoleConfig(character);
  const supportsPermissionTool = ["claude", "trae", "codex", "qodercn", "qwen", "dsh", "kimi"].includes(roleConfig?.cli || "");
  const skillDecision = resolveRequestSkills({
    prompt,
    character,
    model: roleConfig?.cli || undefined,  // model_support は CLI タイプ名で比較
    supportsPermissionTool,
  });

  skillDecision.trace = {
    ...skillDecision.trace,
    sessionId,
    character,
    model: roleConfig?.model || "",
    injectedByType: {},
  };

  return skillDecision;
}

function recordSkillTrace(browserSessionId, skillDecision, status) {
  if (!skillDecision?.trace) return;

  const trace = {
    ...skillDecision.trace,
    status,
    timestamp: Date.now(),
    hitSkills: skillDecision.hitSkills.map((skill) => skill.id),
  };

  // trace.sessionId 是聊天会话 ID，前端查询时也用这个 key
  const key = skillDecision.trace.sessionId || browserSessionId;
  const traces = recentSkillTraces.get(key) || [];
  traces.unshift(trace);
  if (traces.length > MAX_SKILL_TRACE_PER_SESSION) {
    traces.length = MAX_SKILL_TRACE_PER_SESSION;
  }
  recentSkillTraces.set(key, traces);

  console.log(
    `[SkillTrace] character=${trace.character} scenes=${trace.matchedScenes.join(",") || "(none)"} hits=${trace.hitSkills.join(",") || "(none)"}`
  );
}

function getSkillTraces(sessionId, limit = MAX_SKILL_TRACE_PER_SESSION) {
  const traces = recentSkillTraces.get(sessionId) || [];
  return traces.slice(0, Math.max(0, limit));
}

// ── 共享记忆：为 AI 构建带上下文的 prompt ─────────────────
function buildContextPrompt(sessionId, prompt, character, { depth = 0, fromCharacter = null, skillDecision = null } = {}) {
  const logPath = path.join(LOG_DIR, `${sessionId}.json`);
  // 获取当前会话成员的角色信息
  const memberIds = sessionStore.getSessionMembers(sessionId);
  const memberRoles = memberIds.map(id => roleStore.getRoleById(id)).filter(Boolean);
  const characterInfo = memberRoles.length > 0
    ? memberRoles.map(r => `${r.name}(${r.cli})`).join(", ")
    : Object.entries(getActiveRoles()).map(([name, cfg]) => `${name}(${cfg.cli})`).join(", ");

  let recentSummary = "(暂无历史)";
  try {
    const log = JSON.parse(fs.readFileSync(logPath, "utf-8"));
    const recent = log.messages.slice(-8);
    if (recent.length > 0) {
      recentSummary = recent.map(m => {
        const who = m.role === "user" ? "铲屎官" : m.character;
        const content = (m.text || m.error || "").slice(0, 200);
        return `[${who}]: ${content}`;
      }).join("\n");
    }
  } catch { /* 新会话，无历史 */ }

  // AI 召唤规则提示
  let mentionRules = "";
  if (depth < MAX_DEPTH) {
    mentionRules = `\n\n【AI 召唤规则】
如果你认为需要向其他角色提问、求证或讨论，请通过 mcp__permission__SendMessage 的 atTargets 显式召唤。一轮只能Send一次，请不要重复尝试。收到回复之后会重新召唤你，视作新的一轮。
可用角色: ${characterInfo}
注意: 只在确实有必要时才召唤其他角色；正文里可以提到对方的角色名方便理解。一轮只能Send一次。`;
  } else {
    mentionRules = `\n\n【注意】你是被其他 AI 角色召唤的，请直接回答问题；如无必要，不要再次通过 SendMessage 的 atTargets 召唤其他角色。`;
  }

  // 被 AI 唤醒时的额外说明
  let invokeContext = "";
  if (fromCharacter) {
    invokeContext = depth > 0
      ? `\n\n【召唤上下文】${fromCharacter} 通过 SendMessage 的 atTargets 召唤了你，请结合聊天记录上下文回答。若你想继续召唤下一级角色，请显式填写 atTargets；若你只是回复上一层，请将 atTargets 留空，系统会把消息返回给 ${fromCharacter}。`
      : `\n\n【回归主线】${fromCharacter} 已经回复了你。你现在回到了主线层级：如需继续召唤其他角色，请显式填写 atTargets；若只是继续主线回复，可将 atTargets 留空。`;
  }

  const myConfig = getRoleConfig(character);
  const myCliName = myConfig?.cli || "unknown";
  const sessionMeta = sessionStore.getOrCreateSession(sessionId);
  const workdirNotice = sessionMeta.workingDirectory
    ? `- 会话名称: ${sessionMeta.title}\n- 当前工作目录: ${sessionMeta.workingDirectory}\n- 开发、扫描和文件修改应限制在该目录内\n- 调用 Bash 工具时优先传 cwd 参数，不要使用 cd /path && command\n- 注意：如果系统级 CurrentDirectory 与此处的"当前工作目录"不一致，请以此处的"当前工作目录"为准`
    : `- 会话名称: ${sessionMeta.title}\n- 当前工作目录: (未设置)`;

  // 行为类 Skill 注入
  const behaviorInjection = buildSkillTypeInjection(skillDecision?.behaviorSkills || []);
  if (skillDecision?.trace) {
    skillDecision.trace.injectedByType.behavior = {
      ids: behaviorInjection.injected,
      totalChars: behaviorInjection.totalChars,
    };
    skillDecision.trace.skipped.push(...behaviorInjection.skipped);
  }

  return `${prompt}

---
【你的身份】
你是 ${character}，使用 ${myCliName} CLI。请牢记你的角色名是「${character}」，不要与其他角色混淆。

【共享聊天记录】
- 聊天记录文件: ${logPath}
- 格式: JSON { sessionId, createdAt, messages: [{ id, role, character, text, timestamp, messageId?, threadId?, replyToThread?, aiMentions? }] }；role 可能为 user、assistant、permission、thinking 或 error
- 参与角色: ${characterInfo}
- 用户昵称: 铲屎官
- 会话信息:
${workdirNotice}
- 最近消息:
${recentSummary}
如需更早的上下文，可读取上述文件。${mentionRules}${invokeContext}${behaviorInjection.content}`;
}



// ── AI 互@ 统一调度 ──────────────────────────────────────
/**
 * 统一的 AI 召唤调度函数，processAIChain 和 /api/mcp-send-message 共用。
 * 负责：串行 invoke 被召唤角色 → 等待回复 → 递归处理 → follow-up。
 * @param {string} sessionId - 浏览器会话 ID
 * @param {string} fromCharacter - 发起召唤的角色
 * @param {string[]} aiMentions - 被召唤的角色列表（已去重、已排除 self）
 * @param {string} messageId - 原始用户消息 ID（reply 的锚点）
 * @param {string} threadId - 线程 ID
 * @param {number} depth - 当前深度
 * @param {object} chainCounter - { count: number } 共享计数器
 * @param {string} sourceMessageId - 触发召唤的消息 ID（用于 ai-mention 事件）
 */
async function dispatchAIMentions(sessionId, fromCharacter, aiMentions, messageId, threadId, depth, chainCounter, sourceMessageId, lineage = [fromCharacter]) {
  if (depth >= MAX_DEPTH) return;

  // 调用方可能传入重复目标，统一在此去重，避免重复 invoke
  for (const targetChar of [...new Set(aiMentions)]) {
    if (chainCounter.count >= MAX_AI_CHAIN_CALLS) {
      emitSSE(sessionId, "system-notice", {
        text: `AI 互动已达上限（${MAX_AI_CHAIN_CALLS} 次），停止自动唤醒`,
        threadId,
      });
      break;
    }
    chainCounter.count++;

    const targetConfig = getRoleConfig(targetChar);
    if (!targetConfig) continue;
    const targetPrompt = `${fromCharacter} 通过 SendMessage 的 atTargets 召唤了你，请查看最近的聊天记录并回应。`;
    const targetSkillDecision = buildSkillDecision(sessionId, targetPrompt, targetChar);
    const contextPrompt = buildContextPrompt(
      sessionId,
      targetPrompt,
      targetChar,
      { depth: depth + 1, fromCharacter, skillDecision: targetSkillDecision }
    );

    // 通知前端：AI 发起了召唤
    emitSSE(sessionId, "ai-mention", {
      from: fromCharacter,
      to: targetChar,
      threadId,
      sourceMessageId,
    });

    // 等待被@角色的回复（invoke 上下文在队列内绑定，不会被并发覆盖）
    await new Promise((resolve) => {
      enqueueInvoke(sessionId, targetConfig.cli, contextPrompt, targetChar, async (targetResult) => {
        setCharStatus(sessionId, targetChar, "online");
        removeThinking(sessionId, targetChar, messageId);
        await processAIChain(sessionId, targetChar, targetResult, messageId, threadId, depth + 1, chainCounter);
        resolve();
      }, (err) => {
        setCharStatus(sessionId, targetChar, "online");
        removeThinking(sessionId, targetChar, messageId);
        // 用户终止（排队期间或 ACP 执行中）属正常终止：不产生 error 气泡
        if (!err.invokeAborted && !err.aborted) {
          emitSSE(sessionId, "error", { character: targetChar, messageId, error: err.message, threadId });
          appendToLog(sessionId, {
            id: crypto.randomUUID(),
            role: "error",
            character: targetChar,
            error: err.message,
            replyTo: messageId,
            timestamp: Date.now(),
            threadId,
            depth: depth + 1,
          });
        }
        resolve();
      }, {
        skillDecision: targetSkillDecision,
        thinkingMessageId: messageId,
        thinkingThreadId: threadId,
        invokeContext: buildInvokeContext(targetChar, threadId, depth + 1, [...lineage, targetChar]),
      });
    });
  }
}

async function dispatchReturnToParent(sessionId, fromCharacter, parentFrame, messageId, threadId) {
  if (!parentFrame?.character) return;
  enqueueParentReturnEvent({
    sessionId,
    parentCharacter: parentFrame.character,
    fromCharacter,
    threadId,
    parentMessageId: parentFrame.threadId || threadId,
    childMessageId: messageId,
    depth: parentFrame.depth,
    lineage: parentFrame.lineage,
  });
}

// ── AI 互@ 链式处理 ──────────────────────────────────────
async function processAIChain(sessionId, character, result, messageId, threadId, depth, chainCounter) {
  // 所有 CLI 统一走 MCP SendMessage，invoke 返回后只需校验是否合规
  if (!result.usedMcpSendMessage) {
    const errorMsg = "协议违规：本轮未通过 mcp__permission__SendMessage 发送消息";
    if (result.text) {
      console.error(`[${character}] 协议违规，Invoke 原始输出:\n${result.text}`);
    }
    emitSSE(sessionId, "error", { character, messageId, error: errorMsg, ...(threadId && { threadId }) });
    appendToLog(sessionId, {
      id: crypto.randomUUID(),
      role: "error",
      character,
      error: errorMsg,
      replyTo: messageId,
      timestamp: Date.now(),
      ...(threadId && { threadId }),
      ...(depth > 0 && { depth }),
    });
  }
}

// ── 辅助：更新已写入的消息字段 ───────────────────────────
function updateMessageInLog(sessionId, msgId, updates) {
  const filePath = path.join(LOG_DIR, `${sessionId}.json`);
  try {
    const log = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    const msg = log.messages.find(m => m.id === msgId);
    if (msg) {
      Object.assign(msg, updates);
      fs.writeFileSync(filePath, JSON.stringify(log, null, 2));
    }
  } catch { /* ignore */ }
}

// ── 辅助：SSE 方式的状态通知 ─────────────────────────────
function setCharStatus(sessionId, character, status) {
  emitSSE(sessionId, "status", { character, status });
}

function removeThinking(sessionId, character, messageId) {
  // 前端通过 reply/error 事件自动移除 thinking
}

// ── API: WebSearch 内部执行（permission-server 批准后桥接调用）──────────
// 门禁把它列为内部路由只是前提；执行仍必须持有 WebSearch 的一次性审批 requestId，
// 且 query 与批准时绑定的规范化 query 一致。审批在开始上游调用前一次性消费，
// 失败也不允许同一 requestId 重放付费请求
const WEB_SEARCH_ERROR_STATUS = {
  WEB_SEARCH_INVALID_INPUT: 400,
  WEB_SEARCH_CONFIG_ERROR: 500,
  WEB_SEARCH_CREDENTIAL_MISSING: 500,
  WEB_SEARCH_APPROVAL_INVALID: 403,
  WEB_SEARCH_TIMEOUT: 504,
  WEB_SEARCH_UPSTREAM_ERROR: 502,
  WEB_SEARCH_PROTOCOL_ERROR: 502,
};

app.post("/api/web-search", async (req, res) => {
  const fail = (status, code, message) => res.status(status).json({ ok: false, error: { code, message } });

  const { requestId, query } = req.body || {};
  const normalizedQuery = deepseekWebSearch.normalizeQuery(query);
  if (typeof requestId !== "string" || !requestId || normalizedQuery === null) {
    return fail(400, "WEB_SEARCH_INVALID_INPUT", "requestId 不能为空，query 必须是 trim 后非空且不超过 4096 字符的字符串");
  }

  const approval = consumeApproval(requestId, "WebSearch");
  if (!approval) {
    return fail(403, "WEB_SEARCH_APPROVAL_INVALID", "无效、已过期或已使用的审批记录");
  }
  if (approval.query !== normalizedQuery) {
    return fail(403, "WEB_SEARCH_APPROVAL_INVALID", "query 与批准记录不一致");
  }

  // 调用方提前断开时取消正在进行的上游请求。
  // 注意不能用 req.on("close")：请求消息正常读取完成也会触发它，会把正常等待
  // 响应的客户端误判为断开。改在响应侧监听 close，且仅当响应尚未正常结束
  // （!res.writableEnded）时才视为客户端提前断开
  const abort = new AbortController();
  let clientDisconnected = false;
  const onResponseClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      abort.abort();
    }
  };
  res.on("close", onResponseClose);

  const startedAt = Date.now();
  try {
    const result = await deepseekWebSearch.searchDeepSeekWeb(normalizedQuery, { signal: abort.signal });
    if (clientDisconnected) return; // 客户端已断开，不再写响应
    console.log(
      `[web-search] provider=${result.provider} status=ok elapsedMs=${result.elapsedMs} sources=${result.sources.length}` +
      ` usage=${JSON.stringify(result.usage || {})} requestId=${requestId} character=${approval.character || "unknown"}`
    );
    res.json({ ok: true, result });
  } catch (err) {
    if (clientDisconnected) return;
    const code = err?.code && WEB_SEARCH_ERROR_STATUS[err.code] ? err.code : "WEB_SEARCH_UPSTREAM_ERROR";
    console.log(`[web-search] provider=deepseek status=error code=${code} elapsedMs=${Date.now() - startedAt} requestId=${requestId}`);
    fail(WEB_SEARCH_ERROR_STATUS[code], code, err?.message || "搜索失败");
  } finally {
    res.removeListener("close", onResponseClose);
  }
});

// ── API: MCP SendMessage（AI 主动向聊天室发消息）───────────
app.post("/api/mcp-send-message", (req, res) => {
  const { text, atTargets, threadId, requestId } = req.body;

  if (!text || !requestId) {
    return res.status(400).json({ error: "text 和 requestId 不能为空" });
  }

  if (text.length > 5000) {
    return res.status(400).json({ error: "消息长度不能超过 5000 字符" });
  }

  // 从已批准的审批记录中获取可信的身份信息（一次性消费 + toolName 绑定）
  const approval = consumeApproval(requestId, "SendMessage");
  if (!approval) {
    return res.status(403).json({ error: "无效、已过期或已使用的审批记录" });
  }

  const { browserSessionId, character, replyToMessageId } = approval;
  if (!replyToMessageId) {
    return res.status(409).json({ error: "当前不在可发送的 invoke 上下文" });
  }

  if (!getRoleConfig(character)) {
    return res.status(400).json({ error: `未知角色: ${character}` });
  }
  if (missionWorkflow?.hasSession(browserSessionId) && Array.isArray(atTargets) && atTargets.length) {
    return res.status(409).json({ error: "Mission 后续角色由工作流调度，atTargets 须为空" });
  }
  if (missionWorkflow?.hasSession(browserSessionId)) {
    const discussionStatus = missionWorkflow.discussionStatus?.(browserSessionId, replyToMessageId);
    if (discussionStatus != null && discussionStatus !== "claimed") {
      return res.status(409).json({ error: "讨论已结束或已取消，无法发送回复" });
    }
  }
  if (!consumeInvokeSendQuota(browserSessionId, character)) {
    return res.status(409).json({ error: "同一轮 invoke 只能成功发送一条消息；若首次发送失败，可根据错误原因修正后重试" });
  }

  try {
    const messageId = crypto.randomUUID();
    const mcpTimestamp = Date.now();

    // 链式上下文：
    // - 非空 atTargets: 向下一层召唤（最多 depth=2）
    // - 空 atTargets: 返回上一层父节点
    const chainContext = invokeChainCallers.get(`${browserSessionId}:${character}`) || null;
    const currentDepth = chainContext?.depth || 0;
    const currentLineage = Array.isArray(chainContext?.lineage) ? chainContext.lineage : [character];
    const providedThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
    // 服务端链上下文优先；客户端传入的 threadId 必须能用 replyTo 证实父子关系才沿用，
    // 否则视为新一轮召唤（下方以自身 id 开新线程），不再复用旧线程
    const contextThreadId = chainContext?.threadId
      || (providedThreadId && isThreadContinuation(readLogMessages(browserSessionId), providedThreadId, replyToMessageId)
        ? providedThreadId
        : null);
    // 去重：避免同一角色被重复召唤导致重复 invoke（同 key 回复还会互相搬运执行记录）
    const explicitTargets = Array.isArray(atTargets) ? [...new Set(atTargets)] : [];
    const parentFrame = getParentFrame({
      depth: currentDepth,
      lineage: currentLineage,
      threadId: contextThreadId,
    });
    const shouldReturnToParent = Boolean(parentFrame) && (explicitTargets.length === 0 || currentDepth >= MAX_DEPTH);
    const canDispatchChildren = explicitTargets.length > 0 && currentDepth < MAX_DEPTH;
    const aiMentions = explicitTargets.filter(
      (target) => target !== character && isMentionAllowedInSession(browserSessionId, target, { excludeCharacter: character })
    );
    const effectiveAiMentions = canDispatchChildren ? aiMentions : [];
    const effectiveThreadId = contextThreadId || (effectiveAiMentions.length > 0 ? messageId : null);
    const effectiveDepth = currentDepth;

    appendToLog(browserSessionId, {
      id: messageId,
      role: "assistant",
      character,
      text,
      ...(replyToMessageId && { replyTo: replyToMessageId }),
      timestamp: mcpTimestamp,
      source: "mcp-tool",
      ...(effectiveThreadId && { threadId: effectiveThreadId }),
      ...(effectiveDepth > 0 && { depth: effectiveDepth }),
      ...(effectiveAiMentions.length > 0 && { aiMentions: effectiveAiMentions }),
    });
    // 仅在回复成功写入聊天历史后计数：写盘失败时不能把本轮视为已回复。
    markMcpSend(browserSessionId, character);

    emitSSE(browserSessionId, "reply", {
      character,
      ...(replyToMessageId && { messageId: replyToMessageId }),
      replyId: messageId,
      text,
      timestamp: mcpTimestamp,
      source: "mcp-tool",
      ...(effectiveThreadId && { threadId: effectiveThreadId }),
      ...(effectiveDepth > 0 && { depth: effectiveDepth }),
      ...(effectiveAiMentions.length > 0 && { aiMentions: effectiveAiMentions }),
    });

    res.json({ ok: true, messageId });

    if (canDispatchChildren && effectiveAiMentions.length > 0) {
      const chainCounter = { count: 0 };
      dispatchAIMentions(browserSessionId, character, effectiveAiMentions, messageId, effectiveThreadId, effectiveDepth, chainCounter, messageId, currentLineage)
        .catch(err => console.error(`[mcp-send-message] 召唤链错误: ${err.message}`));
    } else if (shouldReturnToParent) {
      dispatchReturnToParent(browserSessionId, character, parentFrame, messageId, effectiveThreadId)
        .catch(err => console.error(`[mcp-send-message] 父节点回退错误: ${err.message}`));
    }
  } catch (err) {
    releaseInvokeSendQuota(browserSessionId, character);
    return res.status(500).json({ error: `发送失败: ${err.message}` });
  }
});

// ── API: 用户主动终止 AI 角色执行 ─────────────────────────
app.post("/api/abort-invoke", (req, res) => {
  const { browserSessionId, character, messageId } = req.body;
  if (!browserSessionId || !character) {
    return res.status(400).json({ error: "缺少 browserSessionId 或 character" });
  }
  const roleConfig = getRoleConfig(character);
  if (!roleConfig) {
    return res.status(400).json({ error: `未知角色: ${character}` });
  }
  const roleId = roleConfig.id || character;
  const abortKey = `${browserSessionId}:${roleId}`;
  const controllers = invokeAbortControllers.get(abortKey);
  const missionManaged = Boolean(missionWorkflow?.hasSession(browserSessionId));
  if (missionManaged && (typeof messageId !== "string" || !messageId.trim())) {
    return res.status(400).json({ error: "Mission 终止请求须指定 messageId" });
  }
  if (!controllers || controllers.size === 0) {
    if (missionManaged) {
      return res.status(409).json({ error: "终止请求与当前消息不匹配" });
    }
    return res.json({ ok: true, aborted: false, reason: "该角色当前没有活跃的 invoke" });
  }
  let targets = [...controllers];
  if (missionManaged) {
    targets = targets.filter((controller) =>
      controller.meta?.messageId === messageId || controller.meta?.discussionMessageId === messageId);
    if (targets.length === 0) {
      return res.status(409).json({ error: "终止请求与当前消息不匹配" });
    }
  }
  const kinds = new Set(targets.map((controller) => controller.meta?.kind || "normal"));
  const discussionOnly = missionManaged && kinds.size === 1 && kinds.has("discussion");
  if (missionManaged) {
    for (const controller of targets) {
      if (controller.meta?.kind === "discussion") {
        const targetMessageId = controller.meta.discussionMessageId || controller.meta.messageId;
        missionWorkflow?.cancelDiscussion(browserSessionId, targetMessageId);
      }
    }
    if (!discussionOnly) missionWorkflow?.pauseSession(browserSessionId);
  }
  // 终止对准当前调用（有 messageId 时只命中该父消息对应的 invoke）；普通会话仍终止该 key 下全部实例
  for (const controller of targets) controller.abort();
  console.log(`[用户终止] ${character} (${abortKey})，共 ${targets.length} 个 invoke 实例`);
  const active = activeThinking.get(getActiveThinkingKey(browserSessionId, character));
  if (!missionManaged || targets.some((controller) => controller.meta?.messageId === active?.messageId)) {
    clearActiveThinking(browserSessionId, character);
  }
  // 任务终止时一并清理该角色待审批的权限请求，前端待审批标识随之消失
  for (const [requestId, pending] of pendingPermissions) {
    if (pending.browserSessionId !== browserSessionId || pending.character !== character) continue;
    if (missionManaged && pending.messageId !== messageId) continue;
    clearTimeout(pending.timer);
    pendingPermissions.delete(requestId);
    updatePermissionInLog(browserSessionId, requestId, {
      status: "deny",
      resolutionMessage: "任务已被终止",
    });
    rememberResolvedPermission(requestId, "deny", "任务已被终止");
    emitSSE(browserSessionId, "permission-resolved", {
      requestId,
      behavior: "deny",
      message: "任务已被终止",
    });
    pending.resolve({ behavior: "deny", message: "任务已被终止" });
  }
  if (missionManaged) {
    // 使该消息尚未消费的回复许可失效，避免终止后迟到的 SendMessage 写入历史。
    for (const [requestId, approval] of approvedRequests) {
      if (approval.browserSessionId !== browserSessionId || approval.character !== character) continue;
      if (approval.replyToMessageId !== messageId) continue;
      approvedRequests.delete(requestId);
    }
  }
  emitSSE(browserSessionId, "abort", {
    character,
    ...(missionManaged ? { messageId } : {}),
  });
  res.json({ ok: true, aborted: true, ...(discussionOnly ? { discussion: true } : {}) });
});

// ── Skill API（只读）────────────────────────────────────────
app.get("/api/skills", (_req, res) => {
  const skills = getAllSkills().map((skill) => ({
    ...skill,
    bindings: getSkillBindings(skill.id),
  }));
  res.json({ skills, config: getSkillConfig() });
});

app.get("/api/skills/:id", (req, res) => {
  const skill = getSkillDetailById(req.params.id);
  if (!skill) {
    return res.status(404).json({ error: `Skill not found: ${req.params.id}` });
  }
  res.json({
    skill: {
      ...skill,
      bindings: getSkillBindings(skill.id),
    },
  });
});

app.get("/api/sessions/:sessionId/skill-traces", (req, res) => {
  const limit = Number.parseInt(String(req.query.limit || MAX_SKILL_TRACE_PER_SESSION), 10);
  res.json({ traces: getSkillTraces(req.params.sessionId, Number.isNaN(limit) ? MAX_SKILL_TRACE_PER_SESSION : limit) });
});

function closeServer() {
  missionWorkflow?.stop();
  cleanupMcpRegistrations();
  if (serverInstance) {
    serverInstance.close();
  }
}

// ── 启动服务 ──────────────────────────────────────────────
// 加载 Skill 系统
const MCP_TOOL_NAMES = [
  "mcp__permission__Bash", "mcp__permission__Read", "mcp__permission__Edit",
  "mcp__permission__Write", "mcp__permission__Glob", "mcp__permission__Grep",
  "mcp__permission__WebSearch", "mcp__permission__NotebookEdit",
];
const { errors: skillErrors } = loadSkills({
  knownMcpTools: MCP_TOOL_NAMES,
  knownRoles: roleStore.listRoles({ includeArchived: true }).map((role) => role.name),
});
printSkillStartupLog();

// Skill Error 级别问题阻断启动
if (skillErrors.length > 0) {
  console.error(`[Skill] 存在 ${skillErrors.length} 个 Error 级别问题，服务启动中止。`);
  process.exit(1);
}

// 服务启动时统一注册 Trae / Codex 的 MCP permission 服务器
initMcpRegistrations(String(PORT));

// 进程退出时清理 MCP 注册
process.on("SIGINT", () => { closeServer(); process.exit(0); });
process.on("SIGTERM", () => { closeServer(); process.exit(0); });

const serverInstance = app.listen(PORT, HOST, () => {
  const address = serverInstance.address();
  const actualPort = typeof address === "object" && address ? address.port : PORT;
  const bound = typeof address === "object" && address ? address.address : HOST;
  console.log(`AI Chat Arena 已启动: http://${bound}:${actualPort}`);
  missionWorkflow?.start();
  if (access.enabled) {
    const remoteHost = bound === "0.0.0.0" || bound === "::" ? "<本机IP>" : bound;
    const mode = access.hostExposed ? "跨设备模式已开启" : "已开启令牌门禁（仍只监听回环地址，适用于本机 TLS 反向代理对外发布）";
    console.log(`[访问控制] ${mode}，令牌${access.generated ? "为本次启动随机生成（重启后变化）" : "取自 ACCESS_TOKEN 环境变量"}`);
    console.log(`[访问控制] 访问地址: http://${remoteHost}:${actualPort}/?token=${access.token}`);
    console.log(`[访问控制] 内部回报地址: http://${process.env.PERMISSION_SERVER_HOST}:${actualPort}（permission-server / 工具结果回报，走内部令牌）`);
    console.log("[访问控制] 门禁启用后一律凭令牌访问（含本机浏览器与经反向代理的请求）；内部令牌仅限审批与回报路由");
    console.log("[访问控制] 令牌可读取全部会话历史与 chat-logs 中的完整文件快照，请勿外泄；如需防 DNS 重绑定可设置 ALLOWED_HOSTS");
  }
});

module.exports = {
  app,
  closeServer,
  serverInstance,
  accessConfig: access,
  __test: {
    roleStore,
    workspaceBrowserRoots: WORKSPACE_BROWSER_ROOTS,
    getRoleConfig,
    parseMentions,
    buildContextPrompt,
    buildSkillDecision,
    getSkillBindings,
    getSkillTraces,
    isMentionAllowedInSession,
    isThreadContinuation,
    readLogMessages,
    appendToLog,
    appendThinkingToLog,
    flushThinkingToLog,
    getThinkingLogKey,
    pendingThinkingLogs,
    pendingPermissions,
    storeApproval,
    invokeChainCallers,
    invokeDiscussionContexts,
    invokeQueues,
    enqueueInvoke,
    updateRoleRuntimeMetrics,
    refreshSessionRoleMetrics,
    emitSSE,
    setActiveThinking,
    listActiveThinking,
    ensureRoleSystemInitializedForTests() {
      ensureRoleSystemInitialized();
      return roleStore.listRoles({ includeArchived: true });
    },
    closeServer,
  },
};
