import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeServerUsage,
  buildContextSnapshot,
  saveLastContextSnapshot,
  getLastContextSnapshot,
  updateLastContextSnapshotUsage,
  clearContextSnapshots,
  beginLastTurnSubApiStats,
  recordLastTurnSubApiCall,
  getLastTurnSubApiSummary,
  formatDurationMs
} from '../src/services/context-inspector.js';

test('normalizeServerUsage: 支持 Anthropic / DeepSeek / OpenAI 缓存命中率与思考 token', () => {
  const anth = normalizeServerUsage({
    input_tokens: 1000,
    cache_read_input_tokens: 3000,
    cache_creation_input_tokens: 1000,
    output_tokens: 500
  }, 'anthropic');
  assert.deepEqual(anth, {
    totalInput: 5000,
    uncachedInput: 1000,
    cacheRead: 3000,
    cacheWrite: 1000,
    output: 500,
    reasoning: 0,
    cacheHitRate: 60
  });

  const ds = normalizeServerUsage({
    prompt_tokens: 10000,
    prompt_cache_hit_tokens: 7500,
    prompt_cache_miss_tokens: 2500,
    completion_tokens: 800
  }, 'openai');
  assert.deepEqual(ds, {
    totalInput: 10000,
    uncachedInput: 2500,
    cacheRead: 7500,
    cacheWrite: 0,
    output: 800,
    reasoning: 0,
    cacheHitRate: 75
  });

  const oai = normalizeServerUsage({
    prompt_tokens: 4000,
    completion_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 1000 },
    completion_tokens_details: { reasoning_tokens: 900 }
  }, 'openai');
  assert.deepEqual(oai, {
    totalInput: 4000,
    uncachedInput: 3000,
    cacheRead: 1000,
    cacheWrite: 0,
    output: 1200,
    reasoning: 900,
    cacheHitRate: 25
  });
});

test('buildContextSnapshot: 过滤空块、三区汇总、占比准确并触发 3 类异常警告', () => {
  const bigCard = '这是一个很长的角色设定内容。'.repeat(260);
  const snap = buildContextSnapshot([
    { id: 'card', label: '角色卡', zone: 'static', content: bigCard },
    { id: 'empty', label: '空块', zone: 'dynamic', content: '' },
    { id: 'longTermMemory', label: '长期记忆', zone: 'longTerm', content: '十轮压缩摘要内容。'.repeat(10) },
    { id: 'recentHistory', label: '近期原文', zone: 'dynamic', content: '用户与角色的近期对话。'.repeat(15), detailLabel: '携带 5 轮' }
  ], {
    format: 'anthropic',
    memoryEnabled: true,
    rawWindowTurns: 5,
    keywordWorldBookCount: 2
  });

  assert.equal(snap.sections.length, 3);
  assert.equal(snap.totalTokens, snap.zones.static.tokens + snap.zones.longTerm.tokens + snap.zones.dynamic.tokens);
  assert.ok(snap.zones.static.tokens > snap.zones.longTerm.tokens);
  assert.ok(snap.warnings.some((w) => w.includes('积压') && w.includes('5 轮')));
  assert.ok(snap.warnings.some((w) => w.includes('关键词世界书') && w.includes('2 条')));
  assert.ok(snap.warnings.some((w) => w.includes('角色卡') && w.includes('主要消耗项')));
});

test('内存快照存取与 usage 回填：仅存内存且保留最近 20 个会话', () => {
  clearContextSnapshots();
  const snap = buildContextSnapshot([
    { id: 'userInput', label: '本轮输入', zone: 'dynamic', content: '你好' }
  ], { format: 'anthropic' });

  saveLastContextSnapshot('chat-1', snap);
  assert.equal(getLastContextSnapshot('chat-1'), snap);

  updateLastContextSnapshotUsage('chat-1', {
    usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 150 },
    format: 'anthropic',
    durationMs: 3250,
    outputChars: 420
  });
  const updated = getLastContextSnapshot('chat-1');
  assert.equal(updated.status, 'done');
  assert.equal(updated.durationMs, 3250);
  assert.equal(updated.serverUsage.cacheHitRate, 80);

  for (let i = 2; i <= 21; i++) {
    saveLastContextSnapshot(`chat-${i}`, buildContextSnapshot([{ id: 'u', label: 'u', zone: 'dynamic', content: 'x' }]));
  }
  assert.equal(getLastContextSnapshot('chat-1'), null);
  assert.ok(getLastContextSnapshot('chat-21'));
  clearContextSnapshots();
});

test('formatDurationMs: 覆盖毫秒/秒/分钟格式', () => {
  assert.equal(formatDurationMs(420), '420ms');
  assert.equal(formatDurationMs(3250), '3.3s');
  assert.equal(formatDurationMs(125000), '2m 5s');
});

test('上一轮副 API 实耗统计: 汇总、缓存命中、思考 token、跨轮隔离与新轮重置', () => {
  clearContextSnapshots();
  beginLastTurnSubApiStats('chat-sub', 10);

  recordLastTurnSubApiCall('chat-sub', {
    subTask: 'directorBrief',
    model: 'deepseek-v4.1-flash',
    format: 'openai',
    usage: { prompt_tokens: 2000, prompt_cache_hit_tokens: 1000, completion_tokens: 120 },
    durationMs: 2500,
    turnRound: 10
  });
  recordLastTurnSubApiCall('chat-sub', {
    subTask: 'replyQa',
    model: 'deepseek-v4.1-flash',
    format: 'openai',
    usage: { prompt_tokens: 3000, prompt_cache_hit_tokens: 1500, completion_tokens: 280, completion_tokens_details: { reasoning_tokens: 80 } },
    durationMs: 4100,
    turnRound: 10
  });
  recordLastTurnSubApiCall('chat-sub', {
    subTask: 'sideStory',
    model: 'deepseek-v4.1-flash',
    format: 'openai',
    usage: null,
    durationMs: 800,
    failed: true,
    turnRound: 10
  });
  // 旧轮慢任务不应串入第 10 轮
  recordLastTurnSubApiCall('chat-sub', {
    subTask: 'memoryArchive',
    model: 'deepseek-v4.1-flash',
    format: 'openai',
    usage: { prompt_tokens: 9999, completion_tokens: 999 },
    durationMs: 1000,
    turnRound: 9
  });

  const sum = getLastTurnSubApiSummary('chat-sub', 10);
  assert.equal(sum.count, 3);
  assert.equal(sum.failedCount, 1);
  assert.equal(sum.hasUsage, true);
  assert.equal(sum.totalInput, 5000);
  assert.equal(sum.cacheRead, 2500);
  assert.equal(sum.cacheHitRate, 50);
  assert.equal(sum.output, 400);
  assert.equal(sum.reasoning, 80);
  assert.equal(sum.totalDurationMs, 7400);

  // 查询不匹配的轮次返回空汇总
  assert.equal(getLastTurnSubApiSummary('chat-sub', 11).count, 0);

  // 新一轮清空上一轮统计
  beginLastTurnSubApiStats('chat-sub', 11);
  assert.equal(getLastTurnSubApiSummary('chat-sub', 11).count, 0);
  clearContextSnapshots();
});
