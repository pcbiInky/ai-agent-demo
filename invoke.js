const { spawn } = require("child_process");
const { createInterface } = require("readline");
const { randomUUID } = require("crypto");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { buildSkillTypeInjection } = require("./skill-loader");
const { getCodexRoleCardMetrics, getCodexThreadMetrics } = require("./lib/codex-metrics");
const { getRoleCardMetrics } = require("./lib/role-metrics");
const { buildQodercnContextMetrics } = require("./lib/qodercn-metrics");
const { resolveCliInvocation } = require("./lib/cli-invocation");
const { invokeDshAcp } = require("./lib/dsh-acp-client");
const { invokeKimiAcp } = require("./lib/kimi-acp-client");
const { killProcessTree } = require("./lib/process-tree");

// 活跃子进程集合，父进程退出时统一清理（整棵进程树：CLI 包装脚本会把
// shell 命令放进独立进程组，只杀直接子进程会漏掉真正在跑命令的那层）
const activeChildren = new Set();
function cleanupChildren() {
  for (const child of activeChildren) {
    killProcessTree(child, "SIGTERM");
  }
}
process.on("SIGINT", () => { cleanupChildren(); process.exit(1); });
process.on("SIGTERM", () => { cleanupChildren(); process.exit(1); });
process.on("exit", cleanupChildren);

// Kimi Code CLI 默认安装在 ~/.kimi-code/bin，不一定在 PATH 里；
// 优先用环境变量覆盖，其次用本机默认安装路径，最后才回退到 "kimi"。
const KIMI_LOCAL_COMMAND = path.join(os.homedir(), ".kimi-code", "bin", "kimi");
const KIMI_DEFAULT_COMMAND = fs.existsSync(KIMI_LOCAL_COMMAND) ? KIMI_LOCAL_COMMAND : "kimi";

function emitThinkingEvent(onRuntimeEvent, text, { delta = false } = {}) {
  if (typeof onRuntimeEvent !== "function" || typeof text !== "string" || !text.trim()) return;
  onRuntimeEvent({ type: "thinking", text, delta, timestamp: Date.now() });
}

function parseClaudeJsonEvent(event, onText, onMeta, onRuntimeEvent) {
  if (event?.type !== "assistant") return;
  for (const block of event.message?.content ?? []) {
    if (block?.type === "text" && block.text) {
      onText(block.text);
    } else if (block?.type === "thinking") {
      emitThinkingEvent(onRuntimeEvent, block.thinking || block.text || "");
    }
  }
}

function parseQwenJsonEvent(event, onText, onMeta, onRuntimeEvent) {
  if (event?.session_id) onMeta?.({ sessionId: event.session_id });
  if (event?.type === "assistant" && event.parent_tool_use_id == null) {
    // assistant usage 是单次模型请求的用量。result usage 则可能汇总多次请求。
    const contextTokens = event.message?.usage?.input_tokens;
    if (Number.isFinite(contextTokens) && contextTokens > 0) {
      onRuntimeEvent?.({
        type: "metrics",
        sessionId: event.session_id || null,
        timestamp: Date.now(),
        data: { supportsTokenUsage: true, contextTokens },
      });
    }
  }
  parseClaudeJsonEvent(event, onText, onMeta, onRuntimeEvent);
}

function parseQoderCnJsonEvent(event, onText, onMeta, onRuntimeEvent) {
  if (event?.type === "system" && event.subtype === "init" && event.session_id) {
    onMeta?.({ sessionId: event.session_id });
    return;
  }
  // result 事件携带 usage.context_usage_ratio：实时上报为角色卡「ctx 已用」指标
  if (event?.type === "result") {
    const ratio = Number(event?.usage?.context_usage_ratio);
    if (Number.isFinite(ratio) && typeof onRuntimeEvent === "function") {
      onRuntimeEvent({
        type: "metrics",
        sessionId: null,
        timestamp: Date.now(),
        data: buildQodercnContextMetrics(ratio),
      });
    }
    return;
  }
  if (event?.type !== "assistant") return;
  for (const block of event.message?.content ?? []) {
    if (block?.type === "text" && block.text) {
      onText(block.text);
    } else if (block?.type === "thinking") {
      emitThinkingEvent(onRuntimeEvent, block.thinking || block.text || "");
    }
  }
}

function flushCodexProgressMessage(state, onRuntimeEvent) {
  const text = typeof state.pendingAgentMessage === "string" ? state.pendingAgentMessage : "";
  if (text) emitThinkingEvent(onRuntimeEvent, text);
  state.pendingAgentMessage = "";
}

function flushCodexFinalMessage(state, onText, onRuntimeEvent) {
  const text = typeof state.pendingAgentMessage === "string" ? state.pendingAgentMessage : "";
  if (text) {
    // 所有 agent_message 都属于过程；最后一条用横线与前面的过程内容分隔。
    emitThinkingEvent(onRuntimeEvent, `────────────────\n${text}`);
    // 保留原始输出仅供缺少 SendMessage 时的协议违规诊断，不作为网页最终回复。
    onText(text);
  }
  state.pendingAgentMessage = "";
}

function parseCodexJsonEvent(event, onText, onMeta, onRuntimeEvent, state = {}) {
  if (event?.type === "thread.started" && event.thread_id) {
    onMeta?.({ sessionId: event.thread_id });
  }
  if (event?.type === "turn.started") {
    state.pendingAgentMessage = "";
    return;
  }
  if (event?.type === "turn.completed") {
    flushCodexFinalMessage(state, onText, onRuntimeEvent);
    return;
  }

  const isAgentMessage = event?.type === "item.completed"
    && event.item?.type === "agent_message";
  if (isAgentMessage) {
    // 暂存最新一条，以便在下一条到达时确认前一条不是最后一条。
    // 最后一条在 turn.completed 时加横线后同样写入 Thinking。
    flushCodexProgressMessage(state, onRuntimeEvent);
    const text = typeof event.item.text === "string" ? event.item.text : "";
    state.pendingAgentMessage = text;
  }
}

// CLI 配置表：只定义各 CLI 的差异部分
// session 参数两者一致：首次 --session-id <uuid>，后续 --resume <uuid>
const CLI_CONFIG = {
  claude: {
    command: "claude",
    extraArgs: ["--output-format", "stream-json", "--verbose"],
    // stream-json: 逐行解析 NDJSON，提取 assistant 事件中的文本
    parse: (stdout, onText, onMeta, onRuntimeEvent) => {
      const rl = createInterface({ input: stdout });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          parseClaudeJsonEvent(JSON.parse(line), onText, onMeta, onRuntimeEvent);
        } catch {
          // 忽略非 JSON 行
        }
      });
    },
    // 支持 system prompt 参数
    supportsSystemPrompt: true,
    // 支持 --permission-prompt-tool（MCP 权限代理）
    supportsPermissionTool: true,
    permissionStyle: "mcp-config-file",
  },
  trae: {
    command: "trae-cli",
    extraArgs: [],
    // 纯文本输出，直接透传
    parse: (stdout, onText) => {
      stdout.on("data", (chunk) => onText(chunk.toString()));
    },
    // Trae CLI 不支持 system prompt
    supportsSystemPrompt: false,
    // 通过全局注册的 permission MCP server + invoke 级 env 继承
    supportsPermissionTool: true,
    permissionStyle: "global-mcp",
  },
  codex: {
    command: process.env.CODEX_CLI_COMMAND || "codex",
    extraArgs: [],
    buildArgs: ({ prompt, isResume, sessionId }) => {
      if (isResume) {
        return ["exec", "resume", "--json", sessionId, prompt];
      }
      return ["exec", "--json", prompt];
    },
    // JSONL 输出：所有 agent_message 都作为过程信息；
    // 最后一条仅保留在 result.text 中用于协议违规诊断，网页最终回复统一由 SendMessage 提供。
    // 同时提取 thread_id（作为 sessionId 统一概念）。
    // 指标从 lib/codex-metrics.js 统一获取（见 close 事件处理）
    parse: (stdout, onText, onMeta, onRuntimeEvent) => {
      const rl = createInterface({ input: stdout });
      const parseState = { pendingAgentMessage: "" };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          parseCodexJsonEvent(JSON.parse(line), onText, onMeta, onRuntimeEvent, parseState);
        } catch {
          // 忽略非 JSON 行
        }
      });
      // 兼容异常 JSONL：即使缺少 turn.completed，也把最后一条 agent_message 写入 Thinking。
      rl.on("close", () => flushCodexFinalMessage(parseState, onText, onRuntimeEvent));
    },
    // Codex CLI 不支持 system prompt，回退到 user prompt
    supportsSystemPrompt: false,
    // 通过 codex mcp add/remove 动态管理 MCP 服务器
    supportsPermissionTool: true,
    permissionStyle: "codex-mcp-cli",
  },
  qodercn: {
    command: process.env.QODERCN_CLI_COMMAND || "qoderclicn",
    extraArgs: ["--output-format", "stream-json"],
    // Qoder CN stream-json 与 Claude 的 assistant content 结构兼容，
    // 并在 system/init 事件中返回可恢复的 session_id。
    parse: (stdout, onText, onMeta, onRuntimeEvent) => {
      const rl = createInterface({ input: stdout });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          parseQoderCnJsonEvent(JSON.parse(line), onText, onMeta, onRuntimeEvent);
        } catch {
          // 忽略非 JSON 行
        }
      });
    },
    supportsSystemPrompt: true,
    supportsPermissionTool: true,
    permissionStyle: "qodercn-mcp-config-file",
  },
  qwen: {
    command: process.env.QWEN_CLI_COMMAND || "qwen",
    extraArgs: ["--output-format", "stream-json"],
    parse: (stdout, onText, onMeta, onRuntimeEvent) => {
      const rl = createInterface({ input: stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        parseQwenJsonEvent(event, onText, onMeta, onRuntimeEvent);
      });
    },
    supportsSystemPrompt: true,
    supportsPermissionTool: true,
    permissionStyle: "qwen-mcp-config-file",
  },
  dsh: {
    command: process.env.DSH_CLI_COMMAND || "dsh",
    extraArgs: [],
    // ACP 是双向 JSON-RPC，不走 stdout 单向解析；文本由 lib/dsh-acp-client.js
    // 收集后通过 onText 回调返回，此处保持空实现即可。
    parse: () => {},
    // dsh ACP 没有 system prompt 参数，验证指令与 MCP 提示回退到 user prompt
    supportsSystemPrompt: false,
    // 通过 session/new | session/resume 的 mcpServers 声明注入 permission MCP server
    supportsPermissionTool: true,
    permissionStyle: "acp",
  },
  kimi: {
    command: process.env.KIMI_CLI_COMMAND || KIMI_DEFAULT_COMMAND,
    extraArgs: [],
    // ACP 是双向 JSON-RPC，不走 stdout 单向解析；文本由 lib/kimi-acp-client.js
    // 收集后通过 onText 回调返回，此处保持空实现即可。
    parse: () => {},
    // kimi ACP 没有 system prompt 参数，验证指令与 MCP 提示回退到 user prompt
    supportsSystemPrompt: false,
    // 通过 session/new | session/resume 的 mcpServers 声明注入 permission MCP server
    supportsPermissionTool: true,
    permissionStyle: "acp",
  },
};

// permission-server.js 的绝对路径（用于生成临时 MCP 配置）
const PERMISSION_SERVER_PATH = path.join(__dirname, "permission-server.js");

// MCP 代理工具名列表（与 permission-server.js 的工具注册保持一致）
const MCP_TOOL_NAMES = [
  "mcp__permission__Bash",
  "mcp__permission__Read",
  "mcp__permission__Edit",
  "mcp__permission__Write",
  "mcp__permission__Glob",
  "mcp__permission__Grep",
  "mcp__permission__WebSearch",
  "mcp__permission__NotebookEdit",
  "mcp__permission__SendMessage",
  "mcp__permission__MissionGet",
  "mcp__permission__MissionUpdateStatus",
];

const QWEN_BUILTIN_TOOLS = [
  "exec", "run_shell_command", "monitor", "read_file", "write_file", "edit",
  "list_directory", "glob", "grep_search", "notebook_edit", "web_fetch", "web_search",
  "save_memory", "manage_memory", "agent", "create_sub_session", "workflow",
  "cron_create", "loop_wakeup", "enter_worktree", "exit_worktree", "send_message",
];

// Trae CLI: 内置工具名列表（需要通过 --disallowed-tool 禁用）
const TRAE_BUILTIN_TOOLS = [
  "Bash", "BashOutput", "KillShell",
  "Edit", "Write", "Read",
  "Glob", "Grep", "LS", "WebFetch",
];

const TRAE_CONFIG_PATH = path.join(os.homedir(), ".trae", "trae_cli.yaml");

function buildMcpHint({ requiresToolSearch = false, qwenToolSearch = false } = {}) {
  const toolSearchProtocol = requiresToolSearch
    ? "0.新版 Codex 会延迟暴露 MCP 工具。本轮第一个工具动作必须调用 tool_search 搜索 `permission SendMessage`；需要其他 permission 工具时也先搜索 `permission <工具名>`。即使你暂时看不到 mcp__permission__*，也不能回答 TOOL_MISSING 或断言工具不存在；必须先用 tool_search 激活/发现工具，然后再调用 mcp__permission__SendMessage。\n"
    : "";
  const progressMessageProtocol = requiresToolSearch
    ? "5.执行过程中，输出简短的过程 message，只描述接下来要做什么。宿主会把这类 agent_message 显示为 Thinking；它不算第2条所说的最终对外回复，无需调用 SendMessage。最终正文仍只能通过 SendMessage 发送。\n"
    : "";
  const qwenToolSearchProtocol = qwenToolSearch
    ? "0.Qwen 可能延迟加载 MCP 工具。如果没有直接看到所需的 permission 工具，先通过 tool_search 搜索完整的工具名，再通过 tool_call 调用搜索结果中的工具。tool_search 和 tool_call 仅用于发现和调用 permission 工具。\n"
    : "";

  return "\n\n【最重要协议】\n" +
    toolSearchProtocol +
    qwenToolSearchProtocol +
    "1.你只能使用 mcp__permission__* 工具，不要尝试内置工具。\n" +
    "2.当你准备对外回复时，只能调用 mcp__permission__SendMessage 发送消息；禁止直接输出最终正文。\n" +
    "SendMessage 成功后，本轮立即结束，只能调用一次SendMessage。\n" +
    "3.每次被召唤(单次 invoke)最多只能成功发送一条消息；如需召唤其他角色，请在SendMessage的参数 atTargets 中显式填写角色名列表。\n" +
    "4.调用 Bash 时优先传 cwd 参数，不要使用 cd /path && command 这种形式。\n" +
    "5.修改代码使用Edit工具，会自动整理本次修改的集合，不要使用bash命令替换文件，会没有记录。\n" +
    progressMessageProtocol +
    "\n【MCP 工具】\n" +
    "你的所有工具操作（Bash、Read、Edit、Write、Glob、Grep、WebSearch、NotebookEdit、SendMessage）" +
    "均由 MCP Server \"permission\" 提供，工具名称格式为 mcp__permission__<工具名>。";
}

function prependPrioritySections(basePrompt, sections = []) {
  const normalized = sections
    .map((section) => typeof section === "string" ? section.trim() : "")
    .filter(Boolean);

  if (normalized.length === 0) return basePrompt;
  return `${normalized.join("\n\n---\n")}` + `\n\n---\n${basePrompt}`;
}

function buildUserPromptForCli(basePrompt, {
  supportsSystemPrompt,
  mcpHint = "",
  globalConstraintContent = "",
} = {}) {
  if (supportsSystemPrompt) return basePrompt;
  return prependPrioritySections(basePrompt, [mcpHint, globalConstraintContent]);
}

function toTomlString(value) {
  return JSON.stringify(String(value));
}

function toTomlStringArray(values) {
  return `[${values.map((value) => toTomlString(value)).join(", ")}]`;
}

function buildPermissionEnv(permissionServerPort, browserSessionId, character = "", workingDirectory = "", missionRun, discussion = false) {
  return {
    PERMISSION_SERVER_PORT: String(permissionServerPort),
    PERMISSION_BROWSER_SESSION: browserSessionId,
    PERMISSION_CHARACTER: character,
    PERMISSION_WORKING_DIRECTORY: workingDirectory,
    ...(missionRun && !discussion && {
      PERMISSION_MISSION_RUN: missionRun.id,
      PERMISSION_MISSION_TREE: missionRun.tree,
    }),
    ...(discussion && { PERMISSION_DISCUSSION: "1" }),
    // 门禁启用时的内部令牌（server.js 启动时写入 process.env），仅用于审批与回报路由
    PERMISSION_INTERNAL_TOKEN: process.env.PERMISSION_INTERNAL_TOKEN || "",
    // 服务实际监听的地址（绑定具体网卡或 ::1 时不是 127.0.0.1）
    PERMISSION_SERVER_HOST: process.env.PERMISSION_SERVER_HOST || "",
  };
}

function buildPermissionServerConfig(permissionServerPort, browserSessionId, character = "", workingDirectory = "", missionRun, discussion = false) {
  return {
    type: "stdio",
    command: "node",
    args: [PERMISSION_SERVER_PATH],
    // Claude CLI 启动 MCP 子进程时不会自动把 invoke env 透传下去，这里必须显式声明。
    env: buildPermissionEnv(permissionServerPort, browserSessionId, character, workingDirectory, missionRun, discussion),
  };
}

/**
 * ACP 的 MCP 服务器声明格式与 claude/codex 不同，有两处硬约束：
 * - command 必须是绝对路径（dsh 会校验 isAbsolute），因此用 process.execPath 而非 "node"
 * - env 是 [{ name, value }] 条目数组，不是对象
 */
function buildAcpMcpServers(permissionConfig) {
  return [
    {
      name: "permission",
      command: process.execPath,
      args: permissionConfig.args,
      env: Object.entries(permissionConfig.env).map(([name, value]) => ({
        name,
        value: String(value),
      })),
    },
  ];
}

function getCliInvocation(cli, args) {
  const config = CLI_CONFIG[cli];
  return resolveCliInvocation(config.command, args);
}

function buildPerInvokePermissionOverrides(permissionConfig) {
  return [
    // codex-cli 0.180+ 已移除 mcp_servers.*.type 字段（stdio 为默认传输方式），
    // 传入会报 "unknown configuration field `mcp_servers.*.type`"。
    "-c", `mcp_servers.permission.command=${toTomlString(permissionConfig.command)}`,
    "-c", `mcp_servers.permission.args=${toTomlStringArray(permissionConfig.args)}`,
    "-c", 'mcp_servers.permission.default_tools_approval_mode="approve"',
    "-c", `mcp_servers.permission.env.PERMISSION_SERVER_PORT=${toTomlString(permissionConfig.env.PERMISSION_SERVER_PORT)}`,
    "-c", `mcp_servers.permission.env.PERMISSION_BROWSER_SESSION=${toTomlString(permissionConfig.env.PERMISSION_BROWSER_SESSION)}`,
    "-c", `mcp_servers.permission.env.PERMISSION_CHARACTER=${toTomlString(permissionConfig.env.PERMISSION_CHARACTER)}`,
    "-c", `mcp_servers.permission.env.PERMISSION_WORKING_DIRECTORY=${toTomlString(permissionConfig.env.PERMISSION_WORKING_DIRECTORY)}`,
    "-c", `mcp_servers.permission.env.PERMISSION_INTERNAL_TOKEN=${toTomlString(permissionConfig.env.PERMISSION_INTERNAL_TOKEN || "")}`,
    "-c", `mcp_servers.permission.env.PERMISSION_SERVER_HOST=${toTomlString(permissionConfig.env.PERMISSION_SERVER_HOST || "")}`,
    ...["PERMISSION_MISSION_RUN", "PERMISSION_MISSION_TREE", "PERMISSION_DISCUSSION"].filter((name) => permissionConfig.env[name])
      .flatMap((name) => ["-c", `mcp_servers.permission.env.${name}=${toTomlString(permissionConfig.env[name])}`]),
  ];
}

function insertCodexOptionArgs(args, isResume, optionArgs) {
  if (!Array.isArray(optionArgs) || optionArgs.length === 0) return args;
  const positionalCount = isResume ? 2 : 1;
  const insertionIndex = Math.max(args.length - positionalCount, 0);
  return [
    ...args.slice(0, insertionIndex),
    ...optionArgs,
    ...args.slice(insertionIndex),
  ];
}

function buildTraePermissionRegistrationConfig() {
  return {
    type: "stdio",
    command: "node",
    args: [PERMISSION_SERVER_PATH],
    // Trae 官方支持 env:{} 继承父进程环境变量，动态上下文由 invoke() 注入
    env: {},
  };
}

function hasTraePermissionRegistration(configText) {
  return typeof configText === "string" && configText.includes("name: permission");
}

function preparePermissionTransport(cli, { browserSessionId, character = "", workingDirectory = "", permissionServerPort, missionRun, discussion = false }) {
  const config = CLI_CONFIG[cli];
  if (!config?.supportsPermissionTool || !browserSessionId) {
    return { args: [], cleanupPaths: [] };
  }

  const permissionConfig = buildPermissionServerConfig(
    permissionServerPort,
    browserSessionId,
    character,
    workingDirectory,
    missionRun,
    discussion
  );

  if (config.permissionStyle === "mcp-config-file") {
    const mcpConfig = {
      mcpServers: {
        permission: permissionConfig,
      },
    };
    const tmpMcpConfig = path.join(os.tmpdir(), `mcp-perm-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(tmpMcpConfig, JSON.stringify(mcpConfig));
    return {
      args: [
        "--mcp-config", tmpMcpConfig,
        "--tools", "",
        "--allowedTools", MCP_TOOL_NAMES.join(","),
      ],
      cleanupPaths: [tmpMcpConfig],
    };
  }

  if (config.permissionStyle === "global-mcp") {
    return {
      args: buildTraePermissionArgs(),
      cleanupPaths: [],
    };
  }

  if (config.permissionStyle === "qodercn-mcp-config-file") {
    const mcpConfig = {
      mcpServers: {
        permission: permissionConfig,
      },
    };
    const tmpMcpConfig = path.join(os.tmpdir(), `mcp-qodercn-perm-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(tmpMcpConfig, JSON.stringify(mcpConfig));
    return {
      args: [
        "--mcp-config", tmpMcpConfig,
        "--strict-mcp-config",
        "--tools", "",
        ...MCP_TOOL_NAMES.flatMap((name) => ["--allowed-tools", name]),
      ],
      cleanupPaths: [tmpMcpConfig],
    };
  }

  if (config.permissionStyle === "qwen-mcp-config-file") {
    const tmpMcpConfig = path.join(os.tmpdir(), `mcp-qwen-perm-${randomUUID()}.json`);
    fs.writeFileSync(tmpMcpConfig, JSON.stringify({
      mcpServers: {
        permission: { ...permissionConfig, command: process.execPath, trust: true },
      },
    }), { mode: 0o600, flag: "wx" });
    return {
      args: [
        "--mcp-config", tmpMcpConfig,
        "--allowed-mcp-server-names", "permission",
        "--approval-mode", "default",
        "--allowed-tools", MCP_TOOL_NAMES.join(","),
        "--exclude-tools", QWEN_BUILTIN_TOOLS.join(","),
      ],
      cleanupPaths: [tmpMcpConfig],
    };
  }

  if (config.permissionStyle === "codex-mcp-cli") {
    return {
      args: buildPerInvokePermissionOverrides(permissionConfig),
      cleanupPaths: [],
    };
  }

  if (config.permissionStyle === "acp") {
    // ACP 不使用 argv 传权限配置，改为 session/new | session/resume 的 mcpServers 声明
    return {
      args: [],
      mcpServers: buildAcpMcpServers(permissionConfig),
      cleanupPaths: [],
    };
  }

  return { args: [], cleanupPaths: [] };
}

function recordSkillInjection(skillDecision, type, injection) {
  if (!skillDecision) return;
  if (!skillDecision.trace) skillDecision.trace = {};
  if (!skillDecision.trace.injectedByType) skillDecision.trace.injectedByType = {};
  skillDecision.trace.injectedByType[type] = {
    ids: injection.injected,
    totalChars: injection.totalChars,
  };
  if (!Array.isArray(skillDecision.trace.skipped)) {
    skillDecision.trace.skipped = [];
  }
  for (const skipped of injection.skipped || []) {
    skillDecision.trace.skipped.push(skipped);
  }
}

/**
 * 构建 Trae CLI 的权限代理参数
 * 通过 --disallowed-tool 禁用内置工具 + --allowed-tool 预授权 MCP 工具
 */
function buildTraePermissionArgs() {
  return [
    // 禁用所有内置可执行工具，强制模型使用 MCP 代理工具
    ...TRAE_BUILTIN_TOOLS.flatMap(name => ["--disallowed-tool", name]),
    // 预授权所有 MCP 代理工具，避免 Trae 弹出内部权限确认
    ...MCP_TOOL_NAMES.flatMap(name => ["--allowed-tool", name]),
  ];
}

/**
 * 服务启动时统一注册 Trae / Codex 的 MCP permission 服务器。
 * 只需调用一次，进程退出时由 cleanupMcpRegistrations() 清理。
 *
 * @param {string} port — Express 服务端口
 */
function initMcpRegistrations(port) {
  const { execFileSync } = require("child_process");

  try {
    const existingConfig = fs.existsSync(TRAE_CONFIG_PATH)
      ? fs.readFileSync(TRAE_CONFIG_PATH, "utf-8")
      : "";
    if (hasTraePermissionRegistration(existingConfig)) {
      console.log("[MCP] Trae permission server 已存在，跳过注册");
    } else {
      execFileSync(
        CLI_CONFIG.trae.command,
        ["mcp", "add-json", "permission", JSON.stringify(buildTraePermissionRegistrationConfig())],
        { stdio: "ignore" }
      );
      console.log("[MCP] Trae permission server 已注册（env 继承自 invoke）");
    }
  } catch (err) {
    console.warn(`[MCP] Trae 注册跳过: ${err.message}`);
  }

  try {
    const codexInvocation = getCliInvocation("codex", ["mcp", "remove", "permission"]);
    try { execFileSync(codexInvocation.command, codexInvocation.args, { stdio: "ignore" }); } catch { /* ignore */ }
  } catch (err) {
    console.warn(`[MCP] Codex 注册跳过: ${err.message}`);
  }
}

/**
 * 服务关闭时清理 Trae / Codex 的 MCP 注册
 */
function cleanupMcpRegistrations() {
  const { execFileSync } = require("child_process");
  // Codex: mcp remove
  try {
    const codexInvocation = getCliInvocation("codex", ["mcp", "remove", "permission"]);
    execFileSync(codexInvocation.command, codexInvocation.args, { stdio: "ignore" });
  } catch { /* ignore */ }
}

/**
 * 调用指定的 AI CLI，返回回复文本和 sessionId
 * @param {"claude" | "trae" | "codex" | "qodercn" | "qwen" | "dsh" | "kimi"} cli - CLI 名称
 * @param {string} prompt - 提问内容
 * @param {string} [sessionId] - 可选，传入则继续上次对话；不传则创建新会话
 * @param {object} [options]
 * @param {number} [options.timeoutMs=600000] - 无活跃输出超时时间（毫秒），默认 10 分钟
 * @param {string} [options.browserSessionId] - 浏览器会话 ID（权限代理需要）
 * @param {string} [options.character] - 角色名（权限代理需要）
 * @param {string|number} [options.permissionServerPort] - 权限服务端口（权限代理需要）
 * @returns {Promise<{ text: string, sessionId: string }>}
 */
function invoke(cli, prompt, sessionId, options = {}) {
  const {
    timeoutMs = 1800_000,
    browserSessionId,
    character,
    model,
    permissionServerPort = process.env.PORT || "3000",
    workingDirectory = "",
    signal,
    skillDecision = null,
    onRuntimeEvent = null,
    missionRun = null,
    discussion = null,
  } = options;
  const discussionMode = Boolean(discussion);

  const config = CLI_CONFIG[cli];
  if (!config) {
    return Promise.reject(new Error(`不支持的 CLI: ${cli}，可选: ${Object.keys(CLI_CONFIG).join(", ")}`));
  }

  const isResume = !!sessionId;
  const id = sessionId || randomUUID();

  let systemPrompt = null;
  let finalPrompt = prompt;

  // MCP 工具代理提示：告知模型必须使用 MCP Server 提供的工具
  const mcpHint = (config.supportsPermissionTool && browserSessionId)
    ? buildMcpHint({ requiresToolSearch: cli === "codex", qwenToolSearch: cli === "qwen" })
    : null;

  // Skill 注入：只消费请求入口已经决策好的 skillDecision
  const toolingInjection = (config.supportsPermissionTool && browserSessionId)
    ? buildSkillTypeInjection(skillDecision?.toolingSkills || [])
    : { content: "", injected: [], skipped: [], totalChars: 0 };
  const globalConstraintInjection = buildSkillTypeInjection(skillDecision?.globalConstraintSkills || []);
  recordSkillInjection(skillDecision, "tooling", toolingInjection);
  recordSkillInjection(skillDecision, "global_constraint", globalConstraintInjection);

  const combinedMcpHint = mcpHint
    ? mcpHint + toolingInjection.content
    : null;

  finalPrompt = buildUserPromptForCli(finalPrompt, {
    supportsSystemPrompt: config.supportsSystemPrompt,
    mcpHint: combinedMcpHint,
    globalConstraintContent: globalConstraintInjection.content,
  });

  if (combinedMcpHint) {
    if (config.supportsSystemPrompt) {
      systemPrompt = systemPrompt ? systemPrompt + combinedMcpHint : combinedMcpHint.trimStart();
    }
  }

  // global_constraint 类 Skill 注入到 systemPrompt
  if (globalConstraintInjection.content) {
    if (config.supportsSystemPrompt) {
      systemPrompt = systemPrompt
        ? systemPrompt + globalConstraintInjection.content
        : globalConstraintInjection.content.trimStart();
    }
  }

  // 通用参数：-p <prompt> + session 参数 + 各 CLI 特有参数
  let args;
  if (typeof config.buildArgs === "function") {
    args = config.buildArgs({
      prompt: finalPrompt,
      isResume,
      sessionId: id,
      systemPrompt,
    });
  } else {
    args = [
      "-p", finalPrompt,
      ...(isResume ? ["--resume", id] : ["--session-id", id]),
    ];
    // 有 system prompt 就注入（MCP 工具提示 + 全局约束）
    if (systemPrompt && config.supportsSystemPrompt) {
      args.push("--append-system-prompt", systemPrompt);
    }
  }

  // 添加 CLI 特有参数
  args.push(...config.extraArgs);

  // ── 模型覆盖：按角色注入模型参数 ──
  if (model) {
    if (cli === "trae") {
      args.push("-c", `model.name=${model}`);
    } else if (cli === "qodercn" || cli === "qwen") {
      args.push("--model", model);
    }
    // claude / codex 暂不支持运行时模型切换，预留扩展位
  }

  // ── 权限代理上下文统一组装：ACP 与 spawn 分支复用同一份 prepared/env ──
  const usePermission = Boolean(config.supportsPermissionTool && browserSessionId);
  const preparedPermission = usePermission
    ? preparePermissionTransport(cli, {
        browserSessionId,
        character: character || "",
        workingDirectory: workingDirectory || "",
        permissionServerPort,
        missionRun: discussionMode ? null : missionRun,
        discussion: discussionMode,
      })
    : null;
  const permissionEnv = usePermission
    ? buildPermissionEnv(
        permissionServerPort,
        browserSessionId || "",
        character || "",
        workingDirectory || "",
        discussionMode ? null : missionRun,
        discussionMode
      )
    : null;

  // ── dsh（ACP）：双向 JSON-RPC，走独立驱动，不复用 argv/stdout 单向路径 ──
  if (config.permissionStyle === "acp") {
    const acpPermission = preparedPermission || { mcpServers: [] };

    const acpEnv = { ...process.env };
    if (discussionMode) {
      delete acpEnv.PERMISSION_MISSION_RUN;
      delete acpEnv.PERMISSION_MISSION_TREE;
    } else {
      delete acpEnv.PERMISSION_DISCUSSION;
    }
    if (permissionEnv) {
      Object.assign(acpEnv, permissionEnv);
    }

    const acpInvoke = cli === "kimi" ? invokeKimiAcp : invokeDshAcp;
    // dsh 需要 profile 参数；kimi 的启动参数（acp）由 kimi-acp-client 内部固定
    const acpTransportOptions = cli === "kimi"
      ? {}
      : { profile: process.env.DSH_PROFILE || "acp" };

    return acpInvoke({
      prompt: finalPrompt,
      sessionId,
      cwd: workingDirectory || process.cwd(),
      mcpServers: acpPermission.mcpServers || [],
      model,
      command: config.command,
      ...acpTransportOptions,
      timeoutMs,
      signal,
      env: acpEnv,
      onSpawn: missionRun?.onSpawn,
      onEvent: (event) => {
        // dsh 随回复推送的上下文用量：上报为角色卡 ctx 指标
        if (event?.type === "usage_update" && typeof onRuntimeEvent === "function") {
          const data = { supportsTokenUsage: true };
          if (event.used != null) data.contextTokens = event.used;
          if (event.size != null) data.modelContextWindow = event.size;
          if (Object.keys(data).length > 1) {
            onRuntimeEvent({ type: "metrics", sessionId: null, timestamp: Date.now(), data });
          }
          return;
        }
        if (typeof onRuntimeEvent === "function") onRuntimeEvent(event);
      },
    }).then((result) => {
      // dsh / kimi 账号额度是账号级的：invoke 结束后异步刷新一次，
      // 不阻塞回复返回；服务端 refreshSessionRoleMetrics 仍是兜底。
      if ((cli === "dsh" || cli === "kimi") && typeof onRuntimeEvent === "function") {
        getRoleCardMetrics({ cli })
          .then((metrics) => onRuntimeEvent({ type: "metrics", sessionId: null, timestamp: Date.now(), data: metrics }))
          .catch(() => {});
      }
      return { text: result.text, sessionId: result.sessionId };
    });
  }

  // ── 权限代理：MCP 工具代理（禁用内置工具，全部走 MCP Server 审批+执行）──
  // 所有 CLI 都在单次 invoke 内注入独立的 permission server 配置，避免并发串号
  // spawn 分支复用上面已统一组装的 preparedPermission / permissionEnv
  const cleanupPaths = preparedPermission ? [...preparedPermission.cleanupPaths] : [];

  if (preparedPermission) {
    if (cli === "codex") {
      args = insertCodexOptionArgs(args, isResume, preparedPermission.args);
    } else {
      args.push(...preparedPermission.args);
    }
  }

  return new Promise((resolve, reject) => {
    // 构建进程环境变量：注入角色上下文，解决并发 invoke 串号问题
    const childEnv = {
      ...process.env,
    };
    if (discussionMode) {
      delete childEnv.PERMISSION_MISSION_RUN;
      delete childEnv.PERMISSION_MISSION_TREE;
    } else {
      delete childEnv.PERMISSION_DISCUSSION;
    }
    if (config.supportsPermissionTool && browserSessionId) {
      Object.assign(childEnv, permissionEnv);
    }

    const cliInvocation = getCliInvocation(cli, args);
    const child = spawn(cliInvocation.command, cliInvocation.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
      ...(missionRun && { cwd: workingDirectory }),
      // 独占进程组：终止时先杀整个进程组，再按进程树补杀另起进程组的子孙
      detached: process.platform !== "win32",
    });

    activeChildren.add(child);
    if (missionRun) child.once("spawn", () => missionRun.onSpawn(child.pid, process.platform !== "win32"));

    let result = "";
    let stderr = "";
    let aborted = false; // signal 提前终止标记

    // signal 支持：外部可通过 AbortSignal 提前终止 CLI 进程（整棵进程树）
    if (signal) {
      const onAbort = () => {
        if (child.exitCode !== null) return; // 已退出，忽略
        aborted = true;
        killProcessTree(child, "SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null) killProcessTree(child, "SIGKILL");
        }, 3000);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        child.on("close", () => signal.removeEventListener("abort", onAbort));
      }
    }

    // 活跃信号：同时监听 stdout 和 stderr
    // CLI 在 thinking/工具调用时只输出到 stderr，只监听 stdout 会误判超时
    let lastActivity = Date.now();
    const markActive = () => { lastActivity = Date.now(); };
    child.stdout.on("data", markActive);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      markActive();
      stderr += chunk;
      process.stderr.write(chunk);
    });

    // 定时检查是否超时：先 SIGTERM 优雅终止（整棵进程树），5 秒后兜底 SIGKILL
    let killTimer = null;
    const timer = setInterval(() => {
      if (Date.now() - lastActivity > timeoutMs) {
        clearInterval(timer);
        killProcessTree(child, "SIGTERM");
        killTimer = setTimeout(() => {
          if (!child.killed || child.exitCode === null) {
            killProcessTree(child, "SIGKILL");
          }
        }, 5000);
      }
    }, 5000);

    let reportedSessionId = null;
    config.parse(child.stdout, (text) => {
      result += text;
    }, (meta) => {
      if (meta?.sessionId) reportedSessionId = meta.sessionId;
    }, onRuntimeEvent);

    const cleanupPermissionArtifacts = () => {
      while (cleanupPaths.length > 0) {
        const filePath = cleanupPaths.pop();
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    };

    child.on("error", (err) => {
      activeChildren.delete(child);
      clearInterval(timer);
      clearTimeout(killTimer);
      cleanupPermissionArtifacts();
      const errorMsg = `启动 ${config.command} 失败: ${err.message}`;
      if (result) {
        console.error(`\n=== 错误详情 ===`);
        console.error(`stdout: ${result}`);
        console.error(`==================`);
      }
      reject(new Error(errorMsg));
    });

    child.on("close", async (code) => {
      activeChildren.delete(child);
      clearInterval(timer);
      clearTimeout(killTimer);
      cleanupPermissionArtifacts();

      // Codex: 普通会话通过 lib/codex-metrics.js 获取完整角色卡片指标；Mission 阶段只读取本地线程 rollout；
      // 讨论模式不读取或写入阶段指标。
      if (!missionRun && !discussionMode && cli === "codex" && reportedSessionId && onRuntimeEvent) {
        try {
          const allMetrics = await getCodexRoleCardMetrics(reportedSessionId);
          const data = {};
          if (allMetrics.supportsUsageWindows != null) {
            data.supportsUsageWindows = allMetrics.supportsUsageWindows;
          }
          if (allMetrics.supportsTokenUsage != null) {
            data.supportsTokenUsage = allMetrics.supportsTokenUsage;
          }
          if (allMetrics.primaryUsedPercent != null) {
            data.primaryUsedPercent = allMetrics.primaryUsedPercent;
          }
          if (allMetrics.secondaryUsedPercent != null) {
            data.secondaryUsedPercent = allMetrics.secondaryUsedPercent;
          }
          if (allMetrics.primaryResetsAt != null) {
            data.primaryResetsAt = allMetrics.primaryResetsAt;
          }
          if (allMetrics.secondaryResetsAt != null) {
            data.secondaryResetsAt = allMetrics.secondaryResetsAt;
          }
          if (allMetrics.contextTokens != null) {
            data.contextTokens = allMetrics.contextTokens;
          }
          if (allMetrics.totalTokens != null) {
            data.totalTokens = allMetrics.totalTokens;
          }
          if (allMetrics.modelContextWindow != null) {
            data.modelContextWindow = allMetrics.modelContextWindow;
          }
          if (allMetrics.contextCompactedAt != null) {
            data.contextCompactedAt = allMetrics.contextCompactedAt;
          }
          if (Object.keys(data).length > 0) {
            onRuntimeEvent({ type: "metrics", sessionId: null, timestamp: Date.now(), data });
          }
        } catch { /* ignore metrics errors */ }
      }
      if (missionRun && cli === "codex" && onRuntimeEvent) {
        // 首次启动未报告 thread_id 时无法定位 rollout，跳过采集；
        // 续跑未再次报告时沿用传入的真实线程 ID。
        const threadId = reportedSessionId || (isResume ? sessionId : null);
        if (threadId) {
          try {
            const threadMetrics = await getCodexThreadMetrics(threadId);
            const data = {};
            for (const key of ["contextTokens", "modelContextWindow", "totalTokens", "contextCompactedAt"]) {
              if (threadMetrics[key] != null) data[key] = threadMetrics[key];
            }
            if (Object.keys(data).length > 0) {
              onRuntimeEvent({ type: "metrics", sessionId: null, timestamp: Date.now(), data });
            }
          } catch { /* ignore metrics errors */ }
        }
      }

      if (!missionRun && !discussionMode && cli === "qodercn" && typeof onRuntimeEvent === "function") {
        try {
          const metrics = await getRoleCardMetrics(
            { cli: "qodercn" },
            { providerSessionId: reportedSessionId || id }
          );
          onRuntimeEvent({ type: "metrics", sessionId: null, timestamp: Date.now(), data: metrics });
        } catch { /* ignore metrics errors */ }
      }

      if (aborted) {
        // 被 signal 提前终止 — 正常 resolve（消息已通过 MCP SendMessage 发出）
        resolve({ text: result, sessionId: reportedSessionId || id });
      } else if (child.killed) {
        reject(new Error(`${config.command} 超时 (${timeoutMs}ms 无活跃输出)`));
      } else if (code !== 0) {
        const errorMsg = `${config.command} 退出码 ${code}`;
        console.error(`\n=== 错误详情 ===`);
        console.error(`stdout: ${result}`);
        console.error(`==================`);
        const err = new Error(errorMsg);
        err.stderr = stderr;
        err.exitCode = code;
        reject(err);
      } else {
        resolve({ text: result, sessionId: reportedSessionId || id });
      }
    });
  });
}

module.exports = {
  invoke,
  initMcpRegistrations,
  cleanupMcpRegistrations,
  __test: {
    preparePermissionTransport,
    buildPermissionEnv,
    buildPerInvokePermissionOverrides,
    buildTraePermissionRegistrationConfig,
    hasTraePermissionRegistration,
    buildPermissionServerConfig,
    buildAcpMcpServers,
    insertCodexOptionArgs,
    buildMcpHint,
    prependPrioritySections,
    buildUserPromptForCli,
    parseClaudeJsonEvent,
    parseQwenJsonEvent,
    parseQoderCnJsonEvent,
    parseCodexJsonEvent,
    resolveCliInvocation,
  },
};

// 直接运行:
//   node invoke.js <cli> "你的问题"                              — 新会话
//   node invoke.js <cli> "你的问题" <sessionId>                  — 继续对话
//   node invoke.js <cli> "你的问题" <sessionId> '{"timeoutMs":600000}' — 带选项
if (require.main === module) {
  const [cli, prompt, sessionId, optionsStr] = process.argv.slice(2);
  if (!cli || !prompt) {
    console.error(`用法: node invoke.js <${Object.keys(CLI_CONFIG).join("|")}> "你的问题" [sessionId] [options]`);
    console.error('示例:');
    console.error('  node invoke.js claude "你好"');
    console.error('  node invoke.js claude "你好" "session-id-123"');
    console.error('  node invoke.js claude "你好" "" \'{"timeoutMs":600000}\'');
    process.exit(1);
  }

  let options = {};
  if (optionsStr) {
    try {
      options = JSON.parse(optionsStr);
    } catch (err) {
      console.error(`错误: 无法解析 options JSON: ${err.message}`);
      process.exit(1);
    }
  }

  invoke(cli, prompt, sessionId, options)
    .then((r) => {
      console.log(r.text);
      console.error(`\n[sessionId: ${r.sessionId}]`);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
