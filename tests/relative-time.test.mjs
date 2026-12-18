// relative-time.js 单测：首页角色卡「最近对话」的相对时间文案
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRelativeTime } from '../src/utils/relative-time.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

test('formatRelativeTime: 一分钟内显示刚刚', () => {
  assert.equal(formatRelativeTime(NOW, NOW), '刚刚');
  assert.equal(formatRelativeTime(NOW - 30 * 1000, NOW), '刚刚');
});

test('formatRelativeTime: 分钟 / 小时 / 天分级', () => {
  assert.equal(formatRelativeTime(NOW - MINUTE, NOW), '1 分钟前');
  assert.equal(formatRelativeTime(NOW - 59 * MINUTE, NOW), '59 分钟前');
  assert.equal(formatRelativeTime(NOW - HOUR, NOW), '1 小时前');
  assert.equal(formatRelativeTime(NOW - 23 * HOUR, NOW), '23 小时前');
  assert.equal(formatRelativeTime(NOW - DAY, NOW), '1 天前');
  assert.equal(formatRelativeTime(NOW - 29 * DAY, NOW), '29 天前');
});

test('formatRelativeTime: 满 30 天退回具体日期', () => {
  assert.match(formatRelativeTime(NOW - 30 * DAY, NOW), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(formatRelativeTime(NOW - 200 * DAY, NOW), /^\d{4}-\d{2}-\d{2}$/);
});

test('formatRelativeTime: 数字时间戳与 ISO 字符串结果一致', () => {
  assert.equal(formatRelativeTime(NOW - 5 * MINUTE, NOW), '5 分钟前');
  assert.equal(formatRelativeTime(new Date(NOW - 5 * MINUTE).toISOString(), NOW), '5 分钟前');
  assert.equal(formatRelativeTime(new Date(NOW - 5 * MINUTE), NOW), '5 分钟前');
});

test('formatRelativeTime: 非法输入返回空串，未来时间按刚刚处理', () => {
  assert.equal(formatRelativeTime(null, NOW), '');
  assert.equal(formatRelativeTime(undefined, NOW), '');
  assert.equal(formatRelativeTime('', NOW), '');
  assert.equal(formatRelativeTime('not-a-date', NOW), '');
  assert.equal(formatRelativeTime(NOW + MINUTE, NOW), '刚刚');
});
