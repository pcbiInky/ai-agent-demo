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

function missionPrompt(context) {
  const recentHuman = Array.isArray(context.humanMessages) ? context.humanMessages.slice(-5) : [];
  const handoff = {
    ...context,
    design: context.design?.slice(0, 32_000),
    ...(Array.isArray(context.humanMessages) && { humanMessages: recentHuman }),
  };
  const sections = [
    `你正在执行 Mission「${context.title}」的 ${context.stage} 阶段。先调用 permission MissionGet 查询当前任务。`,
    stageInstruction(context),
    "提交状态时提供唯一 requestId 与 summary，遇到需人工处理的情况用 action=blocked。状态提交成功后使用一次 SendMessage 回复，atTargets 留空。",
    "文件操作和命令限于本轮提供的 worktree、工作目录及已有的 Permission 工具，阶段结束时由服务端派发后续角色。",
  ];
  if (context.recovery) {
    sections.push(
      `当前阶段恢复依据（阶段：${context.recovery.stage}）：\n` +
      `原阻塞原因：${context.recovery.blockedReason}\n` +
      `人工消息（${formatHumanTime(context.recovery.timestamp)}）：${context.recovery.text}`,
    );
  }
  if (recentHuman.length) {
    sections.push("近期人工消息：\n" + recentHuman.map((entry) =>
      `- [${formatHumanTime(entry.timestamp)} · ${entry.stage}] ${entry.text}`,
    ).join("\n"));
  }
  sections.push(JSON.stringify(handoff, null, 2));
  return sections.join("\n\n");
}

function missionDiscussionPrompt(context) {
  const recentQa = Array.isArray(context.recentQa) ? context.recentQa.slice(-5) : [];
  const message = context.message || {};
  const handoff = {
    ...context,
    requirement: context.requirement?.slice(0, 24_000),
    criteria: context.criteria?.slice(0, 12_000),
    recentQa,
  };
  const sections = [
    `你是 Mission「${context.title}」的角色 ${context.roleName || context.roleId}，正在与铲屎官讨论当前 Mission 的问题。`,
    "当前是讨论对话，不是阶段执行：你不能推进、暂停、重试或提交阶段结果，也不能修改代码交付；只有 Mission Table 中的「重试」才会重新调度阶段。",
    `本次提问提交时的阶段：${message.stage || context.stage}；` +
      `提交时的阻塞原因：${message.blockedReason || context.blockedReason || "无"}；` +
      `需求版本：第 ${context.requirementRevision || 1} 版。`,
    "请根据 Mission 需求、当前阶段、阻塞原因和近期讨论回答铲屎官的问题；若用户继续追问，请结合近期问答承接上下文。",
    "只使用 permission SendMessage 回复，atTargets 必须留空，一轮只发送一条消息；不要调用其他 Permission 工具。",
  ];
  if (recentQa.length) {
    const lines = recentQa.map((entry) => {
      const line = `- [${formatHumanTime(entry.timestamp)} · ${entry.stage || ""}] 铲屎官：${entry.text}`;
      const replies = Array.isArray(entry.replies) ? entry.replies : [];
      if (!replies.length) return line;
      return [line, ...replies.map((reply) =>
        `  - [${formatHumanTime(reply.timestamp)}] ${reply.character || context.roleName || "角色"}：${reply.text}`,
      )].join("\n");
    });
    sections.push("近期问答（同需求版本）：\n" + lines.join("\n"));
  }
  sections.push(JSON.stringify(handoff, null, 2));
  return sections.join("\n\n");
}

module.exports = { registerMissionRoutes, missionPrompt, missionDiscussionPrompt };
