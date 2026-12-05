// ui-prefs.js 单测：外观偏好归一化、栏宽/行距解析、回车行为判定
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCENT_OPTIONS,
  BUBBLE_OPTIONS,
  CHAT_FONT_OPTIONS,
  CHAT_WIDTH_OPTIONS,
  DEFAULT_UI_PREFS,
  ENTER_OPTIONS,
  LINE_HEIGHT_OPTIONS,
  applyUiPrefs,
  normalizeUiPrefs,
  resolveChatMaxWidth,
  resolveEnterSends,
  resolveLineHeight
} from '../src/utils/ui-prefs.js';

test('normalizeUiPrefs: 空输入与非法值回退默认', () => {
  assert.deepEqual(normalizeUiPrefs(undefined), DEFAULT_UI_PREFS);
  assert.deepEqual(normalizeUiPrefs(null), DEFAULT_UI_PREFS);
  assert.deepEqual(normalizeUiPrefs({}), DEFAULT_UI_PREFS);
  assert.deepEqual(
    normalizeUiPrefs({
      chatWidth: 'huge',
      lineHeight: 2,
      chatFont: 'comic',
      bubble: 'none',
      accent: 'neon',
      enterBehavior: 'maybe'
    }),
    DEFAULT_UI_PREFS
  );
});

test('normalizeUiPrefs: 合法值原样保留，且不吞掉其它字段', () => {
  const prefs = normalizeUiPrefs({
    chatWidth: 'narrow',
    lineHeight: 'loose',
    chatFont: 'serif',
    bubble: 'plain',
    accent: 'teal',
    enterBehavior: 'newline'
  });
  assert.deepEqual(prefs, {
    chatWidth: 'narrow',
    lineHeight: 'loose',
    chatFont: 'serif',
    bubble: 'plain',
    accent: 'teal',
    enterBehavior: 'newline'
  });
});

test('默认值与各选项表一致（改选项表漏改默认值会在此报错）', () => {
  const tables = {
    chatWidth: CHAT_WIDTH_OPTIONS,
    lineHeight: LINE_HEIGHT_OPTIONS,
    chatFont: CHAT_FONT_OPTIONS,
    bubble: BUBBLE_OPTIONS,
    accent: ACCENT_OPTIONS,
    enterBehavior: ENTER_OPTIONS
  };
  for (const [key, options] of Object.entries(tables)) {
    assert.ok(
      options.some((o) => o.id === DEFAULT_UI_PREFS[key]),
      `DEFAULT_UI_PREFS.${key} 不在选项表里`
    );
  }
});

test('resolveChatMaxWidth / resolveLineHeight: 映射到 CSS 值，非法 id 回退默认', () => {
  assert.equal(resolveChatMaxWidth('narrow'), '720px');
  assert.equal(resolveChatMaxWidth('normal'), '880px');
  assert.equal(resolveChatMaxWidth('wide'), '1080px');
  assert.equal(resolveChatMaxWidth('full'), '100%');
  assert.equal(resolveChatMaxWidth('bogus'), '880px');

  assert.equal(resolveLineHeight('compact'), '1.5');
  assert.equal(resolveLineHeight('normal'), '1.65');
  assert.equal(resolveLineHeight('loose'), '1.9');
  assert.equal(resolveLineHeight('bogus'), '1.65');
});

test('resolveEnterSends: 自动模式区分触屏，显式设置覆盖设备', () => {
  // 自动：实体键盘发送，触屏换行
  assert.equal(resolveEnterSends('auto', false), true);
  assert.equal(resolveEnterSends('auto', true), false);
  // 显式设置不看设备
  assert.equal(resolveEnterSends('send', false), true);
  assert.equal(resolveEnterSends('send', true), true);
  assert.equal(resolveEnterSends('newline', false), false);
  assert.equal(resolveEnterSends('newline', true), false);
  // 非法值按自动处理
  assert.equal(resolveEnterSends('whatever', false), true);
  assert.equal(resolveEnterSends('whatever', true), false);
  assert.equal(resolveEnterSends(undefined, true), false);
});

test('applyUiPrefs: 无 DOM / 无 localStorage 环境不抛错，并返回归一化结果', () => {
  const prefs = applyUiPrefs({ accent: 'blue', chatWidth: 'wide', lineHeight: 'compact' });
  assert.equal(prefs.accent, 'blue');
  assert.equal(prefs.chatWidth, 'wide');
  assert.equal(prefs.lineHeight, 'compact');
  assert.equal(prefs.bubble, DEFAULT_UI_PREFS.bubble);
});
