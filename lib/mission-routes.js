"use strict";

function registerMissionRoutes(app, workflow, approvals) {
  function route(handler) {
    return (req, res) => {
      try {
        return handler(req, res);
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message });
      }
    };
  }

  app.get("/api/missions", route((_req, res) => res.json({ ...workflow.dashboard(), toolApprovals: approvals() })));
  app.get("/api/missions/branches", route((req, res) => res.json(workflow.branches(req.query.directory))));
  app.put("/api/missions/settings", route((req, res) => res.json(workflow.setSettings(req.body))));
  app.get("/api/missions/drafts", route((_req, res) => res.json({ drafts: workflow.listDrafts() })));
  app.post("/api/missions/drafts", route((req, res) => res.status(201).json(workflow.createDraft(req.body))));
  app.get("/api/missions/drafts/:id", route((req, res) => res.json(workflow.getDraft(req.params.id))));
  app.put("/api/missions/drafts/:id", route((req, res) => res.json(workflow.updateDraft(req.params.id, req.body))));
  app.delete("/api/missions/drafts/:id", route((req, res) => {
    workflow.deleteDraft(req.params.id);
    res.status(204).end();
  }));
  app.post("/api/missions", route((req, res) => res.status(201).json(workflow.publish(req.body))));
  app.post("/api/missions/:id/republish", route((req, res) => res.json(workflow.republish(req.params.id, req.body))));
  app.post("/api/missions/mcp", route((req, res) => {
    const run = req.get("x-mission-run");
    const { tool, input = {} } = req.body || {};
    if (tool === "MissionGet") return res.json(workflow.info(run, input.missionId));
    if (tool === "MissionUpdateStatus") return res.json(workflow.report(run, input));
    return res.status(400).json({ error: "未知 Mission 工具" });
  }));
  app.get("/api/missions/:id", route((req, res) => res.json(workflow.get(req.params.id))));
  app.patch("/api/missions/:id/target", route((req, res) => res.json(workflow.updateTarget(req.params.id, req.body))));
  app.patch("/api/missions/:id/review-policy", route((req, res) => res.json(workflow.updateReviewPolicy(req.params.id, req.body))));
  app.post("/api/missions/:id/reviews/:review", route((req, res) => {
    res.json(workflow.decide(req.params.id, req.params.review, req.body));
  }));
  app.get("/api/missions/:id/reviews/:review/diff", route((req, res) => {
    res.type("text/plain").send(workflow.diff(req.params.id, req.params.review, req.query.round === "1"));
  }));
  app.get("/api/missions/:id/reviews/:review/snapshot", route((req, res) => {
    const result = workflow.snapshot(req.params.id, req.params.review, req.query.file);
    if (typeof result === "string") return res.type("text/plain").send(result);
    return res.json(result);
  }));
  app.post("/api/missions/:id/pause", route((req, res) => res.json(workflow.pause(req.params.id))));
  app.post("/api/missions/:id/retry", route((req, res) => res.json(workflow.retry(req.params.id, req.body?.roleId))));
  app.post("/api/missions/:id/cleanup", route((req, res) => res.json(workflow.retryCleanup(req.params.id))));
}

const instructions = {
  design: "针对当前目标分支设计方案。使用 MissionUpdateStatus action=design，提供 markdown 正文（推荐）或设计 worktree 内的 Markdown 路径。",
  development: "在当前开发 worktree 修改代码并执行测试。检测上次已留下的变更，完整交付后调用 MissionUpdateStatus action=development，附 tests 字段。SE 验收以前不要 Git commit。",
  acceptance: "当前目录是 SE 验收快照。核对设计、候选代码和测试结果。使用 MissionUpdateStatus action=acceptance，decision 填 pass 或 return，在 summary 给出验收结论。",
  commit: "在当前开发 worktree 核对改动，提交 SE 已通过的候选代码为一个 feature 分支提交。提交后调用 MissionUpdateStatus action=commit。已存在的提交与候选一致时直接补报。",
  merge: "在当前独立集成 worktree 合并 approvedHead 对应的提交。当前 HEAD 是 mergeBase 或此前已生成的合并提交。需要合并时执行 git merge --no-ff --no-edit <approvedHead>。核对后调用 MissionUpdateStatus action=merge，合并结果由服务核对并更新目标分支引用。其他确需人工处理的异常仍可用 action=blocked 报告。",
};

function stageInstruction(context) {
  let text = instructions[context.stage];
  if (context.stage === "development" && context.conflict) {
    const { base, target, paths } = context.conflict;
    text += ` 当前存在待处理的合并冲突：从原 feature worktree 的旧获批提交 ${base} 出发，在 worktree 根目录执行 git merge --no-ff --no-commit ${target}，解决并暂存全部冲突后运行测试；已有对应合并过程时从当前进度继续。目标为子目录时也要检查完整 worktree 的冲突。`;
    if (Array.isArray(paths) && paths.length) text += ` 已知冲突路径：${paths.join("、")}。`;
  }
  if (context.stage === "commit" && context.conflict) {
    text += " 当前待提交的是冲突合并结果，请提交双父合并提交，父提交顺序为先旧获批提交、后冲突目标提交。";
  }
  return text;
}

function formatHumanTime(timestamp) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return String(timestamp || "");
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? String(timestamp) : date.toISOString();
}

const STAGE_PROMPT_MAX_BYTES = 80_000;

function missionPrompt(context) {
  const recentHuman = Array.isArray(context.humanMessages) ? context.humanMessages.slice(-5) : [];
  const handoff = buildStageHandoff(context, recentHuman);
  const render = () => {
    const sections = [
      `你正在执行 Mission「${context.title}」的 ${context.stage} 阶段。先调用 permission MissionGet 查询当前任务。`,
      stageInstruction(context),
      "提交状态时提供唯一 requestId 与 summary，遇到需人工处理的情况用 action=blocked。状态提交成功后使用一次 SendMessage 回复，atTargets 留空。",
      "文件操作和命令限于本轮提供的 worktree、工作目录及已有的 Permission 工具，阶段结束时由服务端派发后续角色。",
    ];
    if (context.recovery) {
      sections.push(
        `当前阶段恢复依据（阶段：${context.recovery.stage}）：\n` +
        "原阻塞原因与人工消息见下方 recovery 字段。",
      );
    }
    const currentHuman = Array.isArray(handoff.humanMessages) ? handoff.humanMessages : recentHuman;
    if (currentHuman.length) {
      sections.push(`近期人工消息：最近 ${currentHuman.length} 条，详见下方 humanMessages 字段。`);
    }
    sections.push(JSON.stringify(handoff, null, 2));
    return sections.join("\n\n");
  };
  let prompt = render();
  const shrinkers = stagePromptShrinkers(context, handoff);
  let index = 0;
  while (utf8ByteLength(prompt) > STAGE_PROMPT_MAX_BYTES && index < shrinkers.length) {
    shrinkers[index]();
    index += 1;
    prompt = render();
  }
  return prompt;
}

function buildStageHandoff(context, recentHuman) {
  const handoff = {
    ...context,
    title: clipUtf8(context.title, 2_000),
    requirement: clipUtf8(context.requirement, 16_000),
    criteria: clipUtf8(context.criteria, 6_000),
    design: clipUtf8(context.design, 16_000),
    ...(context.previousAttempt != null && { previousAttempt: clipUtf8(context.previousAttempt, 4_000) }),
    ...(context.acceptanceNote != null && { acceptanceNote: clipUtf8(context.acceptanceNote, 4_000) }),
    ...(Array.isArray(context.comments) && {
      comments: context.comments.slice(-10).map((comment) => clipUtf8(comment, 1_000)),
    }),
    ...(Array.isArray(context.humanMessages) && {
      humanMessages: recentHuman.map((entry) => ({ ...entry, text: clipUtf8(entry?.text, 2_000) })),
    }),
    ...(context.recovery && {
      recovery: {
        ...context.recovery,
        blockedReason: clipUtf8(context.recovery.blockedReason, 4_000),
        text: clipUtf8(context.recovery.text, 1_600),
      },
    }),
    ...(context.candidate && typeof context.candidate === "object" && {
      candidate: {
        ...context.candidate,
        ...(typeof context.candidate.tests === "string" && {
          tests: clipUtf8(context.candidate.tests, 4_000),
        }),
      },
    }),
  };
  for (const [key, value] of Object.entries(handoff)) {
    if (typeof value === "string" && utf8ByteLength(value) > 8_000) {
      handoff[key] = clipUtf8(value, 4_000);
    }
  }
  return handoff;
}

function stagePromptShrinkers(context, handoff) {
  const humanMessages = () => (Array.isArray(handoff.humanMessages) ? handoff.humanMessages : []);
  const clipAllHuman = (limit, keep) => {
    if (Array.isArray(handoff.humanMessages)) {
      handoff.humanMessages = handoff.humanMessages.slice(-keep)
        .map((entry) => ({ ...entry, text: clipUtf8(entry?.text, limit) }));
    }
  };
  return [
    () => {
      if (Array.isArray(handoff.comments)) {
        handoff.comments = handoff.comments.slice(-3).map((comment) => clipUtf8(comment, 600));
      }
    },
    () => { handoff.design = clipUtf8(handoff.design, 8_000); },
    () => { handoff.requirement = clipUtf8(handoff.requirement, 8_000); },
    () => {
      if (handoff.candidate && typeof handoff.candidate === "object") {
        handoff.candidate.tests = clipUtf8(handoff.candidate.tests, 1_000);
      }
    },
    () => { handoff.acceptanceNote = clipUtf8(handoff.acceptanceNote, 1_000); },
    () => clipAllHuman(1_000, 5),
    () => { handoff.criteria = clipUtf8(handoff.criteria, 2_000); },
    () => {
      if (handoff.recovery) {
        handoff.recovery.blockedReason = clipUtf8(handoff.recovery.blockedReason, 500);
        handoff.recovery.text = clipUtf8(handoff.recovery.text, 500);
      }
    },
    () => { handoff.previousAttempt = clipUtf8(handoff.previousAttempt, 1_000); },
    () => { handoff.design = clipUtf8(handoff.design, 4_000); },
    () => { handoff.requirement = clipUtf8(handoff.requirement, 4_000); },
    () => clipAllHuman(600, 2),
    () => {
      handoff.design = "";
      handoff.requirement = "";
      handoff.criteria = "";
      handoff.comments = [];
    },
    () => clipAllHuman(400, 1),
  ];
}

const DISCUSSION_PROMPT_MAX_BYTES = 80_000;
const DISCUSSION_REQUIREMENT_MAX_BYTES = 8_000;
const DISCUSSION_CRITERIA_MAX_BYTES = 4_000;
const DISCUSSION_HISTORY_TEXT_MAX_BYTES = 8_000;
const DISCUSSION_HISTORY_REPLY_MAX_BYTES = 8_000;

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ""), "utf8");
}

function clipUtf8(text, maxBytes) {
  const value = typeof text === "string" ? text : "";
  if (!value || maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  const suffix = "…";
  const budget = Math.max(0, maxBytes - utf8ByteLength(suffix));
  let used = 0;
  let result = "";
  for (const char of value) {
    const size = utf8ByteLength(char);
    if (used + size > budget) break;
    result += char;
    used += size;
  }
  return result + suffix;
}

function clipHistoryEntry(entry, { keepCurrent = false } = {}) {
  const { blockedReason: _blockedReason, ...rest } = entry || {};
  const replies = Array.isArray(rest.replies) ? rest.replies.map((reply) => ({
    ...reply,
    text: clipUtf8(reply?.text, DISCUSSION_HISTORY_REPLY_MAX_BYTES),
  })) : [];
  return {
    ...rest,
    text: keepCurrent ? (rest.text || "") : clipUtf8(rest.text, DISCUSSION_HISTORY_TEXT_MAX_BYTES),
    replies,
  };
}

function missionDiscussionPrompt(context) {
  const rawRecentQa = Array.isArray(context.recentQa) ? context.recentQa.slice(-5) : [];
  const hasTopBlocked = context.blockedReason !== undefined && context.blockedReason !== null;
  const topBlocked = context.blockedReason;
  const hasTopError = context.error !== undefined && context.error !== null;
  const topError = context.error;
  const message = { ...(context.message && typeof context.message === "object" ? context.message : {}) };
  if (message.blockedReason == null && hasTopBlocked) message.blockedReason = topBlocked;
  // 同一阻塞原因已完整保留在 message.blockedReason 时，不再在顶层 blockedReason/error 重复占用预算。
  const includeTopBlocked = hasTopBlocked && topBlocked !== (message.blockedReason ?? null);
  const includeTopError = hasTopError
    && topError !== (message.blockedReason ?? null)
    && !(hasTopBlocked && topError === topBlocked);
  const baseContext = { ...context, message };
  for (const key of ["recentQa", "requirement", "criteria", "blockedReason", "error"]) {
    delete baseContext[key];
  }
  const buildHandoff = ({ requirement, criteria, recentQa, includeTop }) => ({
    ...baseContext,
    requirement,
    criteria,
    ...(includeTop && includeTopBlocked ? { blockedReason: topBlocked } : {}),
    ...(includeTop && includeTopError ? { error: topError } : {}),
    recentQa,
  });
  const render = (handoff) => [
    `你是 Mission「${context.title}」的角色 ${context.roleName || context.roleId}，正在与铲屎官讨论当前 Mission 的问题。`,
    "当前是讨论对话，不是阶段执行：你不能推进、暂停、重试或提交阶段结果，也不能修改代码交付；只有 Mission Table 中的「重试」才会重新调度阶段。",
    `本次提问提交时的阶段：${message.stage || context.stage}；` +
      `提交时的阻塞原因与需求版本见下方上下文（需求版本：第 ${context.requirementRevision || 1} 版）。`,
    "请根据 Mission 需求、当前阶段、阻塞原因和近期讨论回答铲屎官的问题；若用户继续追问，请结合近期问答承接上下文。",
    "只使用 permission SendMessage 回复，atTargets 必须留空，一轮只发送一条消息；不要调用其他 Permission 工具。",
    JSON.stringify(handoff, null, 2),
  ].join("\n\n");

  let includeTop = true;
  let handoff = buildHandoff({ requirement: "", criteria: "", recentQa: [], includeTop });
  if (utf8ByteLength(render(handoff)) > DISCUSSION_PROMPT_MAX_BYTES) {
    includeTop = false;
    handoff = buildHandoff({ requirement: "", criteria: "", recentQa: [], includeTop });
  }

  // 近期问答只放入 JSON 一次，不再在文字段落重复；长历史按字节预算裁剪，当前提问保持完整。
  // 历史条目不重复携带阻塞原因，当前阻塞原因保留在 message 中。
  const currentRaw = rawRecentQa.length ? rawRecentQa[rawRecentQa.length - 1] : null;
  const priorRaw = rawRecentQa.slice(0, -1);
  let recentQa = [];
  if (currentRaw) {
    const currentFull = clipHistoryEntry(currentRaw, { keepCurrent: true });
    if (utf8ByteLength(render(buildHandoff({ requirement: "", criteria: "", recentQa: [currentFull], includeTop })))
        <= DISCUSSION_PROMPT_MAX_BYTES) {
      recentQa = [currentFull];
    } else {
      const currentClipped = clipHistoryEntry(currentRaw, { keepCurrent: false });
      if (utf8ByteLength(render(buildHandoff({ requirement: "", criteria: "", recentQa: [currentClipped], includeTop })))
          <= DISCUSSION_PROMPT_MAX_BYTES) {
        recentQa = [currentClipped];
      }
    }
  }
  if (recentQa.length) {
    for (let index = priorRaw.length - 1; index >= 0; index -= 1) {
      const entry = clipHistoryEntry(priorRaw[index]);
      const candidate = [entry, ...recentQa];
      if (utf8ByteLength(render(buildHandoff({ requirement: "", criteria: "", recentQa: candidate, includeTop })))
          > DISCUSSION_PROMPT_MAX_BYTES) {
        break;
      }
      recentQa = candidate;
    }
  }

  // 先保留当前提问、阻塞原因与近期问答，再用剩余预算放入需求与验收标准。
  let requirement = clipUtf8(context.requirement, DISCUSSION_REQUIREMENT_MAX_BYTES);
  if (requirement) {
    while (requirement && utf8ByteLength(render(buildHandoff({
      requirement, criteria: "", recentQa, includeTop,
    }))) > DISCUSSION_PROMPT_MAX_BYTES) {
      const next = clipUtf8(requirement, Math.max(0, Math.floor(utf8ByteLength(requirement) / 2) - 1));
      if (next === requirement) { requirement = ""; break; }
      requirement = next;
    }
  }
  let criteria = clipUtf8(context.criteria, DISCUSSION_CRITERIA_MAX_BYTES);
  if (criteria) {
    while (criteria && utf8ByteLength(render(buildHandoff({
      requirement, criteria, recentQa, includeTop,
    }))) > DISCUSSION_PROMPT_MAX_BYTES) {
      const next = clipUtf8(criteria, Math.max(0, Math.floor(utf8ByteLength(criteria) / 2) - 1));
      if (next === criteria) { criteria = ""; break; }
      criteria = next;
    }
  }
  let prompt = render(buildHandoff({ requirement, criteria, recentQa, includeTop }));
  if (utf8ByteLength(prompt) > DISCUSSION_PROMPT_MAX_BYTES) {
    prompt = render(buildHandoff({ requirement: "", criteria: "", recentQa: [], includeTop: false }));
  }
  return prompt;
}

module.exports = { registerMissionRoutes, missionPrompt, missionDiscussionPrompt };
