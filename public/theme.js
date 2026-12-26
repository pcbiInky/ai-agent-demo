// 深色主题：在首个样式表之前同步加载，读取偏好并立即写入根节点，避免首帧闪烁。
(function () {
  "use strict";

  const STORAGE_KEY = "aiChatArenaTheme";
  const DEFAULT_THEME = "light";
  const LIGHT = "light";
  const DARK = "dark";

  function normalizeTheme(value) {
    return value === DARK ? DARK : LIGHT;
  }

  function readStoredTheme() {
    try {
      return normalizeTheme(window.localStorage.getItem(STORAGE_KEY));
    } catch {
      return DEFAULT_THEME;
    }
  }

  function applyTheme(theme) {
    const normalized = normalizeTheme(theme);
    document.documentElement.dataset.theme = normalized;
    return normalized;
  }

  function persistTheme(theme) {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // 存储写入失败时仍保留当前页面内的主题切换
    }
  }

  function syncThemeControl(theme) {
    const select = document.getElementById("theme-select");
    if (select && select.value !== theme) {
      select.value = theme;
    }
  }

  function setTheme(theme) {
    // 先更新根节点，再尽力写入存储，保证存储异常时页面仍切换
    const normalized = applyTheme(theme);
    syncThemeControl(normalized);
    persistTheme(normalized);
    return normalized;
  }

  function bindThemeControl() {
    const select = document.getElementById("theme-select");
    if (!select || select.dataset.themeBound === "1") return;
    select.dataset.themeBound = "1";
    syncThemeControl(document.documentElement.dataset.theme === DARK ? DARK : LIGHT);
    select.addEventListener("change", () => {
      const nextTheme = setTheme(select.value);
      syncThemeControl(nextTheme);
    });
  }

  applyTheme(readStoredTheme());

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindThemeControl, { once: true });
  }
  // 测试或脚本晚于 DOM 加载时也能绑定；dataset 标记保证只绑定一次
  if (document.getElementById("theme-select")) {
    bindThemeControl();
  }

  // 供页面其他脚本或测试读取/应用主题，不改变控件绑定职责
  window.AiChatArenaTheme = {
    STORAGE_KEY,
    DEFAULT_THEME,
    LIGHT,
    DARK,
    getTheme() {
      return document.documentElement.dataset.theme === DARK ? DARK : LIGHT;
    },
    readStoredTheme,
    applyTheme,
    setTheme,
    syncThemeControl,
  };
})();
