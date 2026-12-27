# ai-agent-demo

## 启动

```bash
node server.js            # 默认 http://127.0.0.1:3000，仅本机可访问
PORT=8080 node server.js  # 换端口
```

### Mission 工作流试用

使用 Node.js 22.13+、Git 2.38+，并安装项目依赖。运行 `npm start`，在右侧「角色状态」上方打开 **Mission Table**。

1. 打开「工作流设置」，选择已登录可用的 SE、开发角色并保存。设计、开发、合并并发默认均为 1，恢复检查默认 30 秒。
2. 发布 Mission，填写需求和验收标准，选择 Git 代码目录并加载目标分支。试用时可先在测试仓库创建一个本地目标分支，日常工作树切到其他分支。首次调度会创建专属会话，之后从 Mission 详情查看所有阶段记录。
3. SE 提交方案后，在 **Permission Table** 预览并选择 Pass 或填意见打回。开发在独立 worktree 执行，SE 验收后由开发提交 feature 分支。需要确认的日常工具请求也可在 Permission Table 操作。
4. Mission 出现阻塞时，可在专属会话中直接向 Mission 角色发消息确认问题细节、追问或讨论处理意见（消息开头可用 `@角色名` 选择该 Mission 配置的其他可用角色）；讨论不会推进阶段或重试任务。确认后需要继续推进时，在 Mission Table 详情中点击「重试」，人工讨论记录会作为近期消息随该阶段上下文交给执行角色。
5. 在最终验收查看方案、提交、代码差异与 worktree，再选择 Pass 或打回。Pass 后 SE 合入目标分支。合并成功后自动清理干净的受管工作树，详情会显示清理结果或重试入口。
5. 验证任务恢复时，可在开发角色已经产生变更后结束测试用的 CLI 进程。原角色会在同一会话和 worktree 被重新调度，检查已有修改并继续或补报。角色卡的「已完成任务」可打开分阶段统计。

使用 `node --test test/test-mission-workflow.js test/test-mission-http.js` 复验主链路、两次评审打回、漏报恢复、并发限制、Git 合并和清理。Mission 数据默认保存在 `role-system/data/missions.sqlite`，可用 `MISSION_DB_PATH` 指定其他位置。

## Windows PowerShell

安装 Node.js 和 Git for Windows，确保 `node`、`npm.cmd` 与 `git` 可以在 PowerShell 中调用。在项目目录执行：

```powershell
npm.cmd ci
npm.cmd start
```

默认访问 `http://127.0.0.1:3000`。如需使用其他端口，启动前执行 `$env:PORT = '8080'`。

- 安装依赖后，消息 Markdown、代码高亮和 Mermaid 由浏览器使用应用自身提供的资源渲染，无需访问外部 CDN。
- Bash 工具保留 Bash 语法，并自动在 Git for Windows 安装目录中查找 Git Bash。也可用 `$env:GIT_BASH_PATH` 指定 `bash.exe` 的完整路径。
- Grep 工具需要 PATH 中的 `rg`（ripgrep）。
- Office MCP 需要 Python 3。在 PowerShell 中执行 `python -m pip install -r python/requirements.txt`。使用虚拟环境或单独的 Python 安装时，可将 `$env:OFFICE_PYTHON` 设为相应 `python.exe` 的完整路径，并使用同一个解释器安装依赖。
- 在 Windows 上安装并登录所选角色使用的 CLI，确保其可执行文件或 npm 启动脚本在 `PATH` 中。

## 选择工作目录

「对话设置」和「新建会话」的工作目录输入框旁有「浏览」按钮，通过只读接口 `GET /api/workspace/directories` 列出运行 `ai-agent-demo` 的机器上的文件夹（Linux 无桌面环境也可用，手机或其他电脑打开网页看到的是同一台服务端的目录）。该接口与其他 `/api/*` 一样受访问门禁保护，只能返回目录导航信息。

Linux 默认从 `/` 开始浏览，macOS 和 Windows 默认从服务的启动工作目录开始。可用 `WORKSPACE_BROWSER_ROOTS` 覆盖默认根目录。配置多个根目录时按系统路径分隔符拼接（Linux/macOS 用 `:`，Windows 用 `;`）。请求路径及其符号链接真实路径都必须落在可浏览的根目录范围内。

```bash
# Linux / macOS：配置多个根目录
WORKSPACE_BROWSER_ROOTS=/home/me/projects:/home/me/work node server.js
```

```powershell
# Windows PowerShell：配置多个根目录
$env:WORKSPACE_BROWSER_ROOTS = 'C:\projects;D:\work'
npm.cmd start
```

## Qwen Code

安装并配置 Qwen Code。Windows PowerShell 可用 `npm.cmd install -g @qwen-code/qwen-code`，安装后运行 `qwen.cmd` 完成登录或模型配置。服务启动后，在新增或编辑角色时选择 `qwen`。角色的 Model 字段可选，留空时使用 Qwen Code 自己的模型配置。

本项目使用 `qwen -p ... --output-format stream-json` 调用 Qwen Code，后续轮次按会话 ID 恢复。网页回复和工具审批沿用应用的 `permission` MCP 服务。若 CLI 未加入 `PATH`，可在服务启动前用 `QWEN_CLI_COMMAND` 指定可执行文件或 Node.js 入口路径。

```powershell
node invoke.js qwen "用一句话介绍你自己"
```

## 跨设备访问

默认只监听回环地址，手机/其他电脑访问不到，且不启用门禁。需要跨设备时显式设置 `HOST`（非回环地址会强制启用门禁）；也可以只设置 `ACCESS_TOKEN` 而保持回环监听，用于本机 TLS 反向代理对外发布的部署。门禁启用后页面、全部 `/api/*`（含会话列表、历史、SSE）与静态资源都需要令牌，**本机浏览器也不例外**（不按来源地址放行，避免"远端 → 本机反向代理 → 回环上游"绕过门禁）：

```bash
HOST=0.0.0.0 ACCESS_TOKEN=你的令牌 node server.js   # 局域网直连
ACCESS_TOKEN=你的令牌 node server.js                # 仍只听 127.0.0.1，由 nginx/Caddy 做 TLS 反代对外
```

启动日志会打印访问地址 `http://<本机IP>:PORT/?token=…`，用该链接打开即写入 HttpOnly Cookie，后续 `fetch` 与 `EventSource` 自动带令牌（本机浏览器请用同一链接或 `http://127.0.0.1:PORT/?token=…`）。绑定非回环地址却未设置 `ACCESS_TOKEN` 时，每次启动随机生成一个（重启后变化，需重新复制链接）。permission-server / 工具结果回报走服务端自动生成的内部令牌 `PERMISSION_INTERNAL_TOKEN`，只对工具审批、回报及 Mission 内部 MCP 路由有效（`/api/permission-request`、`/api/permission-response`、`/api/tool-result`、`/api/mcp-send-message`、`/api/web-search`、`/api/missions/mcp`），读不到会话历史与文件快照；它们连接的目标地址由服务端按实际监听地址注入 `PERMISSION_SERVER_HOST`（通配监听回落 `127.0.0.1`），因此绑定具体网卡地址或 `::1` 也能正常回报。如需缓解 DNS 重绑定可设置 `ALLOWED_HOSTS`（逗号分隔的 Host 白名单，只收紧不放行；内部路由在持正确内部令牌时豁免该校验，否则白名单会挡住 permission-server 的回报）。

反代部署要点：上游保持回环监听，代理侧关闭缓冲（`proxy_buffering off`）以支持 `/api/events` 的 SSE，并拉长 `proxy_read_timeout`；建议同时在代理层加一层认证，应用侧只有单令牌、无吊销手段。

注意：服务本身是明文 HTTP，令牌持有者可读取全部会话历史与 `chat-logs` 中的完整文件快照（`execution.before/after`）。公网或不可信网络请叠加 TLS 反向代理，或改用 VPN/SSH 隧道。详见 `docs/plans/2026-10-10-cross-device-access-token.md`。

## WebSearch（DeepSeek 联网搜索）

各 CLI 的 `mcp__permission__WebSearch` 走统一链路：permission-server 审批 → 主服务 `/api/web-search`（内部路由，需一次性审批 requestId 且 query 与批准一致）→ DeepSeek Messages API（`web_search_20250305` 服务端工具）。凭据只由主服务进程保管，不注入任何 CLI 子进程。

| 环境变量 | 默认／规则 |
|---|---|
| `DEEPSEEK_API_KEY` | 优先凭据；设置后忽略凭据文件 |
| `DEEPSEEK_SEARCH_CREDENTIALS_FILE` | 可选；显式指定时读取 dsh 格式 YAML 的 `refs.DEEPSEEK_API_KEY`。两者都未设置时，主服务默认回落到 `~/.dsh/.credentials.yaml`（仅文件存在时生效） |
| `DEEPSEEK_SEARCH_BASE_URL` | `https://api.deepseek.com/anthropic/v1`，必须为合法 HTTPS URL |
| `DEEPSEEK_SEARCH_MODEL` | `deepseek-v4-flash` |
| `DEEPSEEK_SEARCH_TIMEOUT_MS` | `60000`，范围 1000–120000 |
| `DEEPSEEK_SEARCH_MAX_RESULTS` | `8`，范围 1–20 |

复用本机 dsh 已保存凭据的启动方式：

```bash
DEEPSEEK_SEARCH_CREDENTIALS_FILE=/Users/inky/.dsh/.credentials.yaml node server.js
```

错误排查：MCP 返回的错误文本以 `[CODE]` 开头——`WEB_SEARCH_CREDENTIAL_MISSING`（未配置凭据）、`WEB_SEARCH_CONFIG_ERROR`（配置/凭据文件非法）、`WEB_SEARCH_TIMEOUT`（上游超时）、`WEB_SEARCH_UPSTREAM_ERROR`（401/403 凭据无效、429 限流、5xx 不可用）、`WEB_SEARCH_PROTOCOL_ERROR`（上游响应结构异常）。配置错误只在搜索调用时返回，不影响聊天服务启动。

真实 API 冒烟（默认只打印用法，显式 `--live` 才发起付费调用）：

```bash
DEEPSEEK_SEARCH_CREDENTIALS_FILE=/Users/inky/.dsh/.credentials.yaml \
  node scripts/deepseek-web-search-smoke.js --live --query "你的查询"
```

## 测试

```bash
node test/test-deepseek-web-search.js   # provider 离线测试（注入 fetch，不连付费 API）
node test/test-web-search.js            # 审批/路由 + 真实 MCP stdio 集成（provider 打桩）
node test/test-access-gate.js
node test/test-file-diff-display.js
```
