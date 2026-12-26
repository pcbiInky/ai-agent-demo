#!/usr/bin/env node
// 深色主题自验（jsdom）
// 覆盖：默认浅色、设置内双向切换与持久化、外观页签显隐、
//      预置偏好启动即时生效、非法值与存储读写异常、
//      主题切换保留会话/草稿/展开状态、会话切换、Skill 异步刷新防串页签、
//      保存角色回归、静态资源顺序与深色变量检查
const fs = require("fs");
const path = require("path");

let JSDOM = null;
try {
  JSDOM = require("jsdom").JSDOM;
} catch (err) {
  console.error(`❌ 无法加载 jsdom（请先 npm install）：${err.message}`);
  process.exit(1);
}

let passed = 0;
let failed = 0;
function assert(condition, label) {
  if (condition) { console.log(`✅ ${label}`); passed += 1; }
  else { console.log(`❌ ${label}`); failed += 1; }
}

const publicDir = path.join(__dirname, "..", "public");
const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
const themeJs = fs.readFileSync(path.join(publicDir, "theme.js"), "utf8");
const appJs = fs.readFileSync(path.join(publicDir, "app.js"), "utf8");
const styleCss = fs.readFileSync(path.join(publicDir, "style.css"), "utf8");

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload)),
  };
}

function hexToRgb(hex) {
  const value = String(hex || "").replace("#", "");
  const full = value.length === 3 ? value.split("").map((ch) => ch + ch).join("") : value;
  return [0, 2, 4].map((index) => parseInt(full.slice(index, index + 2), 16));
}

function relativeLuminance(hex) {
  const channels = hexToRgb(hex).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(foreground, background) {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function createDom(options = {}) {
  const requests = [];
  const esInstances = [];
  let skillsGate = null;
  const sessionsList = [
    { sessionId: "sess-1", title: "会话一", messageCount: 1, lastMessageAt: Date.now() },
    { sessionId: "sess-2", title: "会话二", messageCount: 2, lastMessageAt: Date.now() },
  ];
  let sessionMeta = { title: "测试会话", titleCustomized: true, workingDirectory: "/root/proj" };

  class MockEventSource {
    constructor(url) { this.url = url; this.listeners = {}; esInstances.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    close() {}
  }

  async function stubFetch(url, fetchOptions = {}) {
    requests.push({
      url: String(url),
      method: fetchOptions.method || "GET",
      body: fetchOptions.body ? JSON.parse(fetchOptions.body) : null,
    });
    const target = String(url);
    if (target.includes("/api/history")) {
      return okResponse({ sessionId: "sess-1", messages: [], lastSeq: 0, activeThinking: [], pendingApprovals: [] });
    }
    if (target.includes("/api/characters")) {
      return okResponse({
        characters: {
          YYF: { cli: "codex", id: "r1", model: "", contextWindow: 262144 },
          Faker: { cli: "claude", id: "r2", model: "", contextWindow: 262144 },
        },
      });
    }
    if (target.includes("/members") && !target.includes("runtime-metrics")) {
      return okResponse({ members: [] });
    }
    if (target.includes("/api/sessions/") && target.includes("skill-traces")) {
      return okResponse({ traces: [] });
    }
    if (target.includes("/api/sessions/") && !target.includes("runtime-metrics")) {
      if (fetchOptions.method === "PATCH") {
        const patch = JSON.parse(fetchOptions.body);
        sessionMeta = { ...sessionMeta, ...patch };
        return okResponse({ session: sessionMeta });
      }
      return okResponse({ session: sessionMeta, members: [] });
    }
    if (target.startsWith("/api/roles/") && fetchOptions.method === "PATCH") {
      return okResponse({ ok: true });
    }
    if (target === "/api/sessions" && fetchOptions.method === "POST") {
      return okResponse({ ok: true, sessionId: JSON.parse(fetchOptions.body).sessionId });
    }
    if (target === "/api/sessions") return okResponse({ sessions: sessionsList });
    if (target.includes("/api/skills")) {
      if (skillsGate) await skillsGate.promise;
      return okResponse({ skills: [], config: null });
    }
    if (target.includes("/api/roles")) return okResponse({ roles: [] });
    return okResponse({});
  }

  const dom = new JSDOM(indexHtml, {
    runScripts: "outside-only",
    url: "http://localhost/",
    beforeParse(window) {
      window.fetch = (url, fetchOptions) => stubFetch(url, fetchOptions || {});
      window.EventSource = MockEventSource;
      window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
      window.ResizeObserver = class { observe() {} disconnect() {} };
      window.sessionStorage.removeItem("sessionId");
      try {
        Object.defineProperty(window, "crypto", { value: undefined, configurable: true });
      } catch {
        try { window.crypto = undefined; } catch { /* ignore */ }
      }
    },
  });

  if (options.storedTheme !== undefined) {
    dom.window.localStorage.setItem("aiChatArenaTheme", options.storedTheme);
  }
  if (options.setupWindow) options.setupWindow(dom.window);
  if (options.evalTheme !== false) dom.window.eval(themeJs);

  return {
    dom,
    window: dom.window,
    document: dom.window.document,
    requests,
    esInstances,
    setSkillsGate(gate) { skillsGate = gate; },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, n = 120) {
  for (let i = 0; i < n; i++) {
    await sleep(20);
    try { if (fn()) return true; } catch { /* retry */ }
  }
  return false;
}

(async () => {
  try {
    // ── 静态资源与样式检查 ───────────────────────────────
    const themeScriptPos = indexHtml.indexOf('src="theme.js"');
    const styleLinkPos = indexHtml.indexOf('rel="stylesheet"');
    const styleCssPos = indexHtml.indexOf('href="style.css"');
    assert(themeScriptPos > 0 && styleLinkPos > 0 && themeScriptPos < styleLinkPos && themeScriptPos < styleCssPos,
      "theme.js 在首个样式表之前同步加载");
    assert(/data-settings-tab="appearance"/.test(indexHtml) && /id="theme-select"/.test(indexHtml)
      && /<option value="light">浅色<\/option>/.test(indexHtml) && /<option value="dark">深色<\/option>/.test(indexHtml),
      "设置内包含外观页签与浅色/深色原生下拉框");
    assert(/aiChatArenaTheme/.test(themeJs) && /"light"/.test(themeJs) && /"dark"/.test(themeJs),
      "theme.js 统一管理存储键与主题值");
    assert(/:root\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark;/.test(styleCss), "深色根变量包含 color-scheme: dark");
    const darkBlock = styleCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] || "";
    for (const [name, value] of [
      ["聊天主背景", "#282c34"], ["侧栏/输入区", "#21252b"], ["悬停", "#2c313a"], ["选中", "#3a4352"],
      ["边界", "#3e4451"], ["正文", "#abb2bf"], ["次要文字", "#969eae"], ["链接/焦点", "#61afef"],
      ["成功/新增", "#98c379"], ["错误/删除", "#e06c75"], ["警告/待审批", "#e5c07b"],
      ["角色紫", "#c678dd"], ["角色橙", "#d19a66"], ["角色青", "#56b6c2"],
    ]) {
      assert(darkBlock.includes(value), `深色配色包含${name} ${value}`);
    }
    assert(/--mermaid-canvas:\s*#ffffff/.test(darkBlock) && /--mermaid-lightbox-body:\s*#ffffff/.test(darkBlock),
      "深色下 Mermaid 画布仍保留浅色底");
    const lightBlock = styleCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] || "";
    const lightTextLight = lightBlock.match(/--text-light:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    const lightModalBg = lightBlock.match(/--modal-bg:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    assert(lightTextLight && lightModalBg && contrastRatio(lightTextLight, lightModalBg) >= 4.5,
      `浅色设置说明文字在弹窗底色上对比度 >= 4.5（实际 ${contrastRatio(lightTextLight, lightModalBg).toFixed(2)}:1）`);
    const darkSelectedText = darkBlock.match(/--text-light-on-selected:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    const darkSelectedBg = darkBlock.match(/--session-active-bg:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    assert(darkSelectedText && darkSelectedBg && contrastRatio(darkSelectedText, darkSelectedBg) >= 4.5,
      `深色会话选中项辅助文字对比度 >= 4.5（实际 ${contrastRatio(darkSelectedText, darkSelectedBg).toFixed(2)}:1）`);
    assert(/\.session-item\.active \.session-meta \{ color: var\(--text-light-on-selected\); \}/.test(styleCss),
      "选中会话辅助文字使用选中态专用文字变量");
    const lightLinkColor = lightBlock.match(/--link-color:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    const lightYyfBg = lightBlock.match(/--yyf-bg:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    assert(lightLinkColor && lightYyfBg && contrastRatio(lightLinkColor, lightYyfBg) >= 4.5,
      `浅色 YYF 气泡 Markdown 链接对比度 >= 4.5（实际 ${contrastRatio(lightLinkColor, lightYyfBg).toFixed(2)}:1）`);
    assert(/\.markdown-body a \{\s*color: var\(--link-color\);/.test(styleCss)
      && /--link-color:\s*#61afef;/.test(darkBlock),
      "Markdown 链接使用主题链接变量，深色沿用 #61afef");
    const darkTextColor = darkBlock.match(/--text:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    const darkSecondaryHover = darkBlock.match(/--btn-secondary-hover-bg:\s*(#[0-9a-fA-F]{3,8});/)?.[1] || "";
    assert(darkTextColor && darkSecondaryHover && contrastRatio(darkTextColor, darkSecondaryHover) >= 4.5,
      `深色关闭按钮悬停态对比度 >= 4.5（实际 ${contrastRatio(darkTextColor, darkSecondaryHover).toFixed(2)}:1）`);
    const settingsBtnRule = (styleCss.match(/#settings-btn\s*\{[^}]*\}/g) || [])
      .find((rule) => /position:\s*relative/.test(rule)) || "";
    assert(settingsBtnRule && /z-index:\s*50/.test(settingsBtnRule),
      "设置按钮层级高于回复与文件修改面板");
    assert(/@media \(max-width: 1100px\)[\s\S]*?body\.side-panel-open #settings-btn[\s\S]*?margin-right:\s*48px;/.test(styleCss),
      "窄屏面板展开时设置按钮左移避让关闭按钮");
    assert(/function syncSidePanelOpenState\(\)[\s\S]*?side-panel-open/.test(appJs),
      "面板开合同步 side-panel-open 状态类");
    assert(/\.markdown-body pre \{[^}]*background:\s*var\(--code-bg\)/.test(styleCss)
      && /\.diff-code \{[^}]*background:\s*var\(--diff-code-bg\)/.test(styleCss),
      "代码块与 Diff 底色使用主题变量");
    assert(/\.diff-rail-tick\.add \{ background: #2ea043; \}/.test(styleCss)
      && /\.diff-line\.diff-current \{ box-shadow: inset 3px 0 0 #4a6cf7; \}/.test(styleCss),
      "Diff 增删刻度与当前修改定位保留既有样式");

    // ── 主题脚本启动：预置深色即时生效 ──────────────────
    {
      const ctx = createDom({ storedTheme: "dark", evalTheme: false });
      ctx.window.eval(themeJs);
      const { document } = ctx;
      assert(document.documentElement.dataset.theme === "dark", "预置深色偏好在启动时立即写入根节点属性");
      assert(document.querySelector("#theme-select").value === "dark", "启动后主题下拉框同步为深色");
      ctx.dom.window.close();
    }

    // ── 主题脚本启动：非法值回退浅色 ────────────────────
    {
      const ctx = createDom({ storedTheme: "neon" });
      assert(ctx.document.documentElement.dataset.theme === "light", "非法偏好值回退浅色");
      assert(ctx.document.querySelector("#theme-select").value === "light", "非法偏好值时下拉框同步浅色");
      ctx.window.close();
    }

    // ── 主题脚本启动：读取异常回退浅色，写入异常仍可页面内切换 ──
    {
      const ctx = createDom({
        evalTheme: false,
        setupWindow(window) {
          window.Storage.prototype.getItem = () => { throw new Error("storage read denied"); };
        },
      });
      let threw = false;
      try { ctx.window.eval(themeJs); } catch { threw = true; }
      assert(!threw && ctx.document.documentElement.dataset.theme === "light",
        "localStorage 读取异常时安全回退浅色");
      ctx.window.Storage.prototype.setItem = () => { throw new Error("storage write denied"); };
      const select = ctx.document.querySelector("#theme-select");
      select.value = "dark";
      select.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
      assert(ctx.document.documentElement.dataset.theme === "dark" && select.value === "dark",
        "localStorage 写入异常时页面内仍立即切换深色");
      select.value = "light";
      select.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
      assert(ctx.document.documentElement.dataset.theme === "light", "写入异常时仍可切回浅色");
      ctx.dom.window.close();
    }

    // ── 主流程：默认浅色 + 设置页签 + 双向切换 + 回归 ───
    {
      const ctx = createDom();
      const { document, window } = ctx;
      assert(document.documentElement.dataset.theme === "light", "首次访问默认浅色");
      assert(document.querySelector("#theme-select").value === "light", "首次访问主题下拉框为浅色");

      window.eval(appJs);
      const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      const $ = (sel) => document.querySelector(sel);
      // 模拟回复面板与文件修改面板已打开
      $("#thread-panel").classList.add("open", "visible");
      $("#diff-panel").classList.add("open", "visible");
      await waitFor(() => {
        click($("#settings-btn"));
        return !$("#settings-modal").classList.contains("hidden");
      });
      assert(!$("#settings-modal").classList.contains("hidden"), "设置弹窗可打开");
      assert($("#thread-panel").classList.contains("visible") && $("#diff-panel").classList.contains("visible"),
        "打开设置时保留已展开的回复与文件修改面板");

      // 记录初始会话、草稿与滚动位置
      const initialSessionId = window.sessionStorage.getItem("sessionId");
      $("#message-input").value = "尚未发送的草稿";
      $("#chat-container").scrollTop = 37;

      // 外观页签
      click($('[data-settings-tab="appearance"]'));
      assert($("#settings-title").textContent === "外观", "外观页签标题同步");
      assert(($("#settings-subtitle").textContent || "").includes("主题"), "外观页签说明同步");
      assert($("#settings-appearance-panel").style.display === "grid"
        && !$("#settings-appearance-panel").classList.contains("hidden"), "外观面板显示");
      assert($("#settings-form").style.display === "none", "外观页隐藏角色表单");
      assert($("#settings-skills-panel").style.display === "none", "外观页隐藏 Skill 面板");
      assert($("#settings-save-btn").style.display === "none", "外观页隐藏保存角色按钮");
      assert($("#settings-cancel-btn").style.display !== "none", "外观页保留关闭按钮");
      assert($("#thread-panel").classList.contains("open") && $("#diff-panel").classList.contains("open"),
        "进入外观页后回复与文件修改面板仍保持打开");

      const select = $("#theme-select");
      select.value = "dark";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      assert(document.documentElement.dataset.theme === "dark", "选择深色后根节点立即切换");
      assert(window.localStorage.getItem("aiChatArenaTheme") === "dark", "深色偏好写入 localStorage");
      assert(select.value === "dark", "切换后下拉框保持深色");
      assert(window.sessionStorage.getItem("sessionId") === initialSessionId, "切换主题不改变当前会话");
      assert($("#message-input").value === "尚未发送的草稿", "切换主题保留输入草稿");
      assert($("#chat-container").scrollTop === 37, "切换主题保留滚动位置");
      assert(!$("#settings-modal").classList.contains("hidden"), "切换主题保留已打开的设置框");
      assert($("#thread-panel").classList.contains("visible") && $("#diff-panel").classList.contains("visible"),
        "切换主题保留回复与文件修改面板展开状态");

      select.value = "light";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      assert(document.documentElement.dataset.theme === "light", "选择浅色后根节点立即切回");
      assert(window.localStorage.getItem("aiChatArenaTheme") === "light", "浅色偏好写入 localStorage");

      select.value = "dark";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));

      // 返回角色页签
      click($('[data-settings-tab="roles"]'));
      assert($("#settings-title").textContent === "角色管理", "返回角色页签标题恢复");
      assert($("#settings-form").style.display === "grid", "返回角色页签显示角色表单");
      assert($("#settings-skills-panel").style.display === "none", "返回角色页签隐藏 Skill 面板");
      assert($("#settings-appearance-panel").style.display === "none", "返回角色页签隐藏外观面板");
      assert($("#settings-save-btn").style.display === "inline-flex", "返回角色页签显示保存角色按钮");
      assert($("#settings-form").querySelectorAll('.setting-row[data-role-id]').length === 2,
        "角色表单行仍可用");

      // 保存角色回归
      const roleRow = $("#settings-form").querySelector('.setting-row[data-role-id="r1"]');
      roleRow.querySelector(".name-input").value = "新名字";
      click($("#settings-save-btn"));
      await waitFor(() => ctx.requests.some((r) => r.method === "PATCH" && r.url === "/api/roles/r1"));
      const saveReq = ctx.requests.find((r) => r.method === "PATCH" && r.url === "/api/roles/r1");
      assert(saveReq && saveReq.body.name === "新名字", "保存角色仍会提交角色更新");
      await waitFor(() => $("#settings-modal").classList.contains("hidden"));
      assert($("#settings-modal").classList.contains("hidden"), "保存角色成功后关闭设置框");

      // Skill 页签回归 + 异步刷新不抢回页签
      click($("#settings-btn"));
      assert(!$("#settings-modal").classList.contains("hidden"), "可再次打开设置");
      let resolveSkills;
      ctx.setSkillsGate({ promise: new Promise((resolve) => { resolveSkills = resolve; }) });
      click($('[data-settings-tab="skills"]'));
      assert($("#settings-title").textContent === "SKILL 面板", "Skill 页签标题同步");
      assert($("#settings-skills-panel").style.display === "grid", "Skill 页签显示 Skill 面板");
      assert($("#settings-form").style.display === "none", "Skill 页签隐藏角色表单");
      assert($("#settings-save-btn").style.display === "none", "Skill 页签隐藏保存角色按钮");
      click($('[data-settings-tab="appearance"]'));
      assert($("#settings-title").textContent === "外观", "快速切到外观页立即生效");
      resolveSkills();
      await sleep(80);
      assert($("#settings-title").textContent === "外观"
        && $("#settings-appearance-panel").style.display === "grid"
        && $("#settings-skills-panel").style.display === "none",
        "旧 Skill 刷新完成后仍停留在外观页");
      ctx.setSkillsGate(null);

      // 关闭设置后切换会话，主题与草稿保持
      click($("#settings-cancel-btn"));
      assert($("#settings-modal").classList.contains("hidden"), "关闭按钮关闭设置框");
      assert($("#thread-panel").classList.contains("visible") && $("#diff-panel").classList.contains("visible"),
        "关闭设置框后已展开面板仍在");
      click($("#chat-container"));
      assert(!$("#thread-panel").classList.contains("visible") && !$("#diff-panel").classList.contains("visible"),
        "关闭设置后点击面板外区域仍可收起回复与文件修改面板");
      click($('[data-session-id="sess-2"]'));
      await waitFor(() => window.sessionStorage.getItem("sessionId") === "sess-2");
      assert(window.sessionStorage.getItem("sessionId") === "sess-2", "可切换会话");
      assert(document.documentElement.dataset.theme === "dark", "切换会话后仍沿用深色主题");
      assert($("#message-input").value === "尚未发送的草稿", "切换会话后输入草稿仍保留");
      ctx.dom.window.close();
    }

    // ── 刷新后沿用偏好（同站点重新加载） ────────────────
    {
      const ctx = createDom({ storedTheme: "dark" });
      const { document, window } = ctx;
      assert(document.documentElement.dataset.theme === "dark", "刷新重新加载后首屏直接使用深色");
      assert(document.querySelector("#theme-select").value === "dark", "刷新后下拉框回显深色");
      window.localStorage.setItem("aiChatArenaTheme", "light");
      const ctx2 = createDom({ storedTheme: "light" });
      assert(ctx2.document.documentElement.dataset.theme === "light", "切回浅色后刷新仍为浅色");
      ctx.dom.window.close();
      ctx2.dom.window.close();
    }
  } catch (err) {
    console.error("测试异常:", err);
    failed += 1;
  }

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})();
