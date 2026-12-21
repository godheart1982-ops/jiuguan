// 上下文构成透视弹窗：双视角（「最近一轮实发」+「当前将发预演」）、三色缓存占比条、
// 服务端真实 usage 与缓存命中率、副 API 召回/主 API 生成耗时、分块排序与展开原文。

import { buildMessages } from '../../services/api-messages.js';
import { getMemoryRawWindowSize, RECENT_RAW_TURNS, turnIdOf } from '../../services/memory-engine.js';
import { getLastContextSnapshot, formatDurationMs } from '../../services/context-inspector.js';
import { copyTextToClipboard } from '../settings/settings-shared.js';
import { icon } from '../../utils/icons.js';
import { escapeHtml } from './chat-utils.js';
import { getAllRounds } from './chat-memory-helpers.js';

const ZONE_META = {
  static: { label: '静态缓存', cls: 'static' },
  longTerm: { label: '长期缓存', cls: 'longterm' },
  dynamic: { label: '每轮动态', cls: 'dynamic' }
};

async function buildPreviewSnapshot(chat, character, draftText, webSearchRef) {
  const history = Array.isArray(chat?.messages) ? chat.messages : [];
  const text = String(draftText || '').trim() || '（当前输入框为空，按普通消息预演）';
  const isMeta = text.startsWith('$');
  let rawWindowTurnIds = [];
  let rawWindowOverride = RECENT_RAW_TURNS;
  if (character.memoryEnabled !== false && !isMeta && chat?.memory) {
    const pastRounds = getAllRounds(history).filter((r) => !r.user.meta);
    rawWindowOverride = getMemoryRawWindowSize(chat.memory, pastRounds);
    rawWindowTurnIds = pastRounds.slice(-rawWindowOverride).map(turnIdOf);
  }
  let snapshot = null;
  await buildMessages(
    character,
    history,
    text,
    chat?.memory,
    chat?.seedArchive,
    {
      webSearchRef: String(webSearchRef || ''),
      metaCommand: isMeta,
      authorNote: chat?.authorNote || null,
      recalledTurns: [],
      rawWindowTurnIds,
      rawWindowOverride,
      onBreakdown: (snap) => { snapshot = snap; }
    }
  );
  if (snapshot) {
    snapshot.status = 'preview';
    snapshot.createdAt = new Date().toISOString();
  }
  return snapshot;
}

function formatNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString() : '—';
}

function recallSummaryText(recall) {
  if (!recall) return '—';
  if (!recall.ran) return '未触发 / 已跳过';
  const dur = formatDurationMs(recall.durationMs);
  if (recall.failed) return `失败（${dur}）`;
  if (!recall.count) return `0 条命中（${dur}）`;
  return `${recall.count} 条${recall.detailCount > 0 ? `（含 ${recall.detailCount} 条原文）` : ''} · ${dur}`;
}

export async function openContextInspectorModal({ chat, character, draftText = '', webSearchRef = '' }) {
  const existing = document.getElementById('context-inspector-modal');
  if (existing) existing.remove();

  const lastSnap = getLastContextSnapshot(chat?.id);
  let mode = lastSnap ? 'last' : 'preview';
  let sortBy = 'order'; // 'order' | 'tokens'
  let previewSnap = null;
  let loadingPreview = false;
  let previewError = '';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'context-inspector-modal';
  overlay.innerHTML = `
    <div class="modal ctx-inspector-modal">
      <div class="modal-header">
        <h2>上下文构成透视</h2>
        <button class="btn btn-ghost btn-icon" id="btn-close-ctx-inspector" aria-label="关闭">${icon('x', { size: 16 })}</button>
      </div>
      <div class="modal-body ctx-inspector-body">
        <div class="ctx-inspector-tabs">
          <button type="button" class="btn btn-small ${mode === 'last' ? 'btn-primary' : 'btn-ghost'}" id="ctx-tab-last" ${lastSnap ? '' : 'disabled'}>最近一轮实发</button>
          <button type="button" class="btn btn-small ${mode === 'preview' ? 'btn-primary' : 'btn-ghost'}" id="ctx-tab-preview">当前将发预演</button>
          <button type="button" class="btn btn-ghost btn-small ${mode === 'preview' ? '' : 'hidden'}" id="ctx-btn-refresh-preview">${icon('refresh', { size: 14 })}<span>重新预演</span></button>
        </div>
        <div id="ctx-inspector-content"></div>
      </div>
      <div class="modal-footer">
        <span class="ctx-inspector-foot-note">仅内存保留最近一轮实发快照，不写入聊天记录或备份</span>
        <button class="btn btn-primary" id="btn-done-ctx-inspector">关闭</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const contentEl = overlay.querySelector('#ctx-inspector-content');
  const tabLastBtn = overlay.querySelector('#ctx-tab-last');
  const tabPreviewBtn = overlay.querySelector('#ctx-tab-preview');
  const refreshBtn = overlay.querySelector('#ctx-btn-refresh-preview');

  function closeModal() {
    overlay.remove();
  }

  overlay.querySelector('#btn-close-ctx-inspector').addEventListener('click', closeModal);
  overlay.querySelector('#btn-done-ctx-inspector').addEventListener('click', closeModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });

  function render() {
    tabLastBtn.className = `btn btn-small ${mode === 'last' ? 'btn-primary' : 'btn-ghost'}`;
    tabPreviewBtn.className = `btn btn-small ${mode === 'preview' ? 'btn-primary' : 'btn-ghost'}`;
    refreshBtn.classList.toggle('hidden', mode !== 'preview');

    if (mode === 'preview' && loadingPreview) {
      contentEl.innerHTML = '<div class="ctx-inspector-empty">正在本地预演上下文拼装…</div>';
      return;
    }
    if (mode === 'preview' && previewError) {
      contentEl.innerHTML = `<div class="ctx-inspector-warning">预演失败：${escapeHtml(previewError)}</div>`;
      return;
    }

    const snap = mode === 'last' ? getLastContextSnapshot(chat?.id) : previewSnap;
    if (!snap) {
      contentEl.innerHTML = '<div class="ctx-inspector-empty">暂无快照数据。发送一轮消息后可查看实发构成，或切换到「当前将发预演」。</div>';
      return;
    }

    const usage = snap.serverUsage;
    const isLast = mode === 'last';
    const metaBadges = [];
    if (isLast && snap.round !== undefined) metaBadges.push(`第 ${snap.round} 轮`);
    if (snap.meta?.model) metaBadges.push(snap.meta.model);
    if (snap.meta?.format) metaBadges.push(snap.meta.format);
    if (snap.status === 'streaming') metaBadges.push('生成中');
    if (snap.status === 'aborted') metaBadges.push('已中止');
    if (snap.status === 'failed') metaBadges.push('生成失败');

    const statsCards = [
      `<div class="ctx-stat-card"><div class="ctx-stat-label">本地估算输入</div><div class="ctx-stat-val">${formatNum(snap.totalTokens)}</div><div class="ctx-stat-sub">${formatNum(snap.totalChars)} 字符</div></div>`
    ];
    if (isLast) {
      if (usage) {
        statsCards.push(
          `<div class="ctx-stat-card"><div class="ctx-stat-label">服务端真实输入</div><div class="ctx-stat-val">${formatNum(usage.totalInput)}</div><div class="ctx-stat-sub">未命中 ${formatNum(usage.uncachedInput)}${usage.cacheWrite > 0 ? ` · 写缓存 ${formatNum(usage.cacheWrite)}` : ''}</div></div>`,
          `<div class="ctx-stat-card"><div class="ctx-stat-label">缓存命中</div><div class="ctx-stat-val">${usage.cacheHitRate !== null ? `${usage.cacheHitRate}%` : '—'}</div><div class="ctx-stat-sub">读缓存 ${formatNum(usage.cacheRead)}</div></div>`,
          `<div class="ctx-stat-card"><div class="ctx-stat-label">输出 / 耗时</div><div class="ctx-stat-val">${formatNum(usage.output)}${usage.reasoning > 0 ? ` <span class="ctx-stat-mini">(思考 ${formatNum(usage.reasoning)})</span>` : ''}</div><div class="ctx-stat-sub">主 API ${formatDurationMs(snap.durationMs)}</div></div>`
        );
      } else {
        statsCards.push(
          `<div class="ctx-stat-card"><div class="ctx-stat-label">服务端真实 usage</div><div class="ctx-stat-val">—</div><div class="ctx-stat-sub">${snap.status === 'streaming' ? '等待流式结束回填' : '服务商未返回 usage'}</div></div>`,
          `<div class="ctx-stat-card"><div class="ctx-stat-label">主 API 耗时</div><div class="ctx-stat-val">${formatDurationMs(snap.durationMs)}</div><div class="ctx-stat-sub">输出约 ${formatNum(snap.outputChars)} 字</div></div>`
        );
      }
    }

    const recallBar = isLast
      ? `<div class="ctx-inspector-meta-line">副 API 召回：<strong>${escapeHtml(recallSummaryText(snap.recall))}</strong>${metaBadges.length ? ` · ${escapeHtml(metaBadges.join(' · '))}` : ''}</div>`
      : `<div class="ctx-inspector-meta-line">预演不含副 API 召回与服务端 usage${metaBadges.length ? ` · ${escapeHtml(metaBadges.join(' · '))}` : ''}</div>`;

    const zones = snap.zones || { static: { tokens: 0, pct: 0 }, longTerm: { tokens: 0, pct: 0 }, dynamic: { tokens: 0, pct: 0 } };
    const warningsHtml = (snap.warnings && snap.warnings.length)
      ? `<div class="ctx-inspector-warnings">${snap.warnings.map((w) => `<div class="ctx-inspector-warning">${escapeHtml(w)}</div>`).join('')}</div>`
      : '';

    const ordered = sortBy === 'tokens'
      ? [...snap.sections].sort((a, b) => b.tokens - a.tokens)
      : snap.sections;
    const maxTokens = snap.sections.reduce((m, s) => Math.max(m, s.tokens), 1);

    const rowsHtml = ordered.map((sec, idx) => {
      const zm = ZONE_META[sec.zone] || ZONE_META.dynamic;
      const barWidth = Math.max(2, Math.round((sec.tokens / maxTokens) * 100));
      return `
        <div class="ctx-section-item" data-idx="${idx}">
          <div class="ctx-section-row" role="button" tabindex="0">
            <span class="ctx-zone-dot ctx-zone-dot-${zm.cls}" title="${zm.label}"></span>
            <div class="ctx-section-name-wrap">
              <span class="ctx-section-name">${escapeHtml(sec.label)}</span>
              ${sec.detailLabel ? `<span class="ctx-section-tag">${escapeHtml(sec.detailLabel)}</span>` : ''}
            </div>
            <div class="ctx-section-nums">
              <span class="ctx-section-tokens">${formatNum(sec.tokens)}</span>
              <span class="ctx-section-pct">${sec.pct}%</span>
            </div>
          </div>
          <div class="ctx-section-bar-track">
            <div class="ctx-section-bar-fill ctx-zone-bg-${zm.cls}" style="width: ${barWidth}%;"></div>
          </div>
          <div class="ctx-section-detail hidden">
            <div class="ctx-section-detail-head">
              <span>${zm.label} · ${formatNum(sec.chars)} 字符 · 约 ${formatNum(sec.tokens)} tokens</span>
              <button type="button" class="btn btn-ghost btn-small ctx-copy-btn" data-idx="${idx}">复制本块</button>
            </div>
            <pre class="ctx-inspector-preview">${escapeHtml(sec.content)}</pre>
          </div>
        </div>
      `;
    }).join('');

    contentEl.innerHTML = `
      <div class="ctx-stats-grid">${statsCards.join('')}</div>
      ${recallBar}
      <div class="ctx-stacked-wrap">
        <div class="ctx-stacked-bar">
          ${zones.static.pct > 0 ? `<div class="ctx-zone-bg-static" style="width:${zones.static.pct}%;" title="静态缓存 ${zones.static.pct}%"></div>` : ''}
          ${zones.longTerm.pct > 0 ? `<div class="ctx-zone-bg-longterm" style="width:${zones.longTerm.pct}%;" title="长期缓存 ${zones.longTerm.pct}%"></div>` : ''}
          ${zones.dynamic.pct > 0 ? `<div class="ctx-zone-bg-dynamic" style="width:${zones.dynamic.pct}%;" title="每轮动态 ${zones.dynamic.pct}%"></div>` : ''}
        </div>
        <div class="ctx-stacked-legend">
          <span><i class="ctx-zone-dot ctx-zone-dot-static"></i>静态缓存 ${formatNum(zones.static.tokens)}（${zones.static.pct}%）</span>
          <span><i class="ctx-zone-dot ctx-zone-dot-longterm"></i>长期缓存 ${formatNum(zones.longTerm.tokens)}（${zones.longTerm.pct}%）</span>
          <span><i class="ctx-zone-dot ctx-zone-dot-dynamic"></i>每轮动态 ${formatNum(zones.dynamic.tokens)}（${zones.dynamic.pct}%）</span>
        </div>
      </div>
      ${warningsHtml}
      <div class="ctx-list-head">
        <span>分块明细（${snap.sections.length} 块，点击展开原文）</span>
        <div class="ctx-sort-group">
          <button type="button" class="btn btn-small ${sortBy === 'order' ? 'btn-primary' : 'btn-ghost'}" id="ctx-sort-order">发送顺序</button>
          <button type="button" class="btn btn-small ${sortBy === 'tokens' ? 'btn-primary' : 'btn-ghost'}" id="ctx-sort-tokens">从大到小</button>
        </div>
      </div>
      <div class="ctx-section-list">${rowsHtml || '<div class="ctx-inspector-empty">无注入内容</div>'}</div>
    `;

    contentEl.querySelector('#ctx-sort-order')?.addEventListener('click', () => { sortBy = 'order'; render(); });
    contentEl.querySelector('#ctx-sort-tokens')?.addEventListener('click', () => { sortBy = 'tokens'; render(); });

    contentEl.querySelectorAll('.ctx-section-item').forEach((item) => {
      const row = item.querySelector('.ctx-section-row');
      const detail = item.querySelector('.ctx-section-detail');
      const toggle = () => detail.classList.toggle('hidden');
      row.addEventListener('click', toggle);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle();
        }
      });
    });

    contentEl.querySelectorAll('.ctx-copy-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        const sec = ordered[idx];
        if (!sec) return;
        const ok = await copyTextToClipboard(sec.content);
        btn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { btn.textContent = '复制本块'; }, 1400);
      });
    });
  }

  async function loadPreview() {
    loadingPreview = true;
    previewError = '';
    render();
    try {
      previewSnap = await buildPreviewSnapshot(chat, character, draftText, webSearchRef);
    } catch (err) {
      previewError = err?.message || String(err);
    } finally {
      loadingPreview = false;
      render();
    }
  }

  tabLastBtn.addEventListener('click', () => {
    if (!getLastContextSnapshot(chat?.id)) return;
    mode = 'last';
    render();
  });
  tabPreviewBtn.addEventListener('click', () => {
    mode = 'preview';
    if (!previewSnap) loadPreview();
    else render();
  });
  refreshBtn.addEventListener('click', () => {
    loadPreview();
  });

  if (mode === 'preview') {
    await loadPreview();
  } else {
    render();
  }
}
