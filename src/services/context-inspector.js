// 上下文构成透视：按缓存区拆分每轮 Token 分布，仅内存保存最近实发快照（绝不写入 chat.json 或 localStorage）。

import { countTokens } from '../utils/tokenizer.js';

const MAX_SNAPSHOT_CHATS = 20;
const lastSnapshots = new Map();

export function saveLastContextSnapshot(chatId, snapshot) {
  if (!chatId || !snapshot || typeof snapshot !== 'object') return;
  if (lastSnapshots.has(chatId)) {
    lastSnapshots.delete(chatId);
  }
  lastSnapshots.set(chatId, snapshot);
  while (lastSnapshots.size > MAX_SNAPSHOT_CHATS) {
    const oldestKey = lastSnapshots.keys().next().value;
    lastSnapshots.delete(oldestKey);
  }
}

export function getLastContextSnapshot(chatId) {
  if (!chatId) return null;
  return lastSnapshots.get(chatId) || null;
}

export function updateLastContextSnapshotUsage(chatId, info = {}) {
  const snap = getLastContextSnapshot(chatId);
  if (!snap) return null;
  const format = info.format || snap.meta?.format || 'openai';
  if (info.usage) {
    snap.serverUsage = normalizeServerUsage(info.usage, format);
  }
  if (Number.isFinite(info.durationMs)) {
    snap.durationMs = Math.max(0, Math.round(info.durationMs));
  }
  if (Number.isFinite(info.outputChars)) {
    snap.outputChars = Math.max(0, Math.round(info.outputChars));
  }
  if (info.failed) {
    snap.status = 'failed';
  } else if (info.aborted) {
    snap.status = 'aborted';
  } else {
    snap.status = 'done';
  }
  return snap;
}

export function clearContextSnapshots() {
  lastSnapshots.clear();
}

/** 归一化各协议的服务端真实 usage 字段，计算缓存命中率（0–100 整数或 null）。 */
export function normalizeServerUsage(usage, format = 'openai') {
  if (!usage || typeof usage !== 'object') return null;

  if (format === 'anthropic') {
    const uncachedInput = Math.max(0, Number(usage.input_tokens) || 0);
    const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0);
    const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens) || 0);
    const output = Math.max(0, Number(usage.output_tokens) || 0);
    const totalInput = uncachedInput + cacheRead + cacheWrite;
    const cacheHitRate = totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : null;
    return { totalInput, uncachedInput, cacheRead, cacheWrite, output, reasoning: 0, cacheHitRate };
  }

  const promptTokens = Math.max(0, Number(usage.prompt_tokens) || 0);
  const cacheRead = Math.max(
    0,
    Number(usage.prompt_cache_hit_tokens)
      || Number(usage.prompt_tokens_details?.cached_tokens)
      || 0
  );
  const cacheMiss = Number(usage.prompt_cache_miss_tokens);
  const uncachedInput = Number.isFinite(cacheMiss) && cacheMiss > 0
    ? cacheMiss
    : Math.max(0, promptTokens - cacheRead);
  const totalInput = promptTokens > 0 ? promptTokens : (uncachedInput + cacheRead);
  const output = Math.max(0, Number(usage.completion_tokens) || 0);
  const reasoning = Math.max(0, Number(usage.completion_tokens_details?.reasoning_tokens) || 0);
  const cacheHitRate = totalInput > 0 && cacheRead > 0
    ? Math.round((cacheRead / totalInput) * 100)
    : (totalInput > 0 && usage.prompt_cache_hit_tokens !== undefined ? 0 : null);

  return { totalInput, uncachedInput, cacheRead, cacheWrite: 0, output, reasoning, cacheHitRate };
}

function roundPct(part, total) {
  if (!total || total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

/** 组装单轮上下文分块快照、三区汇总与本地异常提醒。 */
export function buildContextSnapshot(rawSections, meta = {}) {
  const list = Array.isArray(rawSections) ? rawSections : [];
  const validZones = new Set(['static', 'longTerm', 'dynamic']);

  const sections = [];
  let totalTokens = 0;
  let totalChars = 0;
  const zoneTokens = { static: 0, longTerm: 0, dynamic: 0 };

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content ?? '');
    if (!content) continue;
    const zone = validZones.has(item.zone) ? item.zone : 'dynamic';
    const tokens = countTokens(content);
    const chars = content.length;
    totalTokens += tokens;
    totalChars += chars;
    zoneTokens[zone] += tokens;
    sections.push({
      id: String(item.id || ''),
      label: String(item.label || item.id || '未命名分块'),
      zone,
      content,
      detailLabel: item.detailLabel ? String(item.detailLabel) : '',
      tokens,
      chars,
      pct: 0
    });
  }

  for (const sec of sections) {
    sec.pct = roundPct(sec.tokens, totalTokens);
  }

  const zones = {
    static: { tokens: zoneTokens.static, pct: roundPct(zoneTokens.static, totalTokens) },
    longTerm: { tokens: zoneTokens.longTerm, pct: roundPct(zoneTokens.longTerm, totalTokens) },
    dynamic: { tokens: zoneTokens.dynamic, pct: roundPct(zoneTokens.dynamic, totalTokens) }
  };

  const warnings = [];
  if (meta.memoryEnabled && Number(meta.rawWindowTurns) > 3) {
    warnings.push(`后台记忆总结有积压：本轮原文窗口携带了 ${meta.rawWindowTurns} 轮对话，拉高了动态区开销。`);
  }
  if (meta.format === 'anthropic' && Number(meta.keywordWorldBookCount) > 0) {
    warnings.push(`本轮触发了 ${meta.keywordWorldBookCount} 条关键词世界书（位于静态前缀内），可能触发本轮缓存重建。`);
  }
  if (totalTokens >= 2000 && sections.length > 0) {
    const top = sections.reduce((best, cur) => (cur.tokens > best.tokens ? cur : best), sections[0]);
    if (top.pct >= 45) {
      warnings.push(`「${top.label}」占总输入 ${top.pct}%（${top.tokens.toLocaleString()} tokens），为当前主要消耗项。`);
    }
  }

  return {
    sections,
    totalTokens,
    totalChars,
    zones,
    warnings,
    meta: { ...meta },
    serverUsage: null,
    durationMs: null,
    outputChars: 0,
    recall: null,
    status: 'preview'
  };
}

export function formatDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const mins = Math.floor(n / 60000);
  const secs = Math.round((n % 60000) / 1000);
  return `${mins}m ${secs}s`;
}
