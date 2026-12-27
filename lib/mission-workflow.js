"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const git = require("./mission-git");

const stages = {
  design: { role: "architect", pool: "design", waiting: "待设计", running: "设计中" },
  development: { role: "developer", pool: "development", waiting: "待开发", running: "开发中" },
  acceptance: { role: "architect", pool: "development", waiting: "待 SE 验收", running: "SE 验收中" },
  commit: { role: "developer", pool: "development", waiting: "待提交", running: "提交中" },
  merge: { role: "architect", pool: "merge", waiting: "待合并", running: "合并中" },
};

const defaults = {
  architect: "", developer: "", design: 1, development: 1, merge: 1, interval: 30, retries: 3,
};

class MissionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const republishableExecutions = ["queued", "review", "blocked", "paused", "recover"];

function revisionOf(record) {
  return Number.isInteger(record?.revision) && record.revision > 1 ? record.revision : 1;
}

function missionRevision(mission) {
  return Number.isInteger(mission?.requirementRevision) && mission.requirementRevision > 1
    ? mission.requirementRevision : 1;
}

function required(value, name, max = 12_000) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max) throw new MissionError(`${name}须填写且最多 ${max} 字符`);
  return text;
}

const draftFields = [
  ["title", "标题", 150],
  ["requirement", "需求", 12_000],
  ["criteria", "验收标准", 12_000],
  ["directory", "目标代码目录", 3_000],
  ["branch", "目标分支", 3_000],
];

function draftSnapshot(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new MissionError("草稿数据格式无效");
  const snapshot = {};
  for (const [field, name, max] of draftFields) {
    const value = input[field];
    if (typeof value !== "string" || value.length > max) throw new MissionError(`${name}须为不超过 ${max} 字符的文本`);
    snapshot[field] = value;
  }
  return snapshot;
}

function draftView(row) {
  return { id: row.id, version: row.version, ...JSON.parse(row.data), createdAt: row.created_at, updatedAt: row.updated_at };
}

function configureRole(getRole, id) {
  const role = getRole(id);
  if (!role || role.archived) throw new MissionError("请选择有效的工作流角色");
  return role;
}

function dependencyIdsOf(mission) {
  return Array.isArray(mission.dependencyIds)
    ? mission.dependencyIds.filter((id) => typeof id === "string" && id) : [];
}

function view(mission) {
  const { active, contexts, outbox, version, ...data } = mission;
  return { ...data, skipHumanReview: mission.skipHumanReview === true };
}

function processIsAlive(pid, group) {
  if (!pid) return false;
  try {
    process.kill(group && process.platform !== "win32" ? -pid : pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function createMissionWorkflow(options) {
  const {
    storage, getRole, runRole, openSession, postEvent, resolveDirectory = (value) => value,
    runDiscussion, hasReply, hasChatReply, readMessages, getMessages, listMessages, readChatMessages,
    getChatMessages, loadMessages, findReply, repliesFor,
  } = options;
  const runDiscussionTask = typeof runDiscussion === "function"
    ? runDiscussion
    : (task) => runRole({ ...task, discussion: true });
  const { DatabaseSync } = require("node:sqlite");
  fs.mkdirSync(path.dirname(storage), { recursive: true });
  const db = new DatabaseSync(storage);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS mission (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, version INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mission_setting (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mission_draft (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL
    );
  `);
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mission_number (
        number INTEGER PRIMARY KEY AUTOINCREMENT,
        mission_id TEXT NOT NULL UNIQUE REFERENCES mission(id) ON DELETE CASCADE
      );
      INSERT INTO mission_number (mission_id)
      SELECT mission.id FROM mission
      LEFT JOIN mission_number ON mission_number.mission_id = mission.id
      WHERE mission_number.mission_id IS NULL
      ORDER BY mission.rowid ASC;
      CREATE TRIGGER IF NOT EXISTS mission_number_after_insert
      AFTER INSERT ON mission
      BEGIN
        INSERT INTO mission_number (mission_id) VALUES (NEW.id);
      END;
    `);
  });
  function withNumber(row) {
    if (!row) return null;
    const mission = JSON.parse(row.data);
    mission.number = Number.isInteger(row.number) ? row.number : null;
    if (!Array.isArray(mission.humanMessages)) mission.humanMessages = [];
    if (!Array.isArray(mission.discussions)) mission.discussions = [];
    if (!Array.isArray(mission.history)) mission.history = [];
    if (!Array.isArray(mission.outbox)) mission.outbox = [];
    if (!Array.isArray(mission.reviews)) mission.reviews = [];
    if (!Array.isArray(mission.completions)) mission.completions = [];
    if (!Array.isArray(mission.acceptanceTrees)) mission.acceptanceTrees = [];
    if (!Array.isArray(mission.requirementHistory)) mission.requirementHistory = [];
    if (!Number.isInteger(mission.requirementRevision) || mission.requirementRevision < 1) {
      mission.requirementRevision = 1;
    }
    for (const review of mission.reviews) {
      if (!Number.isInteger(review.revision) || review.revision < 1) review.revision = 1;
    }
    if (mission.followUpMissionId === undefined) mission.followUpMissionId = null;
    if (mission.previousMissionId === undefined) mission.previousMissionId = null;
    return mission;
  }
  function serialize(mission) {
    const { number, ...data } = mission;
    return JSON.stringify(data);
  }
  const queries = {
    list: db.prepare(
      "SELECT mission.data AS data, mission_number.number AS number FROM mission " +
      "LEFT JOIN mission_number ON mission_number.mission_id = mission.id ORDER BY mission.rowid DESC",
    ),
    get: db.prepare(
      "SELECT mission.data AS data, mission_number.number AS number FROM mission " +
      "LEFT JOIN mission_number ON mission_number.mission_id = mission.id WHERE mission.id = ?",
    ),
    insert: db.prepare("INSERT INTO mission VALUES (?, ?, ?, ?)"),
    update: db.prepare("UPDATE mission SET session_id = ?, version = ?, data = ? WHERE id = ? AND version = ?"),
    settings: db.prepare("SELECT data FROM mission_setting WHERE id = 1"),
    setSettings: db.prepare("INSERT INTO mission_setting VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data"),
    bySession: db.prepare("SELECT id FROM mission WHERE session_id = ?"),
    listDrafts: db.prepare("SELECT id, updated_at, data FROM mission_draft ORDER BY updated_at DESC, id ASC"),
    getDraft: db.prepare("SELECT id, version, created_at, updated_at, data FROM mission_draft WHERE id = ?"),
    insertDraft: db.prepare("INSERT INTO mission_draft VALUES (?, ?, ?, ?, ?)"),
    updateDraft: db.prepare(
      "UPDATE mission_draft SET data = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ? RETURNING id, version, created_at, updated_at, data",
    ),
    deleteDraft: db.prepare("DELETE FROM mission_draft WHERE id = ?"),
  };

  const localRuns = new Map();
  const localDiscussions = new Map();
  let enabled = false;
  let timer;
  let pendingScan;

  function dependencySummary(id, dependency) {
    if (!dependency) return { id, title: "前置 Mission 不可用", status: null, execution: null, number: null };
    return {
      id, title: dependency.title, status: dependency.status, execution: dependency.execution,
      number: Number.isInteger(dependency.number) ? dependency.number : null,
    };
  }

  function currentReviews(mission) {
    const revision = missionRevision(mission);
    return (mission.reviews || []).filter((review) =>
      revisionOf(review) === revision && review.superseded !== true);
  }

  function pendingReview(mission) {
    if (mission.execution !== "review") return null;
    const review = currentReviews(mission).at(-1);
    return review && !review.decision ? review : null;
  }

  function republishStatus(mission) {
    if (mission.active) {
      return {
        canRepublish: false,
        republishBlockedReason: "当前角色仍在运行，请先暂停并等待进程收尾后再修改需求",
      };
    }
    if (mission.execution === "done") {
      if (mission.followUpMissionId) {
        return { canRepublish: false, republishBlockedReason: "已存在后续 Mission，请在后续 Mission 中修改需求" };
      }
      return { canRepublish: true, republishBlockedReason: null };
    }
    if (republishableExecutions.includes(mission.execution)) {
      return { canRepublish: true, republishBlockedReason: null };
    }
    return { canRepublish: false, republishBlockedReason: "当前状态无法修改需求，请先暂停并等待进程收尾" };
  }

  function view(mission, index) {
    const { active, contexts, outbox, version, ...data } = mission;
    const dependencyIds = dependencyIdsOf(mission);
    const dependencies = dependencyIds.map((id) => {
      let dependency = null;
      if (index) {
        dependency = index.get(id);
      } else {
        const row = queries.get.get(id);
        if (row) {
          try { dependency = withNumber(row); } catch { dependency = null; }
        }
      }
      return dependencySummary(id, dependency);
    });
    return {
      ...data,
      requirementRevision: missionRevision(mission),
      requirementHistory: mission.requirementHistory || [],
      followUpMissionId: mission.followUpMissionId || null,
      previousMissionId: mission.previousMissionId || null,
      ...republishStatus(mission),
      skipHumanReview: mission.skipHumanReview === true,
      dependencyIds,
      dependencies,
    };
  }

  function parseDependencyIds(input) {
    const value = input?.dependencyIds;
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new MissionError("dependencyIds 须为字符串数组");
    const ids = [];
    const seen = new Set();
    for (const id of value) {
      if (typeof id !== "string" || !id.trim()) throw new MissionError("前置 Mission ID 须为非空字符串");
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    for (const id of ids) {
      if (!queries.get.get(id)) throw new MissionError(`前置 Mission 不存在：${id}`);
    }
    return ids;
  }

  function all() {
    return queries.list.all().map(withNumber);
  }

  function get(id) {
    const row = queries.get.get(id);
    if (!row) throw new MissionError("Mission 不存在", 404);
    return withNumber(row);
  }

  // 服务端内部查询：按浏览器会话 ID 与角色 ID 读取 Mission 最近保存的 Codex 线程。
  // 普通会话返回 undefined；Mission 尚无线程或保存的是其他 CLI 的线程返回 null。
  function codexThreadId(sessionId, roleId) {
    if (typeof sessionId !== "string" || !sessionId) return undefined;
    const row = queries.bySession.get(sessionId);
    if (!row) return undefined;
    const saved = get(row.id).contexts?.[roleId];
    if (!saved || typeof saved.id !== "string" || !saved.id) return null;
    const key = typeof saved.key === "string" ? saved.key : "";
    const separator = key.indexOf(":");
    const cliPrefix = separator > 0 ? key.slice(0, separator) : "";
    if (cliPrefix && cliPrefix !== "codex") return null;
    return saved.id;
  }

  function save(mission, { touch = true } = {}) {
    const previous = mission.version;
    mission.version++;
    if (touch) mission.updatedAt = Date.now();
    if (!queries.update.run(mission.sessionId, mission.version, serialize(mission), mission.id, previous).changes) {
      throw new MissionError("Mission 已更新，请刷新", 409);
    }
  }

  function transaction(callback) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function listDrafts() {
    return queries.listDrafts.all().map((row) => {
      const data = JSON.parse(row.data);
      return { id: row.id, title: typeof data.title === "string" ? data.title : "", updatedAt: row.updated_at };
    });
  }

  function getDraft(id) {
    const row = queries.getDraft.get(id);
    if (!row) throw new MissionError("草稿不存在", 404);
    return draftView(row);
  }

  function createDraft(input) {
    const snapshot = draftSnapshot(input);
    const id = randomUUID();
    const now = Date.now();
    queries.insertDraft.run(id, 1, now, now, JSON.stringify(snapshot));
    return { id, version: 1, ...snapshot, createdAt: now, updatedAt: now };
  }

  function updateDraft(id, input) {
    const snapshot = draftSnapshot(input);
    if (!Number.isInteger(input?.version) || input.version < 1) throw new MissionError("草稿版本无效");
    const now = Date.now();
    const row = queries.updateDraft.get(JSON.stringify(snapshot), now, id, input.version);
    if (row) return draftView(row);
    if (!queries.getDraft.get(id)) throw new MissionError("草稿不存在", 404);
    throw new MissionError("草稿已更新，请重新加载", 409);
  }

  function deleteDraft(id) {
    return queries.deleteDraft.run(id).changes > 0;
  }

  function settings() {
    const row = queries.settings.get();
    return row ? { ...defaults, ...JSON.parse(row.data) } : { ...defaults };
  }

  function setSettings(input) {
    const config = {};
    for (const kind of ["architect", "developer"]) config[kind] = configureRole(getRole, input[kind]).id;
    for (const [key, low, high] of [["design", 1, 20], ["development", 1, 20], ["merge", 1, 20], ["interval", 5, 3600], ["retries", 0, 20]]) {
      const value = Number(input[key] ?? settings()[key]);
      if (!Number.isInteger(value) || value < low || value > high) throw new MissionError(`${key} 须为 ${low} 至 ${high} 之间的整数`);
      config[key] = value;
    }
    queries.setSettings.run(JSON.stringify(config));
    schedule();
    wake();
    return config;
  }

  function event(mission, text, roleId = null) {
    const entry = { id: randomUUID(), text, roleId, timestamp: Date.now() };
    mission.history.push(entry);
    mission.outbox.push(entry);
    return entry;
  }

  function isChatEntry(entry) {
    return entry?.source === "human" || entry?.source === "discussion-error";
  }

  // 投递 outbox：按顺序投递，失败时保留该条及后续事件由扫描器补发；已存在聊天日志的事件按 ID 幂等移除。
  function flush(mission, { touch = null } = {}) {
    if (!mission.sessionId || !mission.outbox.length) return;
    let delivered = 0;
    for (const entry of mission.outbox) {
      try {
        postEvent(mission.sessionId, entry);
        delivered++;
      } catch {
        break;
      }
    }
    if (!delivered) return;
    const onlyChatDelivered = mission.outbox.slice(0, delivered).every(isChatEntry);
    mission.outbox = mission.outbox.slice(delivered);
    save(mission, { touch: onlyChatDelivered ? false : (touch === null ? true : touch) });
  }

  function deliverOutbox(missionId, options = {}) {
    const mission = get(missionId);
    if (!mission.sessionId || !mission.outbox.length) return;
    try {
      openSession(mission);
    } catch {
      return;
    }
    flush(mission, options);
  }

  function setTask(mission, stage) {
    mission.stage = stage;
    mission.status = stages[stage].waiting;
    mission.execution = "queued";
    mission.attempts = 0;
    mission.nextAt = Date.now();
    mission.error = null;
    delete mission.recovery;
  }

  function insertPublished({
    title, requirement, criteria, repo, roles, dependencyIds, skipHumanReview,
    previousMissionId = null, eventText,
  }) {
    const mission = {
      id: randomUUID(), sessionId: null, version: 0,
      title, requirement, criteria,
      requirementRevision: 1, requirementHistory: [],
      repo, roles: { ...roles },
      dependencyIds,
      skipHumanReview: skipHumanReview === true,
      followUpMissionId: null,
      previousMissionId: previousMissionId || null,
      active: null, history: [], outbox: [], humanMessages: [], reviews: [], completions: [], acceptanceTrees: [],
      contexts: {}, createdAt: Date.now(), updatedAt: Date.now(),
    };
    mission.paths = git.missionPaths(repo, mission.id, 1);
    setTask(mission, "design");
    event(
      mission,
      eventText || `发布 Mission「${mission.title}」\n\n${mission.requirement}\n\n验收标准\n${mission.criteria}`,
    );
    queries.insert.run(mission.id, null, 0, serialize(mission));
    return get(mission.id);
  }

  function publish(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new MissionError("发布内容无效");
    let skipHumanReview = false;
    if (Object.prototype.hasOwnProperty.call(input, "skipHumanReview")) {
      if (typeof input.skipHumanReview !== "boolean") throw new MissionError("skipHumanReview 须为布尔值");
      skipHumanReview = input.skipHumanReview;
    }
    const config = settings();
    configureRole(getRole, config.architect);
    configureRole(getRole, config.developer);
    const repo = git.target(resolveDirectory(required(input.directory, "目标代码目录", 3000)), input.branch);
    const dependencyIds = parseDependencyIds(input);
    const created = insertPublished({
      title: required(input.title, "标题", 150),
      requirement: required(input.requirement, "需求"),
      criteria: required(input.criteria, "验收标准"),
      repo,
      roles: { architect: config.architect, developer: config.developer },
      dependencyIds,
      skipHumanReview,
    });
    wake();
    return view(created);
  }

  function updateTarget(id, input) {
    const mission = get(id);
    if (mission.sessionId || mission.active) throw new MissionError("目标配置已锁定", 409);
    mission.repo = git.target(resolveDirectory(required(input.directory, "目标代码目录", 3000)), input.branch);
    mission.paths = git.missionPaths(mission.repo, mission.id, missionRevision(mission));
    setTask(mission, "design");
    event(mission, `更新目标为 ${mission.repo.directory} @ ${mission.repo.branch}`);
    save(mission);
    wake();
    return view(mission);
  }

  function archiveVersion(mission, now) {
    const revision = missionRevision(mission);
    const nextRevision = revision + 1;
    for (const review of mission.reviews) {
      if (revisionOf(review) === revision && !review.superseded && !review.decision) {
        review.superseded = true;
        review.supersededAt = now;
        review.supersededByRevision = nextRevision;
      }
    }
    mission.requirementHistory.push({
      revision,
      requirement: mission.requirement,
      criteria: mission.criteria,
      paths: { ...mission.paths },
      acceptanceTrees: [...(mission.acceptanceTrees || [])],
      archivedAt: now,
      reviewIds: mission.reviews.filter((review) => revisionOf(review) === revision).map((review) => review.id),
    });
    mission.requirementRevision = nextRevision;
    for (const key of [
      "approvedDesign", "approvedHead", "candidate", "acceptanceNote", "deliveredHead",
      "mergeBase", "integration", "conflict", "devBase", "roundBase", "devTreeReady", "recovery",
    ]) {
      delete mission[key];
    }
    mission.acceptanceTrees = [];
    mission.contexts = {};
    return nextRevision;
  }

  function parseRepublishInput(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new MissionError("重新发布内容无效");
    const requirement = required(input.requirement, "需求");
    const criteria = required(input.criteria, "验收标准");
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new MissionError("expectedRevision 须为正整数");
    }
    return { requirement, criteria, expectedRevision: input.expectedRevision };
  }

  function sameRepository(previous, repo) {
    return repo.root === previous.root && repo.commonDir === previous.commonDir && repo.subdir === previous.subdir;
  }

  function resolveRepublishRepo(mission) {
    git.checkRepository(mission.repo);
    const repo = git.target(mission.repo.directory, mission.repo.branch);
    if (!sameRepository(mission.repo, repo)) {
      throw new MissionError("目标仓库已变更，无法重新发布", 409);
    }
    return repo;
  }

  function republish(id, input) {
    const { requirement, criteria, expectedRevision } = parseRepublishInput(input);
    let result;
    transaction(() => {
      const mission = get(id);
      if (missionRevision(mission) !== expectedRevision) {
        throw new MissionError("需求版本已更新，请刷新后重试", 409);
      }
      if (mission.active) {
        throw new MissionError("当前角色仍在运行，请先暂停并等待进程收尾", 409);
      }
      if (mission.execution !== "done" && !republishableExecutions.includes(mission.execution)) {
        throw new MissionError("当前状态无法重新发布需求", 409);
      }
      // 合并阶段已获批提交可能已在目标分支上，先沿用合并完成逻辑确认，再按已完成条目发布后续 Mission。
      if (mission.execution !== "done" && mission.stage === "merge" && mission.approvedHead) {
        let latest;
        let contains;
        try {
          latest = git.commit(mission.repo.root, mission.repo.ref);
          contains = git.includes(mission.repo, mission.approvedHead, latest);
        } catch {
          throw new MissionError("无法确认合并状态，请稍后重试", 409);
        }
        if (contains) {
          merged(mission, mission.roles[stages.merge.role] || mission.roles.architect || null, latest);
        }
      }
      if (mission.execution === "done" && mission.followUpMissionId) {
        throw new MissionError("已存在后续 Mission，请在后续 Mission 中修改需求", 409);
      }
      if (mission.requirement === requirement && mission.criteria === criteria) {
        throw new MissionError("需求内容未变化，无需重新发布", 409);
      }
      const now = Date.now();
      if (mission.execution === "done") {
        configureRole(getRole, mission.roles.architect);
        configureRole(getRole, mission.roles.developer);
        const repo = resolveRepublishRepo(mission);
        const follow = insertPublished({
          title: mission.title,
          requirement,
          criteria,
          repo,
          roles: mission.roles,
          dependencyIds: dependencyIdsOf(mission),
          skipHumanReview: mission.skipHumanReview === true,
          previousMissionId: mission.id,
          eventText: `发布后续 Mission「${mission.title}」（第 1 版）\n\n${requirement}\n\n验收标准\n${criteria}`,
        });
        mission.followUpMissionId = follow.id;
        event(mission, `已发布后续 Mission #${follow.number}「${follow.title}」`);
        save(mission);
        result = follow;
        return;
      }
      const repo = resolveRepublishRepo(mission);
      mission.repo = repo;
      const revision = archiveVersion(mission, now);
      mission.requirement = requirement;
      mission.criteria = criteria;
      mission.paths = git.missionPaths(mission.repo, mission.id, revision);
      setTask(mission, "design");
      event(
        mission,
        `重新发布 Mission「${mission.title}」（第 ${revision} 版）\n\n${requirement}\n\n验收标准\n${criteria}`,
      );
      save(mission);
      result = mission;
    });
    wake();
    return view(result);
  }

  function addCompletion(mission, kind, roleId) {
    if (!mission.completions.some((entry) => entry.kind === kind && entry.roleId === roleId)) {
      mission.completions.push({ kind, roleId, at: Date.now() });
    }
  }

  function applyDecision(mission, review, decision, comment = "", source) {
    review.decision = decision;
    review.comment = comment;
    review.decidedAt = Date.now();
    if (source) review.decisionSource = source;
    if (review.kind === "design" && decision === "pass") {
      addCompletion(mission, "design", review.roleId);
      mission.approvedDesign = review.id;
      setTask(mission, "development");
    } else if (review.kind === "final" && decision === "pass") {
      mission.approvedHead = review.head;
      delete mission.conflict;
      setTask(mission, "merge");
    } else if (review.kind === "design") {
      setTask(mission, "design");
    } else {
      mission.roundBase = review.head;
      setTask(mission, "development");
    }
    const label = review.kind === "design" ? "方案评审" : "最终验收";
    const outcome = source === "automatic" ? "免评审 · 自动通过" : decision === "pass" ? "Pass" : "打回";
    event(mission, `${label} ${outcome}${comment ? "\n\n" + comment : ""}`);
  }

  function createReview(mission, kind, data) {
    const review = {
      id: randomUUID(), kind, revision: missionRevision(mission), ...data,
      createdAt: Date.now(), decision: null,
    };
    mission.reviews.push(review);
    if (mission.skipHumanReview === true) {
      applyDecision(mission, review, "pass", "", "automatic");
    } else {
      mission.status = kind === "design" ? "待方案评审" : "完成待铲屎官验收";
      mission.execution = "review";
    }
    return review;
  }

  function decide(id, reviewId, input) {
    const mission = transaction(() => {
      const m = get(id);
      const review = currentReviews(m).at(-1);
      if (m.execution !== "review" || review?.id !== reviewId || review.decision) {
        throw new MissionError("评审已失效或处理", 409);
      }
      if (!["pass", "return"].includes(input.decision)) throw new MissionError("请选择 Pass 或打回");
      const comment = input.decision === "return" ? required(input.comment, "打回意见") : "";
      applyDecision(m, review, input.decision, comment);
      save(m);
      return m;
    });
    wake();
    return view(mission);
  }

  function updateReviewPolicy(id, input) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        !Object.prototype.hasOwnProperty.call(input, "skipHumanReview") ||
        typeof input.skipHumanReview !== "boolean") {
      throw new MissionError("skipHumanReview 须为布尔值");
    }
    const next = input.skipHumanReview;
    let changed = false;
    const mission = transaction(() => {
      const m = get(id);
      if (m.status === "已完成" || m.execution === "done") throw new MissionError("Mission 已完成，无法修改免评审配置", 409);
      if ((m.skipHumanReview === true) === next) return m;
      m.skipHumanReview = next;
      changed = true;
      event(m, next ? "已开启免评审：后续人工评审节点将自动通过" : "已关闭免评审：后续人工评审节点需要人工处理");
      if (next && m.execution === "review") {
        const review = currentReviews(m).at(-1);
        if (review && !review.decision) applyDecision(m, review, "pass", "", "automatic");
      }
      save(m);
      return m;
    });
    if (changed) wake();
    return view(mission);
  }

  function block(mission, message) {
    mission.execution = "blocked";
    mission.error = message;
    event(mission, "执行阻塞\n\n" + message);
  }

  function retry(id, roleId) {
    const mission = get(id);
    if (mission.active || !["blocked", "paused", "recover"].includes(mission.execution)) throw new MissionError("当前任务无法重试", 409);
    if (roleId) mission.roles[stages[mission.stage].role] = configureRole(getRole, roleId).id;
    setTask(mission, mission.stage);
    event(mission, "重新调度任务");
    save(mission);
    wake();
    return view(mission);
  }

  function pause(id) {
    const mission = get(id);
    if (!["queued", "running", "recover"].includes(mission.execution)) throw new MissionError("当前任务无法暂停", 409);
    mission.execution = "paused";
    event(mission, "任务已暂停");
    save(mission);
    localRuns.get(mission.id)?.abort();
    wake();
    return view(mission);
  }

  function mergeTargetState(mission) {
    const latest = git.commit(mission.repo.root, mission.repo.ref);
    if (git.includes(mission.repo, mission.approvedHead, latest)) return { status: "merged", latest };
    git.checkTargetAvailable(mission.repo);
    const result = git.mergeTree(mission.repo, latest, mission.approvedHead);
    if (!result.clean) return { status: "conflict", latest, paths: result.conflicts };
    return { status: "clean", latest, tree: result.tree };
  }

  function applyConflictFallback(mission, { target, paths = [], reason, roleId = null }) {
    if (mission.stage !== "merge" || !mission.approvedHead) return false;
    const oldApproved = mission.approvedHead;
    if (mission.mergeBase) mission.integration = { base: mission.mergeBase, head: oldApproved };
    const conflicts = [...new Set(paths)];
    mission.conflict = {
      base: oldApproved, target, paths: conflicts, branch: mission.repo.branch, reason,
    };
    mission.roundBase = oldApproved;
    mission.devBase = target;
    delete mission.candidate;
    delete mission.acceptanceNote;
    delete mission.deliveredHead;
    delete mission.approvedHead;
    delete mission.mergeBase;
    setTask(mission, "development");
    const lines = [
      "合并冲突，已回退到开发阶段",
      `目标分支：${mission.repo.branch}`,
      `基线：${oldApproved}`,
      `冲突目标：${target}`,
      `恢复原因：${reason}`,
    ];
    if (conflicts.length) lines.push(`冲突路径：${conflicts.join("、")}`);
    event(mission, lines.join("\n"), roleId);
    return true;
  }

  function recover(mission, message) {
    delete mission.recovery;
    const stage = stages[mission.stage];
    if (mission.stage === "merge" && mission.approvedHead) {
      let state = null;
      try {
        state = mergeTargetState(mission);
      } catch {
        state = null;
      }
      if (state?.status === "merged") {
        merged(mission, mission.active?.roleId || mission.roles[stages[mission.stage].role] || null, state.latest);
        return;
      }
      if (state?.status === "conflict") {
        applyConflictFallback(mission, {
          target: state.latest, paths: state.paths, reason: "合并失败恢复时确认目标分支冲突",
        });
        return;
      }
    }
    if (mission.attempts > settings().retries) {
      block(mission, message + "。自动恢复次数已用尽。");
      return;
    }
    mission.execution = "recover";
    mission.error = message;
    mission.nextAt = Date.now() + Math.min(60_000, 1000 * (2 ** mission.attempts));
    event(mission, `${stage.running}等待恢复（尝试 ${mission.attempts}）\n\n${message}`);
  }

  function merged(mission, roleId, head) {
    mission.status = "已完成";
    mission.execution = "done";
    mission.mergedHead = head;
    mission.cleanup = "待清理";
    mission.error = null;
    addCompletion(mission, "merge", roleId);
    event(mission, `目标分支 ${mission.repo.branch} 已包含获批提交，等待清理工作树。`);
  }

  function cleanup(mission) {
    if (mission.execution !== "done" || mission.active || mission.cleanup !== "待清理") return;
    try {
      const versions = [];
      for (const entry of mission.requirementHistory || []) {
        if (entry?.paths) {
          versions.push({ paths: entry.paths, acceptanceTrees: entry.acceptanceTrees || [] });
        }
      }
      versions.push({ paths: mission.paths, acceptanceTrees: mission.acceptanceTrees || [] });
      const seen = new Set();
      const remove = (directory, branch) => {
        if (!directory) return;
        const key = directory + "\0" + (branch || "");
        if (seen.has(key)) return;
        seen.add(key);
        git.removeTree(mission.repo, directory, branch);
      };
      for (const version of versions) {
        remove(version.paths.development, version.paths.feature);
        remove(version.paths.integration);
        remove(version.paths.design);
        for (const tree of version.acceptanceTrees) remove(tree);
      }
      mission.cleanup = "已清理";
      mission.cleanedAt = Date.now();
      mission.cleanupError = null;
      event(mission, "Mission worktree 已移除");
    } catch (error) {
      mission.cleanup = "清理待处理";
      mission.cleanupError = error.message;
      event(mission, "worktree 清理待处理\n\n" + error.message);
    }
    save(mission);
  }

  function retryCleanup(id) {
    const mission = get(id);
    if (mission.execution !== "done" || mission.cleanup !== "清理待处理") throw new MissionError("当前无待重试的清理任务", 409);
    mission.cleanup = "待清理";
    save(mission);
    wake();
    return view(mission);
  }

  function prepare(mission) {
    const { repo, paths, stage } = mission;
    if (stage === "design") {
      git.ensureTree(repo, paths.design, repo.base);
      return { tree: paths.design, cwd: git.workDirectory(repo, paths.design) };
    }
    if (stage === "merge") {
      const state = mergeTargetState(mission);
      if (state.status === "merged") {
        merged(mission, mission.active?.roleId || mission.roles[stages[mission.stage].role] || null, state.latest);
        return null;
      }
      if (state.status === "conflict") {
        applyConflictFallback(mission, {
          target: state.latest, paths: state.paths, reason: "合并派发预检确认目标分支与获批提交冲突",
        });
        mission.active.reply = { requestId: "merge-conflict-development" };
        return null;
      }
      const latest = state.latest;
      git.ensureTree(repo, paths.integration, latest);
      const previous = mission.integration ||
        (mission.mergeBase && mission.approvedHead ? { base: mission.mergeBase, head: mission.approvedHead } : undefined);
      mission.mergeBase = git.prepareIntegration(repo, paths.integration, latest, mission.approvedHead, previous);
      mission.integration = { base: latest, head: mission.approvedHead };
      return { tree: paths.integration, cwd: paths.integration };
    }
    if (!mission.devBase) {
      mission.devBase = git.target(repo.directory, repo.branch).base;
      mission.roundBase = mission.devBase;
      save(mission);
    }
    if (stage === "development" && !mission.devTreeReady) {
      git.ensureTree(repo, paths.development, mission.devBase, paths.feature);
      mission.devTreeReady = true;
      save(mission);
    }
    git.checkDevelopment(repo, paths.development, paths.feature);
    if (stage === "acceptance") {
      const candidate = mission.candidate;
      const tree = git.prepareAcceptance(
        repo, mission.id, candidate.tree, candidate.parents || [candidate.base], missionRevision(mission),
      );
      if (!mission.acceptanceTrees.includes(tree)) mission.acceptanceTrees.push(tree);
      return { tree, cwd: git.workDirectory(repo, tree) };
    }
    return { tree: paths.development, cwd: git.workDirectory(repo, paths.development) };
  }

  function access(runId) {
    const local = localRuns.get(runId);
    if (!local) throw new MissionError("Mission 执行已结束或凭证无效", 403);
    const mission = get(local.missionId);
    if (mission.active?.id !== runId) throw new MissionError("Mission 执行已过期", 409);
    return mission;
  }

  function recentHumanMessages(mission) {
    const list = Array.isArray(mission.humanMessages) ? mission.humanMessages : [];
    const revision = missionRevision(mission);
    return list.filter((entry) => revisionOf(entry) === revision).slice(-5).map((entry) => ({
      id: entry.id,
      text: entry.text,
      timestamp: entry.timestamp,
      stage: entry.stage,
    }));
  }

  function recoveryContext(mission, stage) {
    const recovery = mission.recovery;
    if (!recovery || recovery.stage !== stage) return null;
    return {
      stage: recovery.stage,
      messageId: recovery.messageId,
      text: recovery.text,
      timestamp: recovery.timestamp,
      blockedReason: recovery.blockedReason,
    };
  }

  function context(mission) {
    const { active } = mission;
    return {
      id: mission.id, number: mission.number, title: mission.title, requirement: mission.requirement, criteria: mission.criteria,
      requirementRevision: missionRevision(mission),
      sessionId: mission.sessionId, status: mission.status, stage: active.stage, execution: mission.execution,
      roleId: active.roleId, directory: active.cwd, worktree: active.tree,
      feature: mission.paths.feature, branch: mission.repo.branch, mergeBase: mission.mergeBase,
      approvedHead: mission.approvedHead, candidate: mission.candidate, conflict: mission.conflict,
      design: currentReviews(mission).find((review) => review.id === mission.approvedDesign)?.markdown,
      previousAttempt: mission.error,
      comments: currentReviews(mission).filter((review) => review.comment).map((review) => review.comment),
      acceptanceNote: mission.acceptanceNote,
      humanMessages: recentHumanMessages(mission),
      recovery: recoveryContext(mission, active.stage),
      allowedActions: active.reply ? [] : [active.stage, "blocked"],
    };
  }

  function configuredRoleEntries(mission) {
    const ids = [...new Set(Object.values(mission.roles || {}).filter((id) => typeof id === "string" && id))];
    return ids.map((id) => {
      let role = null;
      try { role = getRole(id); } catch { role = null; }
      return { id, role };
    });
  }

  function roleNameOf(entry) {
    return entry.role?.name || entry.id;
  }

  function resolveMissionTarget(mission, text) {
    const configured = configuredRoleEntries(mission);
    const trimmed = text.replace(/^\s+/, "");
    if (trimmed.startsWith("@")) {
      const ordered = [...configured].sort((left, right) =>
        roleNameOf(right).length - roleNameOf(left).length);
      for (const entry of ordered) {
        const name = roleNameOf(entry);
        if (!name || !trimmed.startsWith("@" + name)) continue;
        const rest = trimmed.slice(name.length + 1);
        if (rest === "" || /^\s/.test(rest)) {
          if (!entry.role || entry.role.archived || (entry.role.id && entry.role.id !== entry.id)) {
            throw new MissionError(`角色 @${name} 不可用，请选择其他可用角色`);
          }
          return { id: entry.id, role: entry.role };
        }
      }
      const tokenMatch = /^@([^\s@]+)(?=\s|$)/.exec(trimmed);
      if (tokenMatch && tokenMatch[1] !== "所有人") {
        const names = configured.map(roleNameOf).filter(Boolean);
        throw new MissionError(`未找到可用的 Mission 角色 @${tokenMatch[1]}，可选角色：${names.join("、") || "无"}`);
      }
    }
    if (mission.active && mission.active.stage === mission.stage && mission.active.roleId) {
      let activeRole = null;
      try { activeRole = getRole(mission.active.roleId); } catch { activeRole = null; }
      if (activeRole && !activeRole.archived && (!activeRole.id || activeRole.id === mission.active.roleId)) {
        return { id: mission.active.roleId, role: activeRole };
      }
    }
    const stage = stages[mission.stage];
    const stageRoleId = stage ? mission.roles?.[stage.role] : null;
    if (stageRoleId) {
      let role = null;
      try { role = getRole(stageRoleId); } catch { role = null; }
      if (role && !role.archived && (!role.id || role.id === stageRoleId)) return { id: stageRoleId, role };
    }
    throw new MissionError("当前阶段角色不可用，请选择其他可用角色");
  }

  function findDiscussion(mission, messageId) {
    return (mission.discussions || []).find((entry) => entry.messageId === messageId) || null;
  }

  function updateDiscussion(mission, messageId, status, patch = {}) {
    const discussion = findDiscussion(mission, messageId);
    if (discussion) Object.assign(discussion, { status, ...patch });
    const human = (mission.humanMessages || []).find((entry) => entry.id === messageId);
    if (human) {
      human.discussionStatus = status;
      if (patch.error) human.discussionError = patch.error;
      if (patch.runId) human.discussionRunId = patch.runId;
      if (patch.completedAt) human.discussionCompletedAt = patch.completedAt;
    }
    return discussion;
  }

  function chatMessagesOf(sessionId, messageId) {
    const readers = [readMessages, getMessages, listMessages, readChatMessages, getChatMessages, loadMessages];
    for (const reader of readers) {
      if (typeof reader !== "function") continue;
      try {
        const result = reader(sessionId, messageId);
        if (Array.isArray(result)) return result;
      } catch { /* ignore */ }
    }
    return [];
  }

  function hasReplyProbe() {
    return [hasReply, hasChatReply, readMessages, getMessages, listMessages, readChatMessages,
      getChatMessages, loadMessages, findReply, repliesFor].some((item) => typeof item === "function");
  }

  function replyExists(sessionId, messageId) {
    if (!sessionId || !messageId) return false;
    for (const checker of [hasReply, hasChatReply]) {
      if (typeof checker !== "function") continue;
      try { if (checker(sessionId, messageId)) return true; } catch { /* ignore */ }
    }
    const directReaders = [findReply, repliesFor];
    for (const reader of directReaders) {
      if (typeof reader !== "function") continue;
      try {
        const result = reader(sessionId, messageId);
        if (result === true) return true;
        if (result && typeof result === "object" &&
            (result.replyTo === messageId || result.messageId === messageId || result.id)) return true;
        if (Array.isArray(result) && result.length > 0) return true;
      } catch { /* ignore */ }
    }
    const messages = chatMessagesOf(sessionId, messageId);
    return messages.some((entry) =>
      entry && entry.replyTo === messageId && (entry.role === "assistant" || entry.source === "mcp-tool"));
  }

  function pushDiscussionErrorEntry(mission, discussion, message) {
    const entry = {
      id: randomUUID(),
      source: "discussion-error",
      replyTo: discussion.messageId,
      messageId: discussion.messageId,
      roleId: discussion.roleId,
      character: discussion.roleName || discussion.roleId,
      error: message,
      timestamp: Date.now(),
    };
    mission.outbox.push(entry);
    return entry;
  }

  function discussionTaskContext(mission, discussion, role) {
    const revision = revisionOf(discussion);
    const human = (mission.humanMessages || []).find((entry) => entry.id === discussion.messageId);
    const sameRevision = (mission.humanMessages || []).filter((entry) => revisionOf(entry) === revision);
    const chatMessages = chatMessagesOf(mission.sessionId, discussion.messageId);
    const recent = sameRevision.slice(-5).map((entry) => ({
      id: entry.id,
      text: entry.text,
      timestamp: entry.timestamp,
      stage: entry.stage,
      blockedReason: entry.blockedReason ?? null,
      roleId: entry.roleId || entry.targetRoleId || null,
      replies: chatMessages
        .filter((message) => message && message.replyTo === entry.id && message.role === "assistant")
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
      stage: discussion.stage,
      execution: mission.execution,
      blockedReason: discussion.blockedReason ?? null,
      error: mission.error || null,
      roleId: discussion.roleId,
      roleName: role.name,
      message: {
        id: discussion.messageId,
        text: human?.text || "",
        timestamp: human?.timestamp ?? discussion.queuedAt,
        stage: discussion.stage,
        blockedReason: discussion.blockedReason ?? null,
        revision,
        roleId: discussion.roleId,
        roleName: role.name,
      },
      recentQa: recent,
    };
  }

  function finishDiscussion(missionId, messageId, runId, error, result, aborted) {
    let deliverId = null;
    try {
      const outcome = transaction(() => {
        const mission = get(missionId);
        const discussion = findDiscussion(mission, messageId);
        if (!discussion || discussion.runId !== runId) return null;
        if (discussion.status === "cancelled") {
          if (replyExists(mission.sessionId, messageId)) {
            updateDiscussion(mission, messageId, "completed", { completedAt: Date.now() });
            save(mission, { touch: false });
          }
          return null;
        }
        if (discussion.status !== "claimed") return null;
        const at = Date.now();
        const probeAvailable = hasReplyProbe();
        const replied = replyExists(mission.sessionId, messageId)
          || (!probeAvailable && (result?.usedMcpSendMessage === true || result?.replied === true));
        if (replied) {
          updateDiscussion(mission, messageId, "completed", { completedAt: at });
          save(mission, { touch: false });
          return null;
        }
        if (aborted || error?.invokeAborted || error?.aborted) {
          updateDiscussion(mission, messageId, "cancelled", { completedAt: at });
          save(mission, { touch: false });
          return null;
        }
        let status = "error";
        let message;
        if (error?.code === "DISCUSSION_STALE_REVISION") {
          status = "superseded";
          message = error.message || "需求版本已更新，请按新版本提问";
        } else if (error) {
          message = error.message || "讨论失败";
        } else {
          message = "角色未回复讨论";
        }
        updateDiscussion(mission, messageId, status, { completedAt: at, error: message });
        pushDiscussionErrorEntry(mission, discussion, message);
        save(mission, { touch: false });
        return mission.id;
      });
      deliverId = outcome;
    } catch (finishError) {
      console.error("[mission] 讨论收尾失败: " + finishError.message);
    }
    if (deliverId) deliverOutbox(deliverId, { touch: false });
  }

  function dispatchDiscussion(mission, discussion, runId) {
    const controller = new AbortController();
    localDiscussions.set(runId, { missionId: mission.id, messageId: discussion.messageId, controller });
    const taskBase = {
      kind: "discussion",
      type: "discussion",
      mode: "discussion",
      discussion: true,
      missionId: mission.id,
      sessionId: mission.sessionId,
      messageId: discussion.messageId,
      runId,
      threadId: discussion.messageId,
      stage: discussion.stage,
      blockedReason: discussion.blockedReason ?? null,
      requirementRevision: revisionOf(discussion),
      roleId: discussion.roleId,
      signal: controller.signal,
    };
    (async () => {
      let error = null;
      let result = null;
      try {
        const role = configureRole(getRole, discussion.roleId);
        try { openSession(mission); } catch { /* ignore */ }
        const context = discussionTaskContext(mission, discussion, role);
        result = await runDiscussionTask({
          ...taskBase, role, roleName: role.name, context,
        });
      } catch (err) {
        error = err;
      } finally {
        localDiscussions.delete(runId);
        finishDiscussion(mission.id, discussion.messageId, runId, error, result, controller.signal.aborted);
        wake();
      }
    })().catch((err) => console.error("[mission] 讨论执行异常: " + err.message));
  }

  function claimDiscussion(missionId, messageId) {
    return transaction(() => {
      const mission = get(missionId);
      const discussion = findDiscussion(mission, messageId);
      if (!discussion || discussion.status !== "pending") return null;
      if ((mission.outbox || []).some((entry) => entry.id === messageId)) return null;
      if (revisionOf(discussion) !== missionRevision(mission)) return null;
      if (replyExists(mission.sessionId, messageId)) {
        updateDiscussion(mission, messageId, "completed", { completedAt: Date.now() });
        save(mission, { touch: false });
        return null;
      }
      const runId = randomUUID();
      const claimedAt = Date.now();
      updateDiscussion(mission, messageId, "claimed", { runId, claimedAt });
      save(mission, { touch: false });
      return { mission: get(missionId), discussion: { ...discussion, runId, claimedAt }, runId };
    });
  }

  function processDiscussions(mission) {
    if (!mission || !mission.sessionId) return;
    const missionId = mission.id;
    const revision = missionRevision(mission);
    const outboxIds = new Set((mission.outbox || []).map((entry) => entry.id));
    // 先从扫描快照筛出真正需要处理的讨论，避免已完成的讨论每条都重读整份 Mission。
    const candidates = (mission.discussions || []).filter((entry) => {
      if (entry.status === "pending") return !outboxIds.has(entry.messageId);
      return entry.status === "claimed" && !localDiscussions.has(entry.runId);
    });
    for (const snapshot of candidates) {
      const messageId = snapshot.messageId;
      if (snapshot.status === "pending") {
        if (revisionOf(snapshot) !== revision) {
          let deliverId = null;
          try {
            deliverId = transaction(() => {
              const fresh = get(missionId);
              const item = findDiscussion(fresh, messageId);
              if (!item || item.status !== "pending" || revisionOf(item) === missionRevision(fresh)) return null;
              const message = "需求版本已更新，请按新版本提问";
              updateDiscussion(fresh, messageId, "superseded", { completedAt: Date.now(), error: message });
              pushDiscussionErrorEntry(fresh, item, message);
              save(fresh, { touch: false });
              return fresh.id;
            });
          } catch (error) {
            console.error("[mission] 结束过期讨论失败: " + error.message);
          }
          if (deliverId) deliverOutbox(deliverId, { touch: false });
          continue;
        }
        let claimed = null;
        try {
          claimed = claimDiscussion(missionId, messageId);
        } catch (error) {
          console.error("[mission] 领取讨论失败: " + error.message);
          continue;
        }
        if (claimed) {
          dispatchDiscussion(claimed.mission, claimed.discussion, claimed.runId);
        }
        continue;
      }
      let deliverId = null;
      try {
        deliverId = transaction(() => {
          const fresh = get(missionId);
          const item = findDiscussion(fresh, messageId);
          if (!item || item.status !== "claimed" || localDiscussions.has(item.runId)) return null;
          const at = Date.now();
          if (replyExists(fresh.sessionId, messageId)) {
            updateDiscussion(fresh, messageId, "completed", { completedAt: at });
            save(fresh, { touch: false });
            return null;
          }
          const message = "讨论已中断，请重新发送消息";
          updateDiscussion(fresh, messageId, "interrupted", { completedAt: at, error: message });
          pushDiscussionErrorEntry(fresh, item, message);
          save(fresh, { touch: false });
          return fresh.id;
        });
      } catch (error) {
        console.error("[mission] 处理中断讨论失败: " + error.message);
      }
      if (deliverId) deliverOutbox(deliverId, { touch: false });
    }
  }

  function cancelDiscussion(sessionId, messageId) {
    if (typeof sessionId !== "string" || !sessionId || !messageId) return false;
    let row;
    try { row = queries.bySession.get(sessionId); } catch { return false; }
    if (!row) return false;
    let cancelled = false;
    try {
      transaction(() => {
        const mission = get(row.id);
        const discussion = findDiscussion(mission, messageId);
        if (!discussion || !["pending", "claimed"].includes(discussion.status)) return;
        if (replyExists(mission.sessionId, messageId)) {
          updateDiscussion(mission, messageId, "completed", { completedAt: Date.now() });
          save(mission, { touch: false });
          return;
        }
        updateDiscussion(mission, messageId, "cancelled", { completedAt: Date.now() });
        save(mission, { touch: false });
        cancelled = true;
      });
    } catch {
      return false;
    }
    return cancelled;
  }

  function sendHumanMessage(sessionId, input, requestIdArg) {
    if (typeof sessionId !== "string" || !sessionId) throw new MissionError("sessionId 不能为空");
    if (typeof input === "string") input = { text: input, requestId: requestIdArg };
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new MissionError("消息内容无效");
    const text = input.text;
    if (typeof text !== "string") throw new MissionError("消息内容须为文本");
    const trimmed = text.trim();
    if (!trimmed) throw new MissionError("消息内容不能为空");
    if (trimmed.length > 4000) throw new MissionError("消息内容不能超过 4000 字符");
    let requestId = input.requestId;
    if (requestId !== undefined && requestId !== null) {
      if (typeof requestId !== "string" || !requestId.trim() || requestId.trim().length > 120) {
        throw new MissionError("requestId 须为不超过 120 字符的非空文本");
      }
      requestId = requestId.trim();
    } else {
      requestId = null;
    }

    const outcome = transaction(() => {
      const row = queries.bySession.get(sessionId);
      if (!row) throw new MissionError("Mission 会话不存在", 404);
      const mission = get(row.id);
      if (!Array.isArray(mission.humanMessages)) mission.humanMessages = [];
      if (!Array.isArray(mission.discussions)) mission.discussions = [];
      if (requestId) {
        const existing = mission.humanMessages.find((entry) => entry.requestId === requestId);
        if (existing) {
          if (existing.text !== text) throw new MissionError("相同 requestId 的消息内容不一致", 409);
          return {
            duplicate: true,
            messageId: existing.id,
            timestamp: existing.timestamp,
          };
        }
      }
      const target = resolveMissionTarget(mission, text);
      const timestamp = Date.now();
      const messageId = randomUUID();
      const stage = mission.stage;
      const revision = missionRevision(mission);
      const blockedReason = mission.execution === "blocked" ? (mission.error || "") : null;
      const roleName = target.role.name || target.id;
      const humanEntry = {
        id: messageId,
        text,
        roleId: target.id,
        targetRoleId: target.id,
        targetRole: roleName,
        timestamp,
        source: "human",
        stage,
        revision,
        ...(requestId && { requestId }),
      };
      mission.history.push(humanEntry);
      mission.outbox.push({ ...humanEntry });
      mission.humanMessages.push({
        id: messageId,
        text,
        timestamp,
        stage,
        revision,
        roleId: target.id,
        targetRoleId: target.id,
        targetRole: roleName,
        blockedReason,
        discussionStatus: "pending",
        ...(requestId && { requestId }),
      });
      mission.discussions.push({
        messageId,
        roleId: target.id,
        roleName,
        stage,
        revision,
        blockedReason,
        status: "pending",
        queuedAt: timestamp,
      });
      save(mission, { touch: false });
      return { messageId, timestamp, missionId: mission.id };
    });
    if (!outcome.duplicate) {
      deliverOutbox(outcome.missionId, { touch: false });
      wake();
    }
    return {
      messageId: outcome.messageId,
      timestamp: outcome.timestamp,
      mentions: [],
      resumed: false,
    };
  }

  function report(runId, input) {
    const mission = transaction(() => {
      const m = access(runId);
      const active = m.active;
      const requestId = required(input.requestId, "请求 ID", 120);
      if (active.reply?.requestId === requestId) return m;
      if (active.reply || m.execution !== "running") throw new MissionError("本阶段已处理或暂停", 409);
      if (input.action !== active.stage && input.action !== "blocked") throw new MissionError("当前阶段不支持该操作", 409);
      const summary = required(input.summary, "执行结果");
      if (input.action === "blocked") {
        let recovered = false;
        if (active.stage === "merge" && m.approvedHead) {
          try {
            const state = mergeTargetState(m);
            if (state.status === "conflict") {
              applyConflictFallback(m, {
                target: state.latest, paths: state.paths,
                reason: "合并角色报告阻塞时确认目标分支冲突", roleId: active.roleId,
              });
              recovered = true;
            }
          } catch {
            recovered = false;
          }
        }
        if (!recovered) block(m, summary);
      } else if (active.stage === "design") {
        const markdown = required(git.designText(m.paths.design, input), "设计文档", 256_000);
        createReview(m, "design", { markdown, summary, roleId: active.roleId });
      } else if (active.stage === "development") {
        git.checkDevelopment(m.repo, m.paths.development, m.paths.feature);
        const tests = required(input.tests, "测试结果");
        let tree;
        if (m.conflict) {
          const conflict = m.conflict;
          tree = git.checkConflictDevelopment(m.repo, m.paths.development, {
            base: conflict.base, target: conflict.target, feature: m.paths.feature,
          });
          git.keepCandidate(m.repo, m.id, tree, missionRevision(m));
          m.candidate = {
            tree, base: conflict.base, parents: [conflict.base, conflict.target],
            roleId: active.roleId, tests,
          };
        } else {
          tree = git.candidateTree(m.repo, m.paths.development, m.roundBase, m.paths.feature);
          git.keepCandidate(m.repo, m.id, tree, missionRevision(m));
          m.candidate = { tree, base: m.roundBase, roleId: active.roleId, tests };
        }
        setTask(m, "acceptance");
      } else if (active.stage === "acceptance") {
        if (!["pass", "return"].includes(input.decision)) throw new MissionError("请提交验收结论 pass 或 return");
        m.acceptanceNote = summary;
        if (input.decision === "pass") {
          addCompletion(m, "acceptance", active.roleId);
          setTask(m, "commit");
        } else {
          setTask(m, "development");
        }
      } else if (active.stage === "commit") {
        git.checkDevelopment(m.repo, m.paths.development, m.paths.feature);
        const head = git.verifiedCommit(m.repo, m.paths.development, { ...m.candidate, feature: m.paths.feature });
        createReview(m, "final", {
          head, base: m.devBase, roundBase: m.roundBase, summary, tests: m.candidate.tests,
          acceptanceNote: m.acceptanceNote, designId: m.approvedDesign,
        });
        m.deliveredHead = head;
        delete m.conflict;
        addCompletion(m, "development", m.candidate.roleId);
      } else if (active.stage === "merge") {
        const state = mergeTargetState(m);
        if (state.status === "merged") {
          merged(m, active.roleId, state.latest);
        } else if (state.status === "conflict") {
          applyConflictFallback(m, {
            target: state.latest, paths: state.paths,
            reason: "合并角色提交结果时确认目标分支冲突", roleId: active.roleId,
          });
        } else {
          const head = git.commit(m.paths.integration, "HEAD");
          let mergedHead = null;
          try {
            mergedHead = git.finishMerge(m.repo, m.paths.integration, {
              base: m.mergeBase, head: m.approvedHead, merge: head,
            });
          } catch (error) {
            let retry = null;
            try {
              retry = mergeTargetState(m);
            } catch {
              retry = null;
            }
            if (retry?.status === "conflict") {
              applyConflictFallback(m, {
                target: retry.latest, paths: retry.paths,
                reason: "更新目标分支引用时目标再次变化并产生冲突", roleId: active.roleId,
              });
            } else if (retry?.status === "merged") {
              merged(m, active.roleId, retry.latest);
            } else {
              throw error;
            }
          }
          if (mergedHead) merged(m, active.roleId, mergedHead);
        }
      }
      active.reply = { requestId };
      event(m, summary, active.roleId);
      save(m);
      return m;
    });
    wake();
    return { status: mission.status, execution: mission.execution };
  }

  function finish(id, runId, error, result) {
    const mission = get(id);
    if (mission.active?.id !== runId) return;
    const active = mission.active;
    if (result?.sessionId) mission.contexts[active.roleId] = { key: active.contextKey, id: result.sessionId };
    if (!active.reply && mission.execution !== "paused") {
      try {
        recover(mission, error?.message || "角色已退出，尚未提交当前阶段结果");
      } catch (recoveryError) {
        block(mission, recoveryError.message);
      }
    }
    mission.active = null;
    // 角色已提交结果时，阶段状态与记录已在 report 中保存；收尾只释放内部运行槽，
    // 不推进 updatedAt，避免客户端把内部收尾误判为新的业务变更。
    save(mission, { touch: !active.reply });
  }

  async function dispatch(mission, controller) {
    let error;
    let result;
    const active = mission.active;
    try {
      const role = configureRole(getRole, active.roleId);
      openSession(mission);
      flush(mission);
      const workspace = prepare(mission);
      if (!workspace) {
        if (!active.reply) active.reply = { requestId: "already-merged" };
        save(mission);
        return;
      }
      Object.assign(active, workspace);
      active.contextKey = role.cli + ":" + workspace.cwd;
      const entry = event(mission, `派发阶段「${stages[active.stage].running}」（第 ${mission.attempts} 次）`, role.id);
      save(mission);
      flush(mission);
      const provider = mission.contexts[role.id];
      result = await runRole({
        role, sessionId: mission.sessionId, missionId: mission.id, messageId: entry.id,
        ...workspace, runId: active.id, signal: controller.signal,
        previousSession: provider?.key === active.contextKey ? provider.id : undefined,
        context: context(mission),
        onSpawn(pid, group) {
          const fresh = get(mission.id);
          if (fresh.active?.id !== active.id) return;
          fresh.active.pid = pid;
          fresh.active.group = group;
          fresh.active.leaseUntil = Date.now() + 90_000;
          if (fresh.execution !== "paused") {
            fresh.execution = "running";
            fresh.status = stages[active.stage].running;
          }
          save(fresh);
        },
      });
    } catch (err) {
      error = err;
    } finally {
      localRuns.delete(active.id);
      localRuns.delete(mission.id);
      finish(mission.id, active.id, error, result);
      wake();
    }
  }

  function scan() {
    for (const mission of all()) {
      if (mission.active && localRuns.has(mission.id)) {
        if (Date.now() + 45_000 > mission.active.leaseUntil) {
          mission.active.leaseUntil = Date.now() + 90_000;
          save(mission);
        }
        deliverOutbox(mission.id);
        continue;
      }
      if (mission.active) {
        const waitingForSpawn = !mission.active.pid && Date.now() < mission.active.leaseUntil;
        if (waitingForSpawn) {
          deliverOutbox(mission.id);
          continue;
        }
        if (processIsAlive(mission.active.pid, mission.active.group)) {
          if (Date.now() >= mission.active.leaseUntil && !mission.active.unconfirmed) {
            mission.active.unconfirmed = true;
            event(mission, "服务重启后原进程仍存活，等待确认退出后恢复");
            save(mission);
          }
          deliverOutbox(mission.id);
          continue;
        }
        finish(mission.id, mission.active.id, new Error("服务中断，恢复未结任务"));
        continue;
      }
      cleanup(mission);
      if (mission.sessionId && mission.outbox.length) {
        openSession(mission);
        flush(mission);
      }
    }

    // 讨论使用独立领取/完成标记，不占用 mission.active、阶段重试次数和调度池。
    for (const mission of all()) {
      try { processDiscussions(mission); } catch (error) {
        console.error("[mission] 处理讨论失败: " + error.message);
      }
    }

    const config = settings();
    const queue = all().reverse();
    for (const item of queue) {
      if (item.active || !["queued", "recover"].includes(item.execution) || item.nextAt > Date.now()) continue;
      const claimed = transaction(() => {
        const mission = get(item.id);
        if (mission.active || !["queued", "recover"].includes(mission.execution)) return null;
        for (const id of dependencyIdsOf(mission)) {
          const row = queries.get.get(id);
          let dependency = null;
          if (row) {
            try { dependency = JSON.parse(row.data); } catch { dependency = null; }
          }
          if (dependency?.execution !== "done") return null;
        }
        const stage = stages[mission.stage];
        const active = all().filter((m) => m.active);
        if (active.filter((m) => stages[m.active.stage].pool === stage.pool).length >= config[stage.pool]) return null;
        if (mission.stage === "merge" && active.some((m) => m.active.stage === "merge" &&
            m.repo.commonDir === mission.repo.commonDir && m.repo.ref === mission.repo.ref)) return null;
        try {
          configureRole(getRole, mission.roles[stage.role]);
          if (!mission.sessionId) {
            const repo = git.target(mission.repo.directory, mission.repo.branch);
            if (!sameRepository(mission.repo, repo)) throw new Error("目标仓库已变更，已阻止派发");
            mission.repo = repo;
            mission.paths = git.missionPaths(repo, mission.id, missionRevision(mission));
            mission.sessionId = randomUUID();
          }
        } catch (error) {
          block(mission, error.message);
          save(mission);
          return null;
        }
        mission.attempts++;
        mission.active = { id: randomUUID(), roleId: mission.roles[stage.role], stage: mission.stage, leaseUntil: Date.now() + 90_000 };
        save(mission);
        return mission;
      });
      if (!claimed) continue;
      const controller = new AbortController();
      localRuns.set(claimed.id, controller);
      localRuns.set(claimed.active.id, { missionId: claimed.id });
      dispatch(claimed, controller).catch((error) => console.error("[mission] " + error.message));
    }
  }

  function wake() {
    if (!enabled || pendingScan) return;
    pendingScan = setImmediate(() => {
      pendingScan = null;
      if (!enabled) return;
      try { scan(); } catch (error) { console.error("[mission] " + error.message); }
    });
  }

  function schedule() {
    clearInterval(timer);
    if (enabled) {
      timer = setInterval(wake, settings().interval * 1000);
      timer.unref();
    }
  }

  return {
    start() { enabled = true; schedule(); wake(); },
    stop() { enabled = false; clearInterval(timer); clearImmediate(pendingScan); pendingScan = null; },
    close() { this.stop(); db.close(); },
    scan, settings, setSettings, publish, updateTarget, republish, decide, updateReviewPolicy, retry, pause, retryCleanup,
    cancelDiscussion,
    listDrafts, getDraft, createDraft, updateDraft, deleteDraft,
    get: (id) => view(get(id)),
    hasSession: (id) => Boolean(queries.bySession.get(id)),
    sessionRoles(id) {
      const row = queries.bySession.get(id);
      if (!row) return null;
      try {
        const mission = get(row.id);
        return [...new Set(Object.values(mission.roles || {})
          .filter((roleId) => typeof roleId === "string" && roleId))];
      } catch {
        return null;
      }
    },
    discussionStatus(sessionId, messageId) {
      if (typeof sessionId !== "string" || !sessionId || typeof messageId !== "string" || !messageId) return null;
      let row;
      try { row = queries.bySession.get(sessionId); } catch { return null; }
      if (!row) return null;
      try {
        const mission = get(row.id);
        const discussion = findDiscussion(mission, messageId);
        return discussion ? discussion.status : null;
      } catch {
        return null;
      }
    },
    codexThreadId,
    pauseSession(id) {
      const row = queries.bySession.get(id);
      if (row && ["queued", "running", "recover"].includes(get(row.id).execution)) pause(row.id);
    },
    branches: (directory) => git.branches(resolveDirectory(required(directory, "目标代码目录", 3000))),
    info(runId, id) {
      const mission = access(runId);
      if (id && id !== mission.id) throw new MissionError("只能读取当前 Mission", 403);
      return context(mission);
    },
    report,
    sendHumanMessage,
    sendMessage: sendHumanMessage,
    humanMessage: sendHumanMessage,
    postMessage: sendHumanMessage,
    diff(id, reviewId, round) {
      const mission = get(id);
      const review = mission.reviews.find((entry) => entry.id === reviewId && entry.kind === "final");
      if (!review) throw new MissionError("最终验收记录不存在", 404);
      return git.diff(mission.repo, round ? review.roundBase : review.base, review.head);
    },
    snapshot(id, reviewId, file) {
      const mission = get(id);
      const review = mission.reviews.find((entry) => entry.id === reviewId && entry.kind === "final");
      if (!review) throw new MissionError("最终验收记录不存在", 404);
      return git.snapshot(mission.repo, review.head, file);
    },
    dashboard() {
      const missions = all();
      const index = new Map(missions.map((mission) => [mission.id, mission]));
      const counts = {};
      for (const mission of missions) {
        for (const entry of mission.completions) counts[entry.roleId] = (counts[entry.roleId] || 0) + 1;
      }
      return {
        counts, settings: settings(),
        missions: missions.map((mission) => {
          const { id, number, title, status, execution, sessionId, repo, roles, stage, error, cleanup, completions, updatedAt } = mission;
          const pending = pendingReview(mission);
          const dependencyIds = dependencyIdsOf(mission);
          return {
            id, number, title, status, execution, sessionId, directory: repo.directory, branch: repo.branch,
            roles, stage, error, cleanup, completions, updatedAt,
            requirementRevision: missionRevision(mission),
            followUpMissionId: mission.followUpMissionId || null,
            previousMissionId: mission.previousMissionId || null,
            ...republishStatus(mission),
            dependencyIds,
            dependencies: dependencyIds.map((depId) => dependencySummary(depId, index.get(depId))),
            skipHumanReview: mission.skipHumanReview === true,
            review: pending ? { id: pending.id, kind: pending.kind } : null,
          };
        }),
      };
    },
  };
}

module.exports = { createMissionWorkflow, MissionError };
