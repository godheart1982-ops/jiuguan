// 混合记忆的四个主面板：当前状态 / 对话索引 / 长期记忆 / 召回记录。
// 与插图、补充设定、剧情线等既有页签并存。

import {
  processRoundForMemory, rebuildMemoryState, catchUpMemoryArchive, selectMemoryRecalls, readArchivedTurn,
  fillMissingIndexSceneTimes
} from '../services/memory-engine.js';
import { getAllRounds, getLeadingGreeting } from './chat/chat-memory-helpers.js';
import { icon } from '../utils/icons.js';
import { extractActionOptionSupplement } from '../services/action-options.js';
import {
  catchUpLongTermMemories, rebuildLongTermMemory, isLongTermSummaryCurrent,
  LONG_TERM_GROUP_SIZE, LONG_TERM_RESIDENT_LIMIT
} from '../services/memory-long-term.js';
import {
  auditMemoryState, applyAuditActions, AUDIT_EFFORT_OPTIONS
} from '../services/memory-audit.js';
import {
  generatePromoteDraft, PROMOTE_EFFORT_OPTIONS
} from '../services/entity-promote.js';
import { countTokens } from '../utils/tokenizer.js';

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = String(text ?? '');
  return div.innerHTML;
}

const CHARACTER_FIELDS = [
  ['core', '一句话核心（20字内，身份+主要矛盾或目标+当前状态）'],
  ['presence', '在场状态'], ['offscreen', '最近场外状态'],
  ['appearance', '外貌身材'], ['kinks', '特殊性癖（体位/力度偏好不算）'],
  ['sexExp', '性经历（如：总共1人合计:3次；仅实际发生时更新）'],
  ['outerAura', '外在气质'], ['innerAura', '实际内在气质'],
  ['relation', '关系名分'], ['stage', '关系阶段'], ['scores', '三轴进度'],
  ['mood', '当前情绪'], ['goal', '当前目标'], ['agreement', '关系约定'],
  ['boundaries', '亲密边界'], ['knowledge', '当前知情'], ['plans', '个人计划']
];

export const ARCHIVE_PAGE_SIZE = 20;

export function getArchivePage(archive, requestedPage = 1, pageSize = ARCHIVE_PAGE_SIZE) {
  const list = Array.isArray(archive) ? archive : [];
  const size = Math.max(1, Math.trunc(Number(pageSize)) || ARCHIVE_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(list.length / size));
  const requested = Math.trunc(Number(requestedPage)) || 1;
  const page = Math.min(Math.max(1, requested), totalPages);
  const items = list.map((entry, index) => ({ entry, index })).reverse()
    .slice((page - 1) * size, page * size);
  return { items, page, totalPages };
}

export function renderMemoryArchivePanel(options) {
  const { tab, state, archive, longTerm = [], recallLog, contentEl, chat, character, onChange, onData, rerender } = options;
  const supplement = String(options.supplement || '');
  const auditState = options.auditState || { effort: 'high', running: false, result: null, checked: [] };
  const promoteState = options.promoteState || {
    open: false,
    threshold: 3,
    effort: 'low',
    candidates: { characters: [], locations: [], totalCount: 0 },
    customKind: 'character',
    customName: '',
    generating: false,
    generatingLabel: '',
    draft: null,
    target: 'worldBook',
    addToOffscreenRoles: false,
    saving: false
  };
  const promoteIgnored = options.promoteIgnored || { characters: [], locations: [] };
  const onRefreshPromote = options.onRefreshPromote || (async () => {});
  const onIgnorePromote = options.onIgnorePromote || (async () => {});
  const onCommitPromotedDraft = options.onCommitPromotedDraft || (async () => {});
  const onStatus = options.onStatus || (() => {});

  function renderAuditPanelHtml() {
    if (!auditState.result) return '';
    const actions = auditState.result.actions || [];
    const notes = auditState.result.notes || [];
    const checkedCount = actions.filter((_, idx) => auditState.checked[idx] !== false).length;
    const listHtml = actions.length
      ? actions.map((act, idx) => `
          <label class="memory-audit-item">
            <input type="checkbox" class="audit-item-check" data-idx="${idx}" ${auditState.checked[idx] !== false ? 'checked' : ''}>
            <div class="memory-audit-item-body">
              <div class="memory-audit-item-head">
                <span class="memory-audit-badge memory-audit-badge-${escapeHtml(act.type === 'merge_characters' ? 'merge' : (act.badge === '移除' || act.badge === '清空' ? 'remove' : 'update'))}">${escapeHtml(act.badge || '建议')}</span>
                <span class="memory-audit-summary">${escapeHtml(act.summary)}</span>
              </div>
              ${act.detail ? `<div class="memory-audit-detail">${escapeHtml(act.detail)}</div>` : ''}
              <div class="memory-audit-reason">依据：${escapeHtml(act.reason)}</div>
            </div>
          </label>`).join('')
      : '<div class="memory-audit-clean">账本很干净，未发现需要清理的过期、重复或冲突项。</div>';
    const notesHtml = notes.length
      ? `<div class="memory-audit-notes"><strong>补充提醒（仅提示，不自动修改）：</strong><ul>${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul></div>`
      : '';
    return `
      <div class="memory-audit-panel">
        <div class="memory-audit-head">
          <strong>自检建议（${actions.length} 项）</strong>
          <div class="memory-audit-head-actions">
            ${actions.length ? `
              <button class="btn btn-ghost btn-small" id="audit-select-all" type="button">全选</button>
              <button class="btn btn-ghost btn-small" id="audit-select-none" type="button">全不选</button>
              <button class="btn btn-primary btn-small" id="audit-apply" type="button" ${checkedCount === 0 ? 'disabled' : ''}>应用选中项（${checkedCount}）</button>
            ` : ''}
            <button class="btn btn-ghost btn-small" id="audit-dismiss" type="button">收起</button>
          </div>
        </div>
        <div class="memory-audit-list">${listHtml}</div>
        ${notesHtml}
      </div>`;
  }

  function renderPromotePanelHtml() {
    if (!promoteState.open) return '';
    const chars = Array.isArray(promoteState.candidates?.characters) ? promoteState.candidates.characters : [];
    const locs = Array.isArray(promoteState.candidates?.locations) ? promoteState.candidates.locations : [];
    const ignoredChars = Array.isArray(promoteIgnored.characters) ? promoteIgnored.characters : [];
    const ignoredLocs = Array.isArray(promoteIgnored.locations) ? promoteIgnored.locations : [];
    const ignoredTotal = ignoredChars.length + ignoredLocs.length;

    const effortOptionsHtml = PROMOTE_EFFORT_OPTIONS.map((opt) =>
      `<option value="${escapeHtml(opt.value)}" ${promoteState.effort === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    ).join('');

    const thresholdOptionsHtml = [
      [2, '≥ 2 轮'],
      [3, '≥ 3 轮（默认）'],
      [5, '≥ 5 轮']
    ].map(([val, label]) =>
      `<option value="${val}" ${Number(promoteState.threshold) === val ? 'selected' : ''}>${label}</option>`
    ).join('');

    if (promoteState.draft) {
      const draft = promoteState.draft;
      const isLoc = draft.kind === 'location';
      const draftTokens = countTokens(draft.content || '');
      const selectedTarget = (isLoc && promoteState.target === 'characterModule')
        ? 'worldBook'
        : (promoteState.target || 'worldBook');
      promoteState.target = selectedTarget;
      const hasRoster = Array.isArray(character?.offscreenRoles)
        && character.offscreenRoles.some((n) => String(n || '').trim());
      const keysText = Array.isArray(draft.keys) ? draft.keys.join('、') : String(draft.keys || '');
      const evStats = draft.evidenceStats
        ? `汇总 ${draft.evidenceStats.indexCount || 0} 条索引 · ${draft.evidenceStats.excerptCount || 0} 段正文切片`
        : '可自由编辑后确认收录';

      return `
        <div class="promote-panel">
          <div class="promote-head">
            <div>
              <strong>${isLoc ? '草稿预览 · 新地点' : '草稿预览 · 新 NPC'}「${escapeHtml(draft.title || draft.name || '')}」</strong>
              <div class="promote-meta">${escapeHtml(evStats)}</div>
            </div>
            <div class="promote-head-actions">
              <button class="btn btn-ghost btn-small" id="promote-draft-regen" type="button" ${promoteState.generating || promoteState.saving ? 'disabled' : ''}>${promoteState.generating ? '生成中…' : '重新生成'}</button>
              <button class="btn btn-ghost btn-small" id="promote-draft-cancel" type="button" ${promoteState.saving ? 'disabled' : ''}>返回列表</button>
            </div>
          </div>

          <div class="promote-draft-grid">
            <label class="promote-field">
              <span>${isLoc ? '地点规范名称' : '角色完整全名'}</span>
              <input class="form-input" id="promote-draft-title" value="${escapeHtml(draft.title || '')}" ${promoteState.saving ? 'disabled' : ''}>
            </label>
            <label class="promote-field">
              <span>触发关键词（顿号或逗号分隔，世界书按需触发）</span>
              <input class="form-input" id="promote-draft-keys" value="${escapeHtml(keysText)}" ${promoteState.saving ? 'disabled' : ''}>
            </label>
            <label class="promote-field">
              <div class="promote-field-row">
                <span>设定正文（可直接修改）</span>
                <span class="promote-meta" id="promote-draft-tokens">约 ${draftTokens} tokens</span>
              </div>
              <textarea class="form-textarea" id="promote-draft-content" rows="10" ${promoteState.saving ? 'disabled' : ''}>${escapeHtml(draft.content || '')}</textarea>
            </label>
          </div>

          <div class="promote-targets">
            <div class="promote-targets-title">选择收录去向</div>
            <label class="promote-target-opt ${selectedTarget === 'worldBook' ? 'is-active' : ''}">
              <input type="radio" name="promote-target" value="worldBook" ${selectedTarget === 'worldBook' ? 'checked' : ''} ${promoteState.saving ? 'disabled' : ''}>
              <div>
                <div class="promote-target-name">写入本卡专属世界书（推荐）</div>
                <div class="promote-meta">关键词触发 · 不可被递归激活 · 平时 0 常驻 token（同名条目会覆盖更新）</div>
              </div>
            </label>
            ${isLoc ? '' : `
              <label class="promote-target-opt ${selectedTarget === 'characterModule' ? 'is-active' : ''}">
                <input type="radio" name="promote-target" value="characterModule" ${selectedTarget === 'characterModule' ? 'checked' : ''} ${promoteState.saving ? 'disabled' : ''}>
                <div>
                  <div class="promote-target-name">升格为角色卡配角模块</div>
                  <div class="promote-meta">静态常驻 system（预计每轮新增约 <span id="promote-module-tokens">${draftTokens}</span> tokens，影响该卡所有存档）</div>
                  <div class="promote-subopt ${selectedTarget === 'characterModule' ? '' : 'hidden'}" id="promote-offscreen-wrap">
                    <label class="promote-subcheck">
                      <input type="checkbox" id="promote-add-offscreen" ${promoteState.addToOffscreenRoles ? 'checked' : ''} ${promoteState.saving ? 'disabled' : ''}>
                      <span>同时加入不在场重要 NPC 名单（offscreenRoles）</span>
                    </label>
                    ${hasRoster ? '' : '<div class="promote-meta">当前未启用白名单（全自动），勾选将自动保留已有角色并加入此人</div>'}
                  </div>
                </div>
              </label>
            `}
            <label class="promote-target-opt ${selectedTarget === 'supplement' ? 'is-active' : ''}">
              <input type="radio" name="promote-target" value="supplement" ${selectedTarget === 'supplement' ? 'checked' : ''} ${promoteState.saving ? 'disabled' : ''}>
              <div>
                <div class="promote-target-name">仅追加到本对话补充设定</div>
                <div class="promote-meta">单档隔离，不改角色卡本体（适合通用模拟器或仅限当前存档；会占常驻 token）</div>
              </div>
            </label>
          </div>

          <div class="promote-footer">
            <button class="btn btn-primary btn-small" id="promote-draft-commit" type="button" ${promoteState.saving || promoteState.generating ? 'disabled' : ''}>${promoteState.saving ? '收录中…' : '确认收录'}</button>
          </div>
        </div>`;
    }

    const renderCard = (item) => {
      const kindLabel = item.kind === 'location' ? 'location' : 'character';
      const aliasText = Array.isArray(item.aliases) && item.aliases.length ? `（别名：${item.aliases.join('、')}）` : '';
      const roundRange = Number.isFinite(item.lastRound) ? ` · 最近第 ${item.lastRound} 轮` : '';
      const coreLine = item.core ? `<div class="promote-item-core">${escapeHtml(item.core)}</div>` : '';
      const busy = Boolean(promoteState.generating);
      const isThisBusy = busy && promoteState.generatingLabel === `${kindLabel}:${item.name}`;
      return `
        <div class="promote-item">
          <div class="promote-item-body">
            <div class="promote-item-head">
              <strong>${escapeHtml(item.name)}</strong>
              ${aliasText ? `<span class="promote-meta">${escapeHtml(aliasText)}</span>` : ''}
              <span class="promote-count-tag">出现 ${item.count} 轮${escapeHtml(roundRange)}</span>
            </div>
            ${coreLine}
          </div>
          <div class="promote-item-actions">
            <button class="btn btn-primary btn-small btn-promote-draft" type="button"
              data-kind="${kindLabel}" data-name="${escapeHtml(item.name)}"
              data-aliases="${escapeHtml((item.aliases || []).join('|'))}"
              ${busy ? 'disabled' : ''}>${isThisBusy ? '草拟中…' : '草拟设定'}</button>
            <button class="btn btn-ghost btn-small btn-promote-ignore" type="button"
              data-kind="${kindLabel}" data-name="${escapeHtml(item.name)}"
              ${busy ? 'disabled' : ''}>忽略</button>
          </div>
        </div>`;
    };

    const ignoredHtml = ignoredTotal ? `
      <details class="promote-ignored-box">
        <summary>已忽略名单（${ignoredTotal}）</summary>
        <div class="promote-ignored-list">
          ${ignoredChars.map((n) => `<span class="promote-ignored-chip">NPC：${escapeHtml(n)} <button type="button" class="btn-promote-restore" data-kind="character" data-name="${escapeHtml(n)}">恢复</button></span>`).join('')}
          ${ignoredLocs.map((n) => `<span class="promote-ignored-chip">地点：${escapeHtml(n)} <button type="button" class="btn-promote-restore" data-kind="location" data-name="${escapeHtml(n)}">恢复</button></span>`).join('')}
        </div>
      </details>` : '';

    return `
      <div class="promote-panel">
        <div class="promote-head">
          <div>
            <strong>高频新 NPC / 新地点升格建卡</strong>
            <div class="promote-meta">本地扫描历史索引（0 token），点「草拟设定」由副 API 汇总后人工确认收录</div>
          </div>
          <div class="promote-head-actions">
            <select class="form-input promote-select" id="promote-threshold" ${promoteState.generating ? 'disabled' : ''}>${thresholdOptionsHtml}</select>
            <select class="form-input promote-select" id="promote-effort" ${promoteState.generating ? 'disabled' : ''}>${effortOptionsHtml}</select>
            <button class="btn btn-ghost btn-small" id="promote-dismiss" type="button">收起</button>
          </div>
        </div>

        <div class="promote-group">
          <div class="promote-group-title">待升格新 NPC（${chars.length}）</div>
          ${chars.length ? `<div class="promote-list">${chars.map(renderCard).join('')}</div>` : '<div class="promote-empty">暂无达到阈值且未建档的新 NPC</div>'}
        </div>

        <div class="promote-group">
          <div class="promote-group-title">待升格新地点（${locs.length}）</div>
          ${locs.length ? `<div class="promote-list">${locs.map(renderCard).join('')}</div>` : '<div class="promote-empty">暂无达到阈值且未建档的新地点</div>'}
        </div>

        <div class="promote-custom-row">
          <select class="form-input promote-custom-kind" id="promote-custom-kind" ${promoteState.generating ? 'disabled' : ''}>
            <option value="character" ${promoteState.customKind !== 'location' ? 'selected' : ''}>新 NPC</option>
            <option value="location" ${promoteState.customKind === 'location' ? 'selected' : ''}>新地点</option>
          </select>
          <input class="form-input" id="promote-custom-name" value="${escapeHtml(promoteState.customName || '')}" placeholder="手动输入任意角色名或地点名直接草拟（不限出现轮次）" ${promoteState.generating ? 'disabled' : ''}>
          <button class="btn btn-ghost btn-small" id="promote-custom-run" type="button" ${promoteState.generating ? 'disabled' : ''}>${promoteState.generating && promoteState.generatingLabel.startsWith('custom:') ? '草拟中…' : '草拟设定'}</button>
        </div>
        ${ignoredHtml}
      </div>`;
  }

  function renderState() {
    const characters = state.characters.map((c, i) => `
      <div class="memory-card">
        <div class="memory-card-header"><strong>${escapeHtml(c.name || '未命名')}</strong><button class="btn btn-danger btn-small state-del-char" data-i="${i}">删除</button></div>
        <input class="form-input state-char-name" data-i="${i}" value="${escapeHtml(c.name || '')}" placeholder="人物全名" style="margin-bottom:6px;">
        ${CHARACTER_FIELDS.map(([key, label]) => `<input class="form-input state-char-field" data-i="${i}" data-key="${key}" value="${escapeHtml(c[key] || '')}" placeholder="${label}" style="margin-top:6px;">`).join('')}
      </div>`).join('');
    const promises = state.promises.map((p, i) => `
      <div class="memory-card"><div style="display:flex;gap:6px;flex-wrap:wrap;">
        <input class="form-input state-promise-text" data-i="${i}" value="${escapeHtml(p.text || '')}" placeholder="约定内容" style="flex:1;min-width:180px;">
        <select class="form-input state-promise-status" data-i="${i}" style="width:96px;"><option value="open" ${p.status !== 'done' ? 'selected' : ''}>进行中</option><option value="done" ${p.status === 'done' ? 'selected' : ''}>已完成</option></select>
        <button class="btn btn-danger btn-small state-del-promise" data-i="${i}">删除</button></div>
        <input class="form-input state-promise-due" data-i="${i}" value="${escapeHtml(p.due || '')}" placeholder="期限/触发条件" style="margin-top:6px;">
      </div>`).join('');
    const events = state.events.map((e, i) => `
      <div class="memory-card" style="display:flex;gap:6px;flex-wrap:wrap;">
        <input class="form-input state-event-text" data-i="${i}" value="${escapeHtml(e.text || '')}" placeholder="事件名" style="flex:1;min-width:150px;">
        <input class="form-input state-event-stage" data-i="${i}" value="${escapeHtml(e.stage || '')}" placeholder="阶段" style="width:110px;">
        <button class="btn btn-danger btn-small state-del-event" data-i="${i}">删除</button>
      </div>`).join('');
    const intel = state.intel.map((it, i) => `
      <div class="memory-card">
        <div style="display:flex;gap:6px;"><input class="form-input state-intel-text" data-i="${i}" value="${escapeHtml(it.text || '')}" placeholder="未公开关系或白名单秘密" style="flex:1;"><button class="btn btn-danger btn-small state-del-intel" data-i="${i}">删除</button></div>
        <input class="form-input state-intel-known" data-i="${i}" value="${escapeHtml((it.knownBy || []).join('、'))}" placeholder="当前全量知情人；公开后应移除此条" style="margin-top:6px;">
      </div>`).join('');
    contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">当前状态账本</div>
        <div class="memory-section-hint" style="font-size:12px;color:#888;margin:2px 0 10px;">记录当前有效状态；角色卡提供初始一句话核心与设定，重要人物首次入库会补全核心、外貌、成年性癖与内外气质。核心只在身份、主要矛盾或长期处境变化时更新，其余字段也只按明确事件更新。未提到的旧状态不会变。${state.stale ? '<strong style="color:#d99;">旧轮次被编辑过，建议重建状态。</strong>' : ''}</div>
        <div class="memory-audit-bar">
          <label class="memory-audit-effort-label" for="state-audit-effort">单次思考</label>
          <select class="form-input memory-audit-effort-select" id="state-audit-effort" ${auditState.running ? 'disabled' : ''}>
            ${AUDIT_EFFORT_OPTIONS.map((opt) => `<option value="${opt.value}" ${auditState.effort === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
          </select>
          <button class="btn btn-primary btn-small" id="state-audit-run" type="button" ${auditState.running ? 'disabled' : ''}>${auditState.running ? '自检中…' : '自检整理账本'}</button>
          <button class="btn btn-ghost btn-small promote-toggle-btn ${promoteState.open ? 'is-open' : ''}" id="state-promote-toggle" type="button">升格建卡${(promoteState.candidates?.totalCount || 0) > 0 ? `<span class="promote-badge">${promoteState.candidates.totalCount}</span>` : ''}</button>
          <span class="memory-audit-hint">临时覆盖本次副 API 思考等级，先看建议再勾选应用；三轴进度/性经历/XP 硬锁不改</span>
        </div>
        ${renderAuditPanelHtml()}
        ${renderPromotePanelHtml()}
        <label class="form-label">当前场景</label>
        <textarea class="form-textarea" id="state-scene" rows="2" placeholder="日期时间、地点、在场人物">${escapeHtml(state.scene)}</textarea>
        <div class="memory-section-title" style="margin-top:16px;">人物当前状态（${state.characters.length}）</div>
        <div class="memory-list">${characters || '<div class="memory-empty">暂无人物状态</div>'}</div>
        <button class="btn btn-ghost btn-small" id="state-add-char">${icon('plus', { size: 14 })} 添加人物</button>
        <div class="memory-section-title" style="margin-top:16px;">约定（${state.promises.length}）</div>
        <div class="memory-list">${promises || '<div class="memory-empty">暂无约定</div>'}</div>
        <button class="btn btn-ghost btn-small" id="state-add-promise">${icon('plus', { size: 14 })} 添加约定</button>
        <div class="memory-section-title" style="margin-top:16px;">进行中事件（${state.events.length}）</div>
        <div class="memory-list">${events || '<div class="memory-empty">暂无事件</div>'}</div>
        <button class="btn btn-ghost btn-small" id="state-add-event">${icon('plus', { size: 14 })} 添加事件</button>
        <div class="memory-section-title" style="margin-top:16px;">关系与秘密知情（${state.intel.length}）</div>
        <div class="memory-list">${intel || '<div class="memory-empty">暂无关系或秘密知情</div>'}</div>
        <button class="btn btn-ghost btn-small" id="state-add-intel">${icon('plus', { size: 14 })} 添加知情</button>
        <div style="margin-top:16px;"><button class="btn btn-danger btn-small" id="state-rebuild">从全部已入库原文重建状态</button></div>
      </div>`;
    contentEl.querySelector('#state-scene').addEventListener('input', (e) => { state.scene = e.target.value; onChange(); });
    const effortEl = contentEl.querySelector('#state-audit-effort');
    if (effortEl) {
      effortEl.addEventListener('change', () => { auditState.effort = effortEl.value; });
    }
    const auditRunBtn = contentEl.querySelector('#state-audit-run');
    if (auditRunBtn) {
      auditRunBtn.addEventListener('click', async () => {
        if (auditState.running) return;
        auditState.running = true;
        rerender();
        const effortText = auditState.effort === 'follow' ? '跟随副 API' : auditState.effort;
        onStatus(`正在用副 API（思考等级：${effortText}）自检账本…`, 'info', { key: 'memory-audit' });
        try {
          const result = await auditMemoryState(state, {
            archive,
            longTerm,
            supplement,
            reasoningEffort: auditState.effort,
            usageContext: { characterId: character?.id, characterName: character?.name }
          });
          auditState.result = result;
          auditState.checked = result.actions.map(() => true);
          onStatus(
            result.actions.length
              ? `自检完成：发现 ${result.actions.length} 项可清理建议，勾选确认后点「应用选中项」`
              : '自检完成：账本很干净，无需清理',
            'success',
            { key: 'memory-audit' }
          );
        } catch (err) {
          onStatus('账本自检失败：' + (err.message || String(err)), 'error', { key: 'memory-audit' });
        } finally {
          auditState.running = false;
          rerender();
        }
      });
    }
    contentEl.querySelectorAll('.audit-item-check').forEach((el) => {
      el.addEventListener('change', () => {
        const idx = Number(el.dataset.idx);
        auditState.checked[idx] = el.checked;
        const applyBtn = contentEl.querySelector('#audit-apply');
        if (applyBtn && auditState.result) {
          const count = auditState.result.actions.filter((_, i) => auditState.checked[i] !== false).length;
          applyBtn.textContent = `应用选中项（${count}）`;
          applyBtn.disabled = count === 0;
        }
      });
    });
    contentEl.querySelector('#audit-select-all')?.addEventListener('click', () => {
      if (!auditState.result) return;
      auditState.checked = auditState.result.actions.map(() => true);
      rerender();
    });
    contentEl.querySelector('#audit-select-none')?.addEventListener('click', () => {
      if (!auditState.result) return;
      auditState.checked = auditState.result.actions.map(() => false);
      rerender();
    });
    contentEl.querySelector('#audit-dismiss')?.addEventListener('click', () => {
      auditState.result = null;
      auditState.checked = [];
      rerender();
    });
    contentEl.querySelector('#audit-apply')?.addEventListener('click', () => {
      if (!auditState.result) return;
      const selected = auditState.result.actions.filter((_, idx) => auditState.checked[idx] !== false);
      if (!selected.length) return;
      const { nextState, appliedCount } = applyAuditActions(state, selected);
      state.scene = nextState.scene;
      state.characters.splice(0, state.characters.length, ...nextState.characters);
      state.promises.splice(0, state.promises.length, ...nextState.promises);
      state.events.splice(0, state.events.length, ...nextState.events);
      state.intel.splice(0, state.intel.length, ...nextState.intel);
      auditState.result = null;
      auditState.checked = [];
      onChange();
      onStatus(`已应用 ${appliedCount} 项自检修改到编辑草稿，确认无误后请点底部「保存」生效`, 'success', { key: 'memory-audit' });
      rerender();
    });

    // 高频新 NPC / 新地点升格建卡事件绑定
    const runPromoteDraft = async (kind, name, aliases = [], labelKey = '') => {
      const targetName = String(name || '').trim();
      if (!targetName || promoteState.generating) return;
      promoteState.generating = true;
      promoteState.generatingLabel = labelKey || `${kind}:${targetName}`;
      rerender();
      const kindLabel = kind === 'location' ? '地点' : 'NPC';
      onStatus(`正在汇总「${targetName}」的历史记录并草拟${kindLabel}设定…`, 'info', { key: 'entity-promote' });
      try {
        const draft = await generatePromoteDraft({
          kind,
          name: targetName,
          aliases,
          archive,
          messages: chat?.messages || [],
          state,
          appearanceAnchors: chat?.appearanceAnchors || null,
          worldSim: chat?.memory?.worldSim || null,
          character,
          reasoningEffort: promoteState.effort,
          usageContext: { characterId: character?.id, characterName: character?.name }
        });
        promoteState.draft = draft;
        promoteState.target = 'worldBook';
        promoteState.addToOffscreenRoles = false;
        onStatus(`「${draft.title}」草稿已生成，请核对内容并选择收录去向`, 'success', { key: 'entity-promote' });
      } catch (err) {
        onStatus('草拟设定失败：' + (err?.message || String(err)), 'error', { key: 'entity-promote' });
      } finally {
        promoteState.generating = false;
        promoteState.generatingLabel = '';
        rerender();
      }
    };

    contentEl.querySelector('#state-promote-toggle')?.addEventListener('click', () => {
      promoteState.open = !promoteState.open;
      rerender();
      if (promoteState.open) {
        onRefreshPromote(true).catch(() => {});
      }
    });
    contentEl.querySelector('#promote-dismiss')?.addEventListener('click', () => {
      promoteState.open = false;
      rerender();
    });
    contentEl.querySelector('#promote-threshold')?.addEventListener('change', (e) => {
      promoteState.threshold = Number(e.target.value) || 3;
      onRefreshPromote(true).catch(() => {});
    });
    contentEl.querySelector('#promote-effort')?.addEventListener('change', (e) => {
      promoteState.effort = e.target.value || 'low';
    });
    contentEl.querySelectorAll('.btn-promote-draft').forEach((btn) => {
      btn.addEventListener('click', () => {
        const aliases = (btn.dataset.aliases || '').split('|').map((s) => s.trim()).filter(Boolean);
        runPromoteDraft(btn.dataset.kind, btn.dataset.name, aliases);
      });
    });
    contentEl.querySelectorAll('.btn-promote-ignore').forEach((btn) => {
      btn.addEventListener('click', () => {
        onIgnorePromote(btn.dataset.kind, btn.dataset.name, false).catch((err) => {
          onStatus('忽略失败：' + (err?.message || String(err)), 'error', { key: 'entity-promote' });
        });
      });
    });
    contentEl.querySelectorAll('.btn-promote-restore').forEach((btn) => {
      btn.addEventListener('click', () => {
        onIgnorePromote(btn.dataset.kind, btn.dataset.name, true).catch((err) => {
          onStatus('恢复失败：' + (err?.message || String(err)), 'error', { key: 'entity-promote' });
        });
      });
    });
    contentEl.querySelector('#promote-custom-kind')?.addEventListener('change', (e) => {
      promoteState.customKind = e.target.value === 'location' ? 'location' : 'character';
    });
    contentEl.querySelector('#promote-custom-name')?.addEventListener('input', (e) => {
      promoteState.customName = e.target.value;
    });
    contentEl.querySelector('#promote-custom-run')?.addEventListener('click', () => {
      const name = String(promoteState.customName || '').trim();
      if (!name) {
        onStatus('请先输入要草拟的角色名或地点名', 'warning', { key: 'entity-promote', duration: 2500 });
        return;
      }
      runPromoteDraft(promoteState.customKind, name, [], `custom:${name}`);
    });
    contentEl.querySelector('#promote-draft-regen')?.addEventListener('click', () => {
      if (!promoteState.draft) return;
      const d = promoteState.draft;
      runPromoteDraft(d.kind, d.name || d.title, d.keys || []);
    });
    contentEl.querySelector('#promote-draft-cancel')?.addEventListener('click', () => {
      promoteState.draft = null;
      promoteState.addToOffscreenRoles = false;
      rerender();
    });
    contentEl.querySelector('#promote-draft-title')?.addEventListener('input', (e) => {
      if (promoteState.draft) promoteState.draft.title = e.target.value;
    });
    contentEl.querySelector('#promote-draft-keys')?.addEventListener('input', (e) => {
      if (!promoteState.draft) return;
      promoteState.draft.keys = e.target.value.split(/[,，;；、\n]/).map((s) => s.trim()).filter(Boolean);
    });
    contentEl.querySelector('#promote-draft-content')?.addEventListener('input', (e) => {
      if (!promoteState.draft) return;
      promoteState.draft.content = e.target.value;
      const tokens = countTokens(e.target.value || '');
      const tokEl = contentEl.querySelector('#promote-draft-tokens');
      if (tokEl) tokEl.textContent = `约 ${tokens} tokens`;
      const modTokEl = contentEl.querySelector('#promote-module-tokens');
      if (modTokEl) modTokEl.textContent = String(tokens);
    });
    contentEl.querySelectorAll('input[name="promote-target"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        promoteState.target = radio.value;
        contentEl.querySelectorAll('.promote-target-opt').forEach((lbl) => {
          const r = lbl.querySelector('input[name="promote-target"]');
          lbl.classList.toggle('is-active', Boolean(r && r.checked));
        });
        const wrap = contentEl.querySelector('#promote-offscreen-wrap');
        if (wrap) wrap.classList.toggle('hidden', promoteState.target !== 'characterModule');
      });
    });
    contentEl.querySelector('#promote-add-offscreen')?.addEventListener('change', (e) => {
      promoteState.addToOffscreenRoles = Boolean(e.target.checked);
    });
    contentEl.querySelector('#promote-draft-commit')?.addEventListener('click', async () => {
      if (!promoteState.draft || promoteState.saving) return;
      const title = String(promoteState.draft.title || '').trim();
      const content = String(promoteState.draft.content || '').trim();
      if (!title || !content) {
        onStatus('条目名称和正文均不能为空', 'warning', { key: 'entity-promote', duration: 2500 });
        return;
      }
      promoteState.saving = true;
      rerender();
      try {
        await onCommitPromotedDraft({
          target: promoteState.target || 'worldBook',
          draft: { ...promoteState.draft, title, content },
          addToOffscreenRoles: Boolean(promoteState.addToOffscreenRoles && promoteState.target === 'characterModule')
        });
      } catch (err) {
        onStatus('收录失败：' + (err?.message || String(err)), 'error', { key: 'entity-promote' });
      } finally {
        promoteState.saving = false;
        rerender();
      }
    });
    contentEl.querySelectorAll('.state-char-name').forEach((el) => el.addEventListener('change', () => { state.characters[el.dataset.i].name = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-char-field').forEach((el) => el.addEventListener('change', () => { state.characters[el.dataset.i][el.dataset.key] = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-promise-text').forEach((el) => el.addEventListener('change', () => { state.promises[el.dataset.i].text = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-promise-status').forEach((el) => el.addEventListener('change', () => { state.promises[el.dataset.i].status = el.value; onChange(); }));
    contentEl.querySelectorAll('.state-promise-due').forEach((el) => el.addEventListener('change', () => { state.promises[el.dataset.i].due = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-event-text').forEach((el) => el.addEventListener('change', () => { state.events[el.dataset.i].text = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-event-stage').forEach((el) => el.addEventListener('change', () => { state.events[el.dataset.i].stage = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-intel-text').forEach((el) => el.addEventListener('change', () => { state.intel[el.dataset.i].text = el.value.trim(); onChange(); }));
    contentEl.querySelectorAll('.state-intel-known').forEach((el) => el.addEventListener('change', () => { state.intel[el.dataset.i].knownBy = el.value.split(/[,，;；、]/).map((s) => s.trim()).filter(Boolean); onChange(); }));
    for (const [selector, list] of [['.state-del-char', state.characters], ['.state-del-promise', state.promises], ['.state-del-event', state.events], ['.state-del-intel', state.intel]]) {
      contentEl.querySelectorAll(selector).forEach((el) => el.addEventListener('click', () => { list.splice(Number(el.dataset.i), 1); onChange(); rerender(); }));
    }
    contentEl.querySelector('#state-add-char').addEventListener('click', () => { state.characters.push({ name: '' }); onChange(); rerender(); });
    contentEl.querySelector('#state-add-promise').addEventListener('click', () => { state.promises.push({ id: `promise-${Date.now()}`, text: '', status: 'open', due: '' }); onChange(); rerender(); });
    contentEl.querySelector('#state-add-event').addEventListener('click', () => { state.events.push({ id: `event-${Date.now()}`, text: '', stage: '' }); onChange(); rerender(); });
    contentEl.querySelector('#state-add-intel').addEventListener('click', () => { state.intel.push({ id: `intel-${Date.now()}`, text: '', knownBy: [] }); onChange(); rerender(); });
    contentEl.querySelector('#state-rebuild').addEventListener('click', async (e) => {
      if (!archive.length || !confirm('按全部已入库原文重新计算当前状态？现有手动状态修改会被覆盖。')) return;
      const btn = e.currentTarget;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '重建中…';
      onStatus('正在准备从原文重建状态…', 'info', { key: 'memory-archive' });
      try {
        chat.memory.state = state;
        chat.memory.archive = archive;
        await rebuildMemoryState(chat, character, { onStatus });
        onData(chat.memory.state, chat.memory.archive, chat.memory.recallLog, chat.memory.longTermSummaries);
        rerender();
      } catch (err) {
        onStatus('状态重建失败：' + err.message, 'error', { key: 'memory-archive' });
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  }

  function renderArchive() {
    const { items, page, totalPages } = getArchivePage(archive, options.archivePage);
    options.onArchivePage?.(page);
    const cards = items.map(({ entry, index: i }) => `
      <div class="memory-card">
        <div class="memory-card-header"><span class="memory-round-badge">第 ${entry.round ?? '—'} 轮</span><button class="btn btn-ghost btn-small archive-reindex" data-i="${i}">重建索引</button></div>
        <input class="form-input archive-scene-time" data-i="${i}" value="${escapeHtml(entry.index?.sceneTime || '')}" placeholder="剧情日期时间，如2026年11月19日 15:30" style="margin-bottom:6px;">
        <input class="form-input archive-title" data-i="${i}" value="${escapeHtml(entry.index?.title || '')}" placeholder="索引标题" style="margin-bottom:6px;">
        <textarea class="form-textarea archive-summary" data-i="${i}" rows="2" placeholder="索引摘要">${escapeHtml(entry.index?.summary || '')}</textarea>
        <input class="form-input archive-keywords" data-i="${i}" value="${escapeHtml((entry.index?.keywords || []).join('、'))}" placeholder="关键词，顿号分隔" style="margin-top:6px;">
        <input class="form-input archive-aliases" data-i="${i}" value="${escapeHtml((entry.index?.aliases || []).join('、'))}" placeholder="其他说法/语义别名" style="margin-top:6px;">
        <details class="archive-original" data-i="${i}" style="margin-top:8px;"><summary style="cursor:pointer;color:#aaa;">查看本轮详细原文</summary><pre style="white-space:pre-wrap;word-break:break-word;font-size:12px;color:#bbb;margin-top:8px;"></pre></details>
      </div>`).join('');
    const pagination = archive.length > ARCHIVE_PAGE_SIZE ? `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0;">
        <button class="btn btn-ghost btn-small" id="archive-prev" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        <span style="font-size:12px;color:#aaa;">第</span>
        <input type="number" class="form-input" id="archive-page" min="1" max="${totalPages}" value="${page}" style="width:64px;">
        <span style="font-size:12px;color:#aaa;">/ ${totalPages} 页，每页 ${ARCHIVE_PAGE_SIZE} 张</span>
        <button class="btn btn-ghost btn-small" id="archive-next" ${page >= totalPages ? 'disabled' : ''}>下一页</button>
      </div>` : '';
    contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">对话索引（${archive.length}）</div>
        <div class="memory-section-hint" style="font-size:12px;color:#888;margin:2px 0 10px;">原文永久保留；这里只编辑用于查找它的目录。最新轮次优先，每页 ${ARCHIVE_PAGE_SIZE} 张；详细原文仅在展开时读取。索引可以手改或按原文重建。</div>
        <button class="btn btn-ghost btn-small" id="archive-catchup" style="margin-bottom:10px;">整理所有待入库轮次</button>
        <button class="btn btn-ghost btn-small" id="archive-fill-times" style="margin:0 0 10px 6px;">本地补齐旧索引时间</button>
        ${pagination}
        <div class="memory-list">${cards || '<div class="memory-empty">暂无已入库轮次</div>'}</div>
      </div>`;
    for (const [selector, key] of [['.archive-scene-time', 'sceneTime'], ['.archive-title', 'title'], ['.archive-summary', 'summary']]) {
      contentEl.querySelectorAll(selector).forEach((el) => el.addEventListener('change', () => { (archive[el.dataset.i].index ||= {})[key] = el.value.trim(); onChange(); }));
    }
    for (const [selector, key] of [['.archive-keywords', 'keywords'], ['.archive-aliases', 'aliases']]) {
      contentEl.querySelectorAll(selector).forEach((el) => el.addEventListener('change', () => { (archive[el.dataset.i].index ||= {})[key] = el.value.split(/[,，;；、]/).map((s) => s.trim()).filter(Boolean); onChange(); }));
    }
    contentEl.querySelectorAll('.archive-original').forEach((el) => el.addEventListener('toggle', () => {
      const pre = el.querySelector('pre');
      if (!el.open) { pre.textContent = ''; return; }
      const raw = readArchivedTurn(chat.messages, archive[el.dataset.i]);
      pre.textContent = raw ? `用户：${raw.userText}\n\nAI：${raw.assistantText}` : '原消息已删除或当前分支不包含此轮';
    }));
    const goToPage = (nextPage) => {
      options.onArchivePage?.(getArchivePage(archive, nextPage).page);
      rerender();
    };
    contentEl.querySelector('#archive-prev')?.addEventListener('click', () => goToPage(page - 1));
    contentEl.querySelector('#archive-next')?.addEventListener('click', () => goToPage(page + 1));
    contentEl.querySelector('#archive-page')?.addEventListener('change', (e) => goToPage(e.target.value));
    contentEl.querySelectorAll('.archive-reindex').forEach((el) => el.addEventListener('click', async () => {
      const entry = archive[el.dataset.i];
      const key = `reindex-${entry.turnId || el.dataset.i}`;
      const origText = el.textContent;
      el.disabled = true;
      el.textContent = '重建中…';
      onStatus(`正在重建第 ${entry.round ?? '—'} 轮索引…`, 'info', { key });
      try {
        const raw = readArchivedTurn(chat.messages, entry);
        if (!raw) throw new Error('原消息已删除，无法重建索引');
        const result = await processRoundForMemory(raw.round, {
          currentState: state,
          supplement: chat.memory.supplement || '',
          greeting: entry.includeGreeting ? getLeadingGreeting(chat.messages) : ''
        });
        entry.index = result.entry.index;
        entry.revision = result.entry.revision;
        onChange();
        rerender();
        onStatus(`第 ${entry.round ?? '—'} 轮索引重建完成`, 'success', { key });
      } catch (err) {
        onStatus(`第 ${entry.round ?? '—'} 轮索引重建失败：${err.message}`, 'error', { key });
        el.disabled = false;
        el.textContent = origText;
      }
    }));
    contentEl.querySelector('#archive-fill-times').addEventListener('click', () => {
      const filled = fillMissingIndexSceneTimes(archive, chat.messages);
      if (filled) { onChange(); rerender(); }
      onStatus(filled ? `已从原文补齐 ${filled} 条索引时间` : '没有可从原文补齐的缺失时间', filled ? 'success' : 'info', { key: 'memory-archive' });
    });
    contentEl.querySelector('#archive-catchup').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '整理中…';
      onStatus('正在检查并整理待整理轮次…', 'info', { key: 'memory-archive' });
      try {
        chat.memory.state = state;
        chat.memory.archive = archive;
        const processed = await catchUpMemoryArchive(chat, character, getAllRounds(chat.messages).filter((r) => !r.user.meta), {
          greeting: getLeadingGreeting(chat.messages),
          onStatus
        });
        if (!processed) {
          onStatus('当前没有待整理的轮次', 'success', { key: 'memory-archive', duration: 2500 });
        }
        onData(chat.memory.state, chat.memory.archive, chat.memory.recallLog, chat.memory.longTermSummaries);
        rerender();
      } catch (err) {
        onStatus('整理失败：' + err.message, 'error', { key: 'memory-archive' });
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  }

  function renderLongTerm() {
    const cards = longTerm.map((item, index) => ({ item, index })).reverse().map(({ item, index: i }) => {
      const current = isLongTermSummaryCurrent(item, { archive });
      const sourceLines = (item.sourceTurnIds || []).map((id) => {
        const entry = archive.find((a) => a.turnId === id);
        return entry ? `第${entry.round ?? '—'}轮「${entry.index?.title || '未命名'}」 ${entry.index?.sceneTime || '时间未记录'}` : `${id}（来源已删除）`;
      }).join('\n');
      return `<div class="memory-card">
        <div class="memory-card-header"><span class="memory-round-badge">第 ${item.sourceRounds?.[0] ?? '—'}～${item.sourceRounds?.at(-1) ?? '—'} 轮</span><button class="btn btn-ghost btn-small long-rebuild" data-i="${i}">重建</button><button class="btn btn-danger btn-small long-delete" data-i="${i}">删除</button></div>
        <div style="font-size:12px;color:${current ? '#888' : '#d99'};margin:4px 0 6px;">${current ? '来源版本有效' : '已失效：来源被编辑、删除或索引待重建；本条暂停常驻'}</div>
        <input class="form-input long-title" data-i="${i}" value="${escapeHtml(item.title || '')}" placeholder="长期记忆标题" style="margin-bottom:6px;">
        <textarea class="form-textarea long-content" data-i="${i}" rows="5" placeholder="长期记忆正文">${escapeHtml(item.content || '')}</textarea>
        <div style="font-size:12px;color:#999;margin-top:6px;">剧情时间：${escapeHtml([item.startSceneTime, item.endSceneTime].filter(Boolean).join(' 至 ') || '未记录')}</div>
        <details style="margin-top:8px;"><summary style="cursor:pointer;color:#aaa;">查看来源（${item.sourceTurnIds?.length || 0}轮）</summary><pre style="white-space:pre-wrap;word-break:break-word;font-size:12px;color:#bbb;margin-top:8px;">${escapeHtml(sourceLines)}</pre></details>
      </div>`;
    }).join('');
    contentEl.innerHTML = `<div class="memory-section">
      <div class="memory-section-title">长期记忆（${longTerm.length}）</div>
      <div class="memory-section-hint" style="font-size:12px;color:#888;margin:2px 0 10px;">每 ${LONG_TERM_GROUP_SIZE} 张连续索引压缩为一条，只做一级压缩；最近 ${LONG_TERM_RESIDENT_LIMIT} 条常驻。原索引和原文始终保留。手动编辑内容不会触发重建，来源原文变化才会失效。</div>
      <button class="btn btn-ghost btn-small" id="long-catchup" style="margin-bottom:10px;">整理全部长期记忆</button>
      <div class="memory-list">${cards || '<div class="memory-empty">暂无长期记忆；攒满10张有效索引后后台自动生成</div>'}</div>
    </div>`;
    contentEl.querySelectorAll('.long-title').forEach((el) => el.addEventListener('change', () => {
      longTerm[el.dataset.i].title = el.value.trim();
      longTerm[el.dataset.i].updatedAt = new Date().toISOString();
      onChange();
    }));
    contentEl.querySelectorAll('.long-content').forEach((el) => el.addEventListener('change', () => {
      longTerm[el.dataset.i].content = el.value.trim();
      longTerm[el.dataset.i].updatedAt = new Date().toISOString();
      onChange();
    }));
    contentEl.querySelectorAll('.long-delete').forEach((el) => el.addEventListener('click', () => {
      longTerm.splice(Number(el.dataset.i), 1);
      onChange();
      rerender();
    }));
    contentEl.querySelectorAll('.long-rebuild').forEach((el) => el.addEventListener('click', async () => {
      const origText = el.textContent;
      el.disabled = true;
      el.textContent = '重建中…';
      onStatus('正在重建长期记忆…', 'info', { key: 'memory-long' });
      try {
        chat.memory.archive = archive;
        chat.memory.longTermSummaries = longTerm;
        await rebuildLongTermMemory(chat, longTerm[Number(el.dataset.i)].id, { onStatus });
        onData(state, archive, recallLog, chat.memory.longTermSummaries);
        rerender();
      } catch (err) {
        onStatus('长期记忆重建失败：' + err.message, 'error', { key: 'memory-long' });
        el.disabled = false;
        el.textContent = origText;
      }
    }));
    contentEl.querySelector('#long-catchup').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '整理中…';
      onStatus('正在检查并整理长期记忆…', 'info', { key: 'memory-long' });
      try {
        chat.memory.archive = archive;
        chat.memory.longTermSummaries = longTerm;
        const generated = await catchUpLongTermMemories(chat, { onStatus });
        if (!generated) {
          onStatus('当前没有待压缩的长期记忆', 'success', { key: 'memory-long', duration: 2500 });
        }
        onData(state, archive, recallLog, chat.memory.longTermSummaries);
        rerender();
      } catch (err) {
        onStatus('长期记忆整理失败：' + err.message, 'error', { key: 'memory-long' });
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  }

  function renderRecalls() {
    const rows = [...recallLog].reverse().map((log) => {
      const titles = log.turnIds.map((id) => {
        const entry = archive.find((a) => a.turnId === id);
        return entry ? `第${entry.round ?? '—'}轮「${entry.index?.title || ''}」` : id;
      }).join('、');
      const selectedActions = String(log.actionContext || '').match(/^第\d+条：.+$/gm) || [];
      const translatedInput = selectedActions.map((line) => line.replace(/^第\d+条：/, '')).join('；');
      const supplement = selectedActions.length ? extractActionOptionSupplement(log.userText) : '';
      const inputText = translatedInput
        ? translatedInput + (supplement ? `；补充：${supplement}` : '')
        : String(log.userText || '');
      return `<div class="memory-card"><div style="font-size:12px;color:#888;">${escapeHtml(log.createdAt || '')}</div><div style="margin-top:4px;">输入：${escapeHtml(inputText)}</div><div style="margin-top:4px;color:#c9bda9;">命中：${escapeHtml(titles || '无')}</div>${log.reasons?.length ? `<div style="margin-top:4px;color:#999;">${escapeHtml(log.reasons.join('；'))}</div>` : ''}</div>`;
    }).join('');
    contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">召回记录</div>
        <div class="memory-section-hint" style="font-size:12px;color:#888;margin:2px 0 10px;">记录副 API 每轮选中了哪些历史原文。可在下面输入一句话测试当前索引会召回什么。</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;"><input class="form-input" id="recall-test-input" placeholder="输入测试内容" style="flex:1;min-width:180px;"><button class="btn btn-primary btn-small" id="recall-test-btn">测试召回</button><button class="btn btn-danger btn-small" id="recall-clear">清空记录</button></div>
        <div id="recall-test-result" style="margin:10px 0;"></div>
        <div class="memory-list">${rows || '<div class="memory-empty">暂无召回记录</div>'}</div>
      </div>`;
    contentEl.querySelector('#recall-clear').addEventListener('click', () => { recallLog.splice(0); onChange(); rerender(); });
    contentEl.querySelector('#recall-test-btn').addEventListener('click', async (e) => {
      const input = contentEl.querySelector('#recall-test-input').value.trim();
      if (!input) return;
      const btn = e.currentTarget;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '测试中…';
      onStatus('正在测试历史召回…', 'info', { key: 'recall' });
      try {
        const result = await selectMemoryRecalls({ archive, state, recallLog: [] }, { userMessage: input, currentState: state });
        contentEl.querySelector('#recall-test-result').innerHTML = result.recalls.length
          ? result.recalls.map((r) => `<div class="memory-card">第${r.entry.round ?? '—'}轮「${escapeHtml(r.entry.index?.title || '')}」<br><span style="color:#999;">${escapeHtml(r.reason)}</span></div>`).join('')
          : '<div class="memory-empty">没有相关历史</div>';
        onStatus(result.recalls.length ? `召回测试完成：命中 ${result.recalls.length} 轮` : '召回测试完成：未命中相关历史', 'success', { key: 'recall' });
      } catch (err) {
        onStatus('召回测试失败：' + err.message, 'error', { key: 'recall' });
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  }

  if (tab === 'state') renderState();
  else if (tab === 'archive') renderArchive();
  else if (tab === 'longTerm') renderLongTerm();
  else renderRecalls();
}
