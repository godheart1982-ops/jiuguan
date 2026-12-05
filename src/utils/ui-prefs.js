// 界面外观与输入偏好：纯函数 + 应用到根节点。
// 选项表与默认值同时被「界面设置」页、migrations.js 的 config 步骤与启动引导脚本引用，
// 改选项时三处要一起看（引导脚本在 index.html 里，无法 import）。

export const CHAT_WIDTH_OPTIONS = [
  { id: 'narrow', name: '紧凑', desc: '720px，适合长文沉浸', value: '720px' },
  { id: 'normal', name: '标准', desc: '880px，兼顾阅读与信息量', value: '880px' },
  { id: 'wide', name: '宽', desc: '1080px', value: '1080px' },
  { id: 'full', name: '全宽', desc: '铺满窗口', value: '100%' }
];

export const LINE_HEIGHT_OPTIONS = [
  { id: 'compact', name: '紧凑', desc: '1.5', value: '1.5' },
  { id: 'normal', name: '标准', desc: '1.65', value: '1.65' },
  { id: 'loose', name: '宽松', desc: '1.9', value: '1.9' }
];

export const CHAT_FONT_OPTIONS = [
  { id: 'sans', name: '无衬线', desc: '系统默认，屏幕阅读利落' },
  { id: 'serif', name: '衬线', desc: '书卷感，长文更沉浸' }
];

export const BUBBLE_OPTIONS = [
  { id: 'bubble', name: '气泡', desc: 'AI 回复带底色气泡' },
  { id: 'plain', name: '通栏', desc: 'AI 回复无底色，整行铺开' }
];

export const ACCENT_OPTIONS = [
  { id: 'amber', name: '琥珀（主题默认）', swatch: '#d97706' },
  { id: 'blue', name: '雾蓝', swatch: '#5b8def' },
  { id: 'green', name: '松绿', swatch: '#2f9e6f' },
  { id: 'violet', name: '藤紫', swatch: '#8b6cf0' },
  { id: 'rose', name: '玫红', swatch: '#e0527a' },
  { id: 'teal', name: '青瓷', swatch: '#1fa3a3' }
];

export const ENTER_OPTIONS = [
  { id: 'auto', name: '自动', desc: '实体键盘回车发送，触屏回车换行' },
  { id: 'send', name: '回车发送', desc: '任何设备回车都发送' },
  { id: 'newline', name: '回车换行', desc: '任何设备回车都换行，只用按钮发送' }
];

export const DEFAULT_UI_PREFS = {
  chatWidth: 'normal',
  lineHeight: 'normal',
  chatFont: 'sans',
  bubble: 'bubble',
  accent: 'amber',
  enterBehavior: 'auto'
};

export const UI_PREFS_STORAGE_KEY = 'jiuguan_ui';

function pick(value, options, fallback) {
  return options.some((o) => o.id === value) ? value : fallback;
}

/** 把 config.ui 里的外观字段归一化成完整偏好（非法值回退默认）。 */
export function normalizeUiPrefs(ui) {
  const src = ui && typeof ui === 'object' ? ui : {};
  return {
    chatWidth: pick(src.chatWidth, CHAT_WIDTH_OPTIONS, DEFAULT_UI_PREFS.chatWidth),
    lineHeight: pick(src.lineHeight, LINE_HEIGHT_OPTIONS, DEFAULT_UI_PREFS.lineHeight),
    chatFont: pick(src.chatFont, CHAT_FONT_OPTIONS, DEFAULT_UI_PREFS.chatFont),
    bubble: pick(src.bubble, BUBBLE_OPTIONS, DEFAULT_UI_PREFS.bubble),
    accent: pick(src.accent, ACCENT_OPTIONS, DEFAULT_UI_PREFS.accent),
    enterBehavior: pick(src.enterBehavior, ENTER_OPTIONS, DEFAULT_UI_PREFS.enterBehavior)
  };
}

export function resolveChatMaxWidth(id) {
  const found = CHAT_WIDTH_OPTIONS.find((o) => o.id === id);
  return found ? found.value : CHAT_WIDTH_OPTIONS.find((o) => o.id === DEFAULT_UI_PREFS.chatWidth).value;
}

export function resolveLineHeight(id) {
  const found = LINE_HEIGHT_OPTIONS.find((o) => o.id === id);
  return found ? found.value : LINE_HEIGHT_OPTIONS.find((o) => o.id === DEFAULT_UI_PREFS.lineHeight).value;
}

/**
 * 回车是否发送。
 * @param {string} pref config.ui.enterBehavior
 * @param {boolean} isCoarsePointer 当前设备是否为触屏（无 hover、粗指针）
 */
export function resolveEnterSends(pref, isCoarsePointer) {
  const mode = pick(pref, ENTER_OPTIONS, DEFAULT_UI_PREFS.enterBehavior);
  if (mode === 'send') return true;
  if (mode === 'newline') return false;
  return !isCoarsePointer;
}

/** 触屏设备判定：桌面浏览器与带鼠标的平板都算非触屏。 */
export function isCoarsePointer() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/** 把偏好写到根节点（data-* + CSS 变量）并缓存到 localStorage，供启动引导脚本避免闪烁。 */
export function applyUiPrefs(ui) {
  const prefs = normalizeUiPrefs(ui);
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (root) {
    root.dataset.accent = prefs.accent;
    root.dataset.chatFont = prefs.chatFont;
    root.dataset.bubble = prefs.bubble;
    root.style.setProperty('--chat-max-width', resolveChatMaxWidth(prefs.chatWidth));
    root.style.setProperty('--chat-line-height', resolveLineHeight(prefs.lineHeight));
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // 隐私模式或无 localStorage 环境：忽略，仅本次会话生效
  }
  return prefs;
}

/** 读取启动缓存（仅用于首屏引导，真实配置仍以 config.json 为准）。 */
export function readStoredUiPrefs() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return null;
    return normalizeUiPrefs(JSON.parse(raw));
  } catch {
    return null;
  }
}
