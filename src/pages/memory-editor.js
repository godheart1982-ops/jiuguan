// 记忆编辑器：🧠 全屏弹窗；当前状态/对话索引/长期记忆/召回记录 + 生图/补充辅助页签。
// 自包含模块——自己建遮罩、绑事件、保存，输入仅 (chat, character, onUpdate)，与聊天页状态零耦合。
// migrateMemory 也住在这里：它既被编辑器调用，也被聊天页打开旧对话时做结构迁移。
import { getConfig, saveCharacter, saveChat, saveAnchorRefImage, deleteAnchorRefImage, getGeneratedImageDataUrl } from '../services/storage.js';
import { icon } from '../utils/icons.js';
import { anchorTextOf, anchorImgOf, extractNamedAppearanceAnchor } from '../services/image-gen.js';
import { migrateChat } from '../services/migrations.js';
import { countTokens } from '../utils/tokenizer.js';
import { openBigTextEditor } from '../utils/big-editor.js';
import { renderMemoryArchivePanel } from './memory-archive-panel.js';
import { createMemoryStatus } from './chat/chat-memory-ui.js';
import { emptyMemoryState, formatCurrentMemoryState, formatRecentMemoryIndexes, syncMemoryProfiles, sceneTimeFromText } from '../services/memory-engine.js';
import { formatLongTermMemories } from '../services/memory-long-term.js';
import { mergeMemoryEditorSnapshots } from '../services/memory-editor-merge.js';
import {
  ensureWorldSimState, selectOffscreenCharacters, runWorldSimulation,
  WORLD_SIM_EFFORT_OPTIONS, WORLD_SIM_MAX_NPCS
} from '../services/world-sim.js';
import {
  ensurePromoteIgnored, scanPromoteCandidatesForChat, applyPromotedDraftToTarget,
  PROMOTE_DEFAULT_THRESHOLD
} from '../services/entity-promote.js';

const WORLD_SIM_HOOK_LABELS = {
  message: '消息/私信',
  call: '来电',
  moment: '动态/朋友圈',
  visit: '上门/到访'
};

// 参考图上传前压缩：最长边 ≤1536px 转 jpeg（兼顾四视图多角度人脸清晰度与体积）
function resizeImageDataUrl(dataUrl, maxDim = 1536) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      if (scale >= 1) return resolve(dataUrl);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

export function migrateMemory(chat) {
  // 实现已集中到 migrations.js（与 storage.normalizeChatMemory 同源，逻辑不再重复）
  migrateChat(chat);
}

export async function openMemoryEditor(chat, character, onUpdate) {
  // 移除已存在的编辑器
  const existing = document.querySelector('.memory-editor-overlay');
  if (existing) existing.remove();

  // 确保 memory 具备原文档案、状态账本和召回记录结构
  migrateMemory(chat);

  // 混合记忆本地副本：状态账本 / 轮次索引 / 一级长期摘要 / 召回记录
  let stateEdit = JSON.parse(JSON.stringify(chat.memory.state || emptyMemoryState()));
  let archiveEdit = JSON.parse(JSON.stringify(chat.memory.archive || []));
  let longTermSummariesEdit = JSON.parse(JSON.stringify(chat.memory.longTermSummaries || []));
  let archivePage = 1;
  let recallLogEdit = JSON.parse(JSON.stringify(chat.memory.recallLog || []));
  let worldSimEdit = JSON.parse(JSON.stringify(ensureWorldSimState(chat.memory)));
  let promoteIgnoredEdit = JSON.parse(JSON.stringify(ensurePromoteIgnored(chat.memory)));
  const memoryEditorBase = JSON.parse(JSON.stringify({
    state: chat.memory.state || emptyMemoryState(),
    archive: chat.memory.archive || [],
    longTermSummaries: chat.memory.longTermSummaries || [],
    recallLog: chat.memory.recallLog || [],
    worldSim: worldSimEdit,
    promoteIgnored: promoteIgnoredEdit
  }));
  // 免费生图记忆（本地副本，保存时写回 chat.seedArchive；{角色名: {seed, anchor}} 形态）
  let seedArchiveEdit = Object.fromEntries(
    Object.entries(chat.seedArchive || {}).map(([k, v]) => [k, (v && typeof v === 'object')
      ? { seed: Number.isFinite(v.seed) ? v.seed : 0, anchor: typeof v.anchor === 'string' ? v.anchor : '' }
      : { seed: v, anchor: '' }])
  );
  // 生图外貌身材锚点档案（本地副本，保存时写回 chat.appearanceAnchors；{角色名: {text, img}} 形态，
  // img = 参考图存储相对路径；migrateChat 已把旧字符串形态升级为对象，这里再做一层防御）
  let appearanceAnchorsEdit = Object.fromEntries(
    Object.entries(chat.appearanceAnchors || {}).map(([k, v]) => [k, {
      text: anchorTextOf(v),
      img: anchorImgOf(v)
    }])
  );
  // 对话补充设定（本地副本，保存时写回 chat.memory.supplement；常驻注入 system，仅本对话生效）
  let supplementEdit = String((chat.memory && chat.memory.supplement) || '');
  // 手动账本自检临时状态（仅在编辑器打开期间保留，支持切页签不丢自检清单）
  const auditState = { effort: 'high', running: false, result: null, checked: [] };
  // 高频新 NPC / 新地点升格建卡临时状态
  const promoteState = {
    open: false,
    threshold: PROMOTE_DEFAULT_THRESHOLD,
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
  // 活世界模拟手动推演临时状态
  const worldSimUi = { effort: 'none', running: false };
  getConfig().then((cfg) => {
    const savedEffort = cfg?.behavior?.worldSimEffort;
    if (savedEffort && WORLD_SIM_EFFORT_OPTIONS.some((o) => o.value === savedEffort)) {
      worldSimUi.effort = savedEffort;
      const sel = overlay.querySelector('#worldsim-effort');
      if (sel && !worldSimUi.running) sel.value = savedEffort;
    }
  }).catch(() => {});
  // 主记忆页签：state 当前状态 / archive 对话索引 / recalls 召回记录；其余为既有辅助页签 + worldSim 场外
  let activeTab = 'state';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay memory-editor-overlay';
  overlay.innerHTML = `
    <div class="modal memory-editor-modal">
      <div class="modal-header">
        <h2>编辑记忆</h2>
        <button class="btn btn-ghost btn-icon" id="btn-close-memory">${icon('x', { size: 16 })}</button>
      </div>
      <div class="modal-body memory-editor-body">
        <div class="memory-sys-controls">
          <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; margin: 0;">
            <input type="checkbox" id="mem-enabled-toggle" ${character.memoryEnabled !== false ? 'checked' : ''}>
            <span>启用记忆系统</span>
          </label>
          <label id="mem-raw-window-label" style="display: flex; align-items: center; gap: 8px; margin: 0; ${character.memoryEnabled !== false ? 'opacity: 0.5;' : ''}">
            <span>携带最近</span>
            <input type="number" class="form-input" id="mem-raw-window" style="width: 64px;" min="0" max="50" value="${character.memoryEnabled !== false ? 1 : (Number.isFinite(Number(character.rawWindowTurns)) ? Math.max(0, Math.min(50, Math.trunc(Number(character.rawWindowTurns)))) : 3)}" ${character.memoryEnabled !== false ? 'disabled' : ''}>
            <span>轮对话</span>
          </label>
          <span class="memory-sys-hint">开启时：动态原文窗口 + 当前状态 + 当前短期组全部索引 + 最近10条长期记忆 + 远史召回；关闭后按设定轮数携带原文</span>
        </div>
        <div class="memory-tabs">
          <div class="memory-tabs-row">
            <button class="btn btn-primary btn-small memory-tab-btn" id="tab-short" data-tab="state">当前状态</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-long" data-tab="archive">对话索引</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-longterm" data-tab="longTerm">长期记忆</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-facts" data-tab="recalls">召回记录</button>
          </div>
          <div class="memory-tabs-row">
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-worldsim" data-tab="worldSim">场外</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-seeds" data-tab="seeds">免费生图记忆</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-anchors" data-tab="anchors">外貌锚点</button>
            <button class="btn btn-ghost btn-small memory-tab-btn" id="tab-supplement" data-tab="supplement">补充设定</button>
          </div>
        </div>
        <div class="memory-status-stack hidden" id="memory-editor-status"></div>
        <div class="memory-tab-content" id="memory-content">
          <!-- 动态内容 -->
        </div>
      </div>
      <div class="modal-footer">
        <div class="char-counter" id="memory-counter">0 tokens</div>
        <button class="btn btn-ghost" id="btn-cancel-memory">取消</button>
        <button class="btn btn-primary" id="btn-save-memory">保存</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const contentEl = document.getElementById('memory-content');
  const counterEl = document.getElementById('memory-counter');
  const { showMemoryStatus: showEditorStatus } = createMemoryStatus(overlay.querySelector('#memory-editor-status'));

  // 角色卡级：记忆开关 + 携带轮数（仅当前卡生效，立即存到 character）
  const memToggle = document.getElementById('mem-enabled-toggle');
  const memRawInput = document.getElementById('mem-raw-window');
  const memRawLabel = document.getElementById('mem-raw-window-label');
  const syncMemoryControls = () => {
    const on = memToggle.checked;
    memRawInput.disabled = on;
    memRawInput.value = on ? '1' : String(Number.isFinite(Number(character.rawWindowTurns))
      ? Math.max(0, Math.min(50, Math.trunc(Number(character.rawWindowTurns)))) : 3);
    if (memRawLabel) memRawLabel.style.opacity = on ? '0.5' : '1';
  };
  memToggle.addEventListener('change', async () => {
    character.memoryEnabled = memToggle.checked;
    await saveCharacter(character);
    syncMemoryControls();
    renderContent();
  });
  memRawInput.addEventListener('change', async () => {
    let v = parseInt(memRawInput.value, 10);
    if (isNaN(v)) v = 3;
    v = Math.max(0, Math.min(50, v));
    memRawInput.value = String(v);
    character.rawWindowTurns = v;
    await saveCharacter(character);
  });
  syncMemoryControls();

  let counterTimer = null;
  function updateCounter(immediate = false) {
    if (counterTimer) clearTimeout(counterTimer);
    const update = () => {
      counterTimer = null;
      const memoryEdit = { archive: archiveEdit, longTermSummaries: longTermSummariesEdit };
      const latestAssistant = Array.isArray(chat && chat.messages)
        ? [...chat.messages].reverse().find((m) => m && m.role === 'assistant')
        : null;
      const latestSceneTime = sceneTimeFromText(latestAssistant && latestAssistant.content);
      const residentText = [
        formatCurrentMemoryState({ state: stateEdit, archive: archiveEdit }, { currentSceneTime: latestSceneTime }),
        formatRecentMemoryIndexes(memoryEdit),
        formatLongTermMemories(memoryEdit),
        supplementEdit.trim()
      ].filter(Boolean).join('\n\n');
      const indexText = JSON.stringify(archiveEdit.map((entry) => ({
        turnId: entry.turnId,
        round: entry.round,
        ...(entry.index || {})
      })));
      const residentTokens = countTokens(residentText);
      const indexTokens = countTokens(indexText);
      counterEl.textContent = `常驻约 ${residentTokens}｜索引库约 ${indexTokens} tokens`;
      counterEl.title = '常驻=当前实际注入状态（已扣除休眠NPC展开字段、远期/过期静默约定、已完结事件与离线秘密）+连续索引+最近10条长期记忆+补充；不统计聊天详细原文、状态快照或召回记录';
    };
    if (immediate) update();
    else counterTimer = setTimeout(update, 300);
  }

  function syncTabButtons() {
    const defs = [
      ['tab-short', 'state', `状态（${stateEdit.characters.length}）`],
      ['tab-long', 'archive', `索引（${archiveEdit.length}）`],
      ['tab-longterm', 'longTerm', `长期（${longTermSummariesEdit.length}）`],
      ['tab-facts', 'recalls', `召回（${recallLogEdit.length}）`],
      ['tab-worldsim', 'worldSim', `场外（${worldSimEdit.log.length}）`],
      ['tab-seeds', 'seeds', `免费生图（${Object.keys(seedArchiveEdit).length}）`],
      ['tab-anchors', 'anchors', `锚点（${Object.keys(appearanceAnchorsEdit).length}）`],
      ['tab-supplement', 'supplement', `补充（${supplementEdit.trim().length}字）`]
    ];
    for (const [id, tab, label] of defs) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.textContent = label;
      btn.className = 'btn btn-small memory-tab-btn ' + (activeTab === tab ? 'btn-primary' : 'btn-ghost');
    }
  }

  function syncPromoteToggleBadge() {
    const btn = overlay.querySelector('#state-promote-toggle');
    if (!btn) return;
    const total = Number(promoteState.candidates?.totalCount) || 0;
    btn.classList.toggle('is-open', Boolean(promoteState.open));
    btn.innerHTML = total > 0
      ? `升格建卡<span class="promote-badge">${total}</span>`
      : '升格建卡';
  }

  async function refreshPromoteCandidates(shouldRerender = false) {
    const result = await scanPromoteCandidatesForChat({
      chat,
      state: stateEdit,
      archive: archiveEdit,
      character,
      ignored: promoteIgnoredEdit,
      threshold: promoteState.threshold
    });
    promoteState.candidates = result;
    if (shouldRerender && activeTab === 'state' && promoteState.open) {
      renderContent();
    } else {
      syncPromoteToggleBadge();
    }
    return result;
  }

  async function handleIgnorePromote(kind, name, restore = false) {
    const key = kind === 'location' ? 'locations' : 'characters';
    const targetName = String(name || '').trim();
    if (!targetName) return;
    const list = Array.isArray(promoteIgnoredEdit[key]) ? promoteIgnoredEdit[key] : [];
    const low = targetName.toLowerCase();
    if (restore) {
      promoteIgnoredEdit[key] = list.filter((item) => String(item).toLowerCase() !== low);
    } else if (!list.some((item) => String(item).toLowerCase() === low)) {
      promoteIgnoredEdit[key] = [...list, targetName];
    }
    chat.memory.promoteIgnored = JSON.parse(JSON.stringify(promoteIgnoredEdit));
    ensurePromoteIgnored(chat.memory);
    memoryEditorBase.promoteIgnored = JSON.parse(JSON.stringify(promoteIgnoredEdit));
    await saveChat(chat);
    await refreshPromoteCandidates(true);
    showEditorStatus(
      restore ? `已恢复「${targetName}」的候选提示` : `已忽略「${targetName}」，不再提示升格`,
      'info',
      { key: 'entity-promote', duration: 2500 }
    );
  }

  async function handleCommitPromotedDraft({ target, draft, addToOffscreenRoles }) {
    const applied = applyPromotedDraftToTarget({
      target,
      draft,
      character,
      supplementText: supplementEdit,
      addToOffscreenRoles
    });
    if (applied.mutatedCharacter) {
      await saveCharacter(character);
    }
    if (applied.mutatedSupplement) {
      supplementEdit = applied.nextSupplement;
      chat.memory.supplement = supplementEdit.trim();
      await saveChat(chat);
      const suppBtn = document.getElementById('tab-supplement');
      if (suppBtn) suppBtn.textContent = `补充（${supplementEdit.trim().length}字）`;
      updateCounter();
    }
    if (onUpdate) onUpdate();
    promoteState.draft = null;
    promoteState.addToOffscreenRoles = false;
    await refreshPromoteCandidates(false);
    const destLabel = target === 'characterModule'
      ? `角色卡配角模块${applied.addedOffscreen ? '（已加入不在场重要 NPC 名单）' : ''}`
      : (target === 'supplement'
        ? '本对话补充设定'
        : `本卡专属世界书${applied.updated ? '（已更新同名条目）' : '（防递归 · 0 常驻 token）'}`);
    showEditorStatus(`已将「${applied.title}」收录到${destLabel}`, 'success', { key: 'entity-promote' });
    renderContent();
  }

  function renderContent() {
    syncTabButtons();
    if (['state', 'archive', 'longTerm', 'recalls'].includes(activeTab)) {
      renderMemoryArchivePanel({
        tab: activeTab,
        state: stateEdit,
        archive: archiveEdit,
        longTerm: longTermSummariesEdit,
        supplement: supplementEdit,
        auditState,
        promoteState,
        promoteIgnored: promoteIgnoredEdit,
        onRefreshPromote: refreshPromoteCandidates,
        onIgnorePromote: handleIgnorePromote,
        onCommitPromotedDraft: handleCommitPromotedDraft,
        archivePage,
        onArchivePage: (page) => { archivePage = page; },
        recallLog: recallLogEdit,
        contentEl,
        chat,
        character,
        onStatus: showEditorStatus,
        onChange: updateCounter,
        onData: (state, archive, logs, longTerm) => {
          stateEdit = JSON.parse(JSON.stringify(state));
          archiveEdit = JSON.parse(JSON.stringify(archive));
          recallLogEdit = JSON.parse(JSON.stringify(logs || []));
          longTermSummariesEdit = JSON.parse(JSON.stringify(longTerm || []));
        },
        rerender: renderContent
      });
      updateCounter();
      return;
    }

    if (activeTab === 'worldSim') {
      const targets = selectOffscreenCharacters(stateEdit, character, WORLD_SIM_MAX_NPCS);
      const latestAssistant = Array.isArray(chat && chat.messages)
        ? [...chat.messages].reverse().find((m) => m && m.role === 'assistant' && !m.meta)
        : null;
      const currentSceneTime = sceneTimeFromText(latestAssistant && latestAssistant.content) || worldSimEdit.lastSceneTime || '';
      const effortOptions = WORLD_SIM_EFFORT_OPTIONS.map((opt) =>
        `<option value="${escapeHtml(opt.value)}" ${worldSimUi.effort === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
      ).join('');
      const hookCards = worldSimEdit.pendingHooks.map((h, idx) => {
        const kindLabel = WORLD_SIM_HOOK_LABELS[h.kind] || '外部接触';
        return `
        <div class="worldsim-hook-card">
          <div class="worldsim-hook-head">
            <span class="worldsim-badge">${escapeHtml(kindLabel)}</span>
            <strong class="worldsim-actor">${escapeHtml(h.actor || '')}</strong>
            ${h.sceneTime ? `<span class="worldsim-meta">${escapeHtml(h.sceneTime)}</span>` : ''}
            <button type="button" class="btn btn-danger btn-small btn-remove-worldsim-hook" data-idx="${idx}">移除</button>
          </div>
          <div class="worldsim-text">${escapeHtml(h.text || '')}</div>
        </div>`;
      }).join('');
      const logCards = [...worldSimEdit.log].reverse().map((entry) => {
        const timeStr = entry.sceneTime || entry.prevSceneTime || '未记录时间';
        const tag = entry.manual ? '手动推演' : (entry.elapsedLabel || '自动推演');
        const updHtml = (Array.isArray(entry.updates) ? entry.updates : []).map((u) => {
          const extras = [
            u.mood ? `情绪：${u.mood}` : '',
            u.goal ? `目标：${u.goal}` : '',
            u.plans ? `计划：${u.plans}` : ''
          ].filter(Boolean).join(' · ');
          return `<div class="worldsim-detail-line"><strong>${escapeHtml(u.name)}</strong>：${escapeHtml(u.offscreen || '')}${extras ? ` <span class="worldsim-meta">（${escapeHtml(extras)}）</span>` : ''}</div>`;
        }).join('');
        const evHtml = (Array.isArray(entry.eventUpdates) ? entry.eventUpdates : []).map((ev) =>
          `<div class="worldsim-detail-line"><span class="worldsim-badge worldsim-badge-event">事件</span> ${escapeHtml(ev.text)}${ev.stage ? ` → ${escapeHtml(ev.stage)}` : ''}</div>`
        ).join('');
        const intelHtml = (Array.isArray(entry.newIntel) ? entry.newIntel : []).map((it) =>
          `<div class="worldsim-detail-line"><span class="worldsim-badge worldsim-badge-intel">私密</span> ${escapeHtml(it.text)} <span class="worldsim-meta">（仅知情：${escapeHtml((it.knownBy || []).join('、'))}）</span></div>`
        ).join('');
        const milestoneHtml = entry.milestone && entry.milestone.text
          ? `<div class="worldsim-detail-line"><span class="worldsim-badge worldsim-badge-intel">大事记</span> ${escapeHtml(entry.milestone.text)} <span class="worldsim-meta">（仅知情：${escapeHtml((entry.milestone.knownBy || []).join('、'))}）</span></div>`
          : '';
        const hookHtml = entry.incomingHook
          ? `<div class="worldsim-detail-line"><span class="worldsim-badge">钩子</span> ${escapeHtml(entry.incomingHook.actor)}（${escapeHtml(WORLD_SIM_HOOK_LABELS[entry.incomingHook.kind] || '外部接触')}）：${escapeHtml(entry.incomingHook.text)}</div>`
          : '';
        return `
        <div class="worldsim-log-card">
          <div class="worldsim-log-head">
            <span class="worldsim-badge worldsim-badge-tag">${escapeHtml(tag)}</span>
            <span class="worldsim-meta">${escapeHtml(timeStr)}</span>
          </div>
          <div class="worldsim-summary">${escapeHtml(entry.summary || '场外世界推进')}</div>
          ${updHtml || evHtml || intelHtml || milestoneHtml || hookHtml ? `<div class="worldsim-detail-list">${updHtml}${evHtml}${intelHtml}${milestoneHtml}${hookHtml}</div>` : ''}
        </div>`;
      }).join('');
      const chronicleList = Array.isArray(worldSimEdit.chronicle) ? worldSimEdit.chronicle : [];
      const chronicleCards = [...chronicleList].reverse().map((item, revIdx) => {
        const idx = chronicleList.length - 1 - revIdx;
        const actors = Array.isArray(item.actors) && item.actors.length ? item.actors.join('、') : '—';
        const knownBy = Array.isArray(item.knownBy) && item.knownBy.length ? item.knownBy.join('、') : '暂无';
        return `
        <div class="worldsim-log-card">
          <div class="worldsim-hook-head">
            <span class="worldsim-badge worldsim-badge-event">大事记</span>
            <span class="worldsim-meta">${escapeHtml(item.sceneTime || '时间未记录')}${Number.isFinite(item.round) ? ` · 第 ${item.round} 轮` : ''}</span>
            <button type="button" class="btn btn-danger btn-small btn-remove-worldsim-chronicle" data-idx="${idx}" style="margin-left:auto;">移除</button>
          </div>
          <div class="worldsim-text">${escapeHtml(item.text || '')}</div>
          <div class="worldsim-meta" style="margin-top:4px;">涉事：${escapeHtml(actors)} · 仅知情：${escapeHtml(knownBy)}</div>
        </div>`;
      }).join('');

      contentEl.innerHTML = `
      <div class="memory-section">
        <div class="worldsim-bar">
          <div class="worldsim-hint" id="worldsim-hint">
            基准时间：${escapeHtml(worldSimEdit.lastSceneTime || '未记录')} · 候选不在场 NPC：${targets.length} 位${targets.length ? `（${escapeHtml(targets.map((c) => c.name).join('、'))}）` : ''}${worldSimEdit.lastCheck ? `<br><span class="worldsim-meta">上次检测：${escapeHtml(worldSimEdit.lastCheck)}</span>` : ''}
          </div>
          <select class="form-input worldsim-effort-select" id="worldsim-effort" ${worldSimUi.running ? 'disabled' : ''}>${effortOptions}</select>
          <button type="button" class="btn btn-primary btn-small" id="btn-run-worldsim" ${worldSimUi.running || !targets.length ? 'disabled' : ''}>${worldSimUi.running ? '推演中…' : '手动推演一次'}</button>
        </div>
        <div class="worldsim-section-head">
          <div class="memory-section-title">待触发外部接触钩子（${worldSimEdit.pendingHooks.length}）</div>
          <span class="worldsim-meta">下次发送后自动注入并消费，最多保留 2 条</span>
        </div>
        <div class="worldsim-list">${hookCards || '<div class="memory-empty">暂无待触发外部接触</div>'}</div>

        <div class="worldsim-section-head" style="margin-top: 16px;">
          <div>
            <div class="memory-section-title">场外大事记（${chronicleList.length}）</div>
            <div class="worldsim-god-note">按涉事人物在场或被提及时自动唤醒，平时 0 常驻 token；严格遵守知情边界</div>
          </div>
        </div>
        <div class="worldsim-list">${chronicleCards || '<div class="memory-empty">暂无场外大事记（重大转折将自动沉淀于此，且每 10 轮长期记忆压缩时也会从场外日志二次兜底）</div>'}</div>

        <div class="worldsim-section-head" style="margin-top: 16px;">
          <div>
            <div class="memory-section-title">场外动态日志（${worldSimEdit.log.length}）</div>
            <div class="worldsim-god-note">仅上帝视角，主控不知情（不计入常驻上下文 token）</div>
          </div>
          ${worldSimEdit.log.length ? '<button type="button" class="btn btn-ghost btn-small" id="btn-clear-worldsim-log">清空日志</button>' : ''}
        </div>
        <div class="worldsim-list">${logCards || '<div class="memory-empty">暂无场外推演记录（剧情跨天或同日推进 ≥3 小时后自动触发，也可点上方按钮手动推演）</div>'}</div>
      </div>`;

      const effortSel = contentEl.querySelector('#worldsim-effort');
      if (effortSel) {
        effortSel.addEventListener('change', () => {
          worldSimUi.effort = effortSel.value || 'none';
        });
      }
      const runBtn = contentEl.querySelector('#btn-run-worldsim');
      if (runBtn) {
        runBtn.addEventListener('click', async () => {
          if (worldSimUi.running) return;
          worldSimUi.running = true;
          renderContent();
          try {
            const draftMem = {
              state: JSON.parse(JSON.stringify(stateEdit)),
              worldSim: JSON.parse(JSON.stringify(worldSimEdit))
            };
            showEditorStatus('正在推演场外世界…', 'info');
            const res = await runWorldSimulation(draftMem, character, {
              prevSceneTime: worldSimEdit.lastSceneTime || currentSceneTime,
              nextSceneTime: currentSceneTime || worldSimEdit.lastSceneTime,
              elapsedLabel: '手动推演',
              reasoningEffort: worldSimUi.effort,
              round: Number.isFinite(chat?.roundCounter) ? chat.roundCounter : null,
              manual: true,
              applyToMemory: true
            });
            if (!res.ran) {
              showEditorStatus('当前没有可推演的不在场重要 NPC', 'warning');
            } else {
              stateEdit = draftMem.state;
              worldSimEdit = draftMem.worldSim;
              showEditorStatus(
                `推演完成：已更新 ${res.applied?.appliedUpdates || 0} 位 NPC 草稿${res.applied?.hookAdded ? '，新增 1 条接触钩子' : ''}。请点底部「保存」生效`,
                'success'
              );
            }
          } catch (err) {
            showEditorStatus('活世界推演失败：' + (err?.message || String(err)), 'warning');
          } finally {
            worldSimUi.running = false;
            renderContent();
          }
        });
      }
      contentEl.querySelectorAll('.btn-remove-worldsim-hook').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.idx);
          if (Number.isInteger(idx) && idx >= 0 && idx < worldSimEdit.pendingHooks.length) {
            worldSimEdit.pendingHooks.splice(idx, 1);
            renderContent();
          }
        });
      });
      contentEl.querySelectorAll('.btn-remove-worldsim-chronicle').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (!Array.isArray(worldSimEdit.chronicle)) return;
          const idx = Number(btn.dataset.idx);
          if (Number.isInteger(idx) && idx >= 0 && idx < worldSimEdit.chronicle.length) {
            worldSimEdit.chronicle.splice(idx, 1);
            renderContent();
          }
        });
      });
      const clearLogBtn = contentEl.querySelector('#btn-clear-worldsim-log');
      if (clearLogBtn) {
        clearLogBtn.addEventListener('click', () => {
          if (!confirm('确认清空场外动态日志？（不影响已写入角色的场外状态）')) return;
          worldSimEdit.log = [];
          renderContent();
        });
      }
      updateCounter();
      return;
    }

    if (activeTab === 'supplement') {
      // 对话补充设定：单文本区，常驻注入 system（与角色卡冲突以本区为准）；仅本对话生效，不动角色卡
      contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">对话补充设定（${supplementEdit.trim().length} 字）</div>
        <div class="memory-section-hint" style="font-size: 12px; color: #888; margin: 2px 0 8px;">仅当前对话生效，不影响角色卡。写临时的想法、对本卡的改动、retcon——常驻注入，每轮随 system 发给 AI；与角色卡冲突时以这里为准。它每轮都占 token，写完留意字数。</div>
        <textarea class="form-textarea" id="supplement-text" rows="12" style="font-size: 0.9rem; line-height: 1.6;" placeholder="例如：苏晴其实是主控的大学同学，两人都在装不认识；本档节奏放慢，禁止快速进入亲密戏。">${escapeHtml(supplementEdit)}</textarea>
      </div>
      `;
      const textarea = contentEl.querySelector('#supplement-text');
      textarea.addEventListener('input', () => {
        supplementEdit = textarea.value;
        // 轻量刷新页签字数，不整页重渲染（避免输入中丢焦点）
        const btn = document.getElementById('tab-supplement');
        if (btn) btn.textContent = `补充（${supplementEdit.trim().length}字）`;
        updateCounter();
      });
      updateCounter();
      return;
    }

    if (activeTab === 'seeds') {
      // 免费生图记忆：一个角色一张卡，两行——种子（基准锁定，AI 从它偏移）+ 英文外貌锚点（机械拼进 URL 锁脸）
      const seedRows = Object.entries(seedArchiveEdit).map(([name, rec]) => `
        <div class="memory-card">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="flex: 1; font-size: 0.9rem; min-width: 0; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(name)}</span>
            <input type="number" class="form-input seed-value-input" data-name="${escapeHtml(name)}" style="width: 110px;" min="1" max="99999" value="${rec.seed || ''}" placeholder="种子">
            <button class="btn btn-danger btn-small btn-delete-seed" data-name="${escapeHtml(name)}">删除</button>
          </div>
          <textarea class="form-input seed-anchor-input" data-name="${escapeHtml(name)}" rows="2" style="margin-top: 6px; font-size: 0.85rem; font-family: monospace;" placeholder="英文外貌锚点（留空则该角色下次出图时自动提取）">${escapeHtml(rec.anchor || '')}</textarea>
        </div>
      `).join('');
      contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">免费生图记忆（${Object.keys(seedArchiveEdit).length}）</div>
        <div class="memory-section-hint" style="font-size: 12px; color: #888; margin: 2px 0 8px;">仅免费模式（pollinations）使用。种子：AI 以此为基础做小偏移让构图随剧情变化，档案基准本身锁定不变；想给某个角色"换脸"，改成新数字即可。英文锚点：首次出图时副 API 从设定自动提取，App 逐字拼进生图 URL 锁住外貌；设定写了"神似某明星"会保留为 resembling {英文名}（锁脸效果最强，也可手改）；清空后下次出图自动重新提取。</div>
        <div class="memory-list">${seedRows || '<div class="memory-empty">暂无记录（AI 首次插图后自动归档）</div>'}</div>
        <div style="display: flex; gap: 8px; margin-top: 12px;">
          <input type="text" class="form-input" id="seed-new-name" placeholder="角色名" style="flex: 1;">
          <input type="number" class="form-input" id="seed-new-value" placeholder="种子(100-999)" style="width: 130px;" min="1" max="99999">
          <button class="btn btn-ghost btn-small" id="btn-add-seed">${icon('plus', { size: 14 })} 添加</button>
        </div>
      </div>
      `;

      contentEl.querySelectorAll('.seed-value-input').forEach(input => {
        input.addEventListener('change', () => {
          const v = parseInt(input.value, 10);
          if (Number.isFinite(v) && v >= 1) {
            seedArchiveEdit[input.dataset.name].seed = v;
          }
        });
      });
      // 锚点实时同步（不触发重渲染，避免输入中丢焦点）
      contentEl.querySelectorAll('.seed-anchor-input').forEach(input => {
        input.addEventListener('input', () => {
          seedArchiveEdit[input.dataset.name].anchor = input.value;
        });
      });
      contentEl.querySelectorAll('.btn-delete-seed').forEach(btn => {
        btn.addEventListener('click', () => {
          delete seedArchiveEdit[btn.dataset.name];
          renderContent();
        });
      });
      const addSeedBtn = contentEl.querySelector('#btn-add-seed');
      if (addSeedBtn) {
        addSeedBtn.addEventListener('click', () => {
          const name = (contentEl.querySelector('#seed-new-name').value || '').trim();
          const v = parseInt(contentEl.querySelector('#seed-new-value').value, 10);
          if (!name || !Number.isFinite(v) || v < 1) return;
          seedArchiveEdit[name] = { seed: v, anchor: '' };
          renderContent();
        });
      }

      updateCounter();
      return;
    }

    if (activeTab === 'anchors') {
      const anchorRows = Object.entries(appearanceAnchorsEdit).map(([name, rec]) => `
        <div class="memory-card" data-name="${escapeHtml(name)}">
          <div class="memory-card-header">
            <span style="flex: 1; font-size: 0.9rem; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(name)}</span>
            <button class="btn btn-ghost btn-small btn-reextract-anchor" data-name="${escapeHtml(name)}">${icon('refresh', { size: 14 })} 重新提取</button>
            <button class="btn btn-ghost btn-small btn-expand-anchor" data-name="${escapeHtml(name)}">${icon('maximize', { size: 14 })} 展开编辑</button>
            <button class="btn btn-danger btn-small btn-delete-anchor" data-name="${escapeHtml(name)}">删除</button>
          </div>
          <textarea class="form-textarea anchor-value-input" data-name="${escapeHtml(name)}" rows="2" placeholder="一位{N}岁女性，…">${escapeHtml(rec.text || '')}</textarea>
          <div style="display: flex; align-items: center; gap: 8px; margin-top: 6px;">
            <img class="anchor-ref-preview" data-name="${escapeHtml(name)}" ${rec.img ? `data-img="${escapeHtml(rec.img)}"` : ''} alt="" style="width: 48px; height: 48px; object-fit: cover; border-radius: 6px; background: #1c1c1f; ${rec.img ? '' : 'display: none;'}">
            <button class="btn btn-ghost btn-small btn-upload-anchor-ref" data-name="${escapeHtml(name)}">${icon('camera', { size: 14 })} ${rec.img ? '更换参考图' : '上传参考图'}</button>
            ${rec.img ? `<button class="btn btn-danger btn-small btn-clear-anchor-ref" data-name="${escapeHtml(name)}">清除图</button>` : ''}
            <span style="font-size: 11px; color: #888;">有图时五官以图为准（OpenAI gpt-image / xAI Grok / Grok 网页反代）</span>
          </div>
        </div>
      `).join('');
      contentEl.innerHTML = `
      <div class="memory-section">
        <div class="memory-section-title">生图外貌身材锚点档案（${Object.keys(appearanceAnchorsEdit).length}）</div>
        <div class="memory-section-hint" style="font-size: 12px; color: #888; margin: 2px 0 8px;">按角色名登记的固定容貌身材描述+可选参考图，只用于生图（不进对话上下文）。新角色首次生图后自动从设定/状态栏提取登记，之后同名角色每张图都是同一张脸。提取不准就直接改；删掉则下次生图重新提取。锚点建议以"一位{N}岁女性"开头——画面年龄以锚点为准（想让角色显年轻就写小几岁），剧情里的年龄不影响出图。参考图（支持 OpenAI gpt-image、xAI Grok 与 Grok 网页反代，支持单人照或多角度脸部拼图）：上传后出图时一并发送，五官容貌以图为准，发型/配饰/服装与场景随剧情动态生成。</div>
        <div class="memory-list">${anchorRows || '<div class="memory-empty">暂无锚点记录（新角色首次生图后自动登记）</div>'}</div>
        <div style="display: flex; gap: 8px; margin-top: 12px;">
          <input type="text" class="form-input" id="anchor-new-name" placeholder="角色名（与状态栏一致）" style="flex: 1;">
          <button class="btn btn-ghost btn-small" id="btn-add-anchor">${icon('plus', { size: 14 })} 添加空锚点</button>
        </div>
      </div>
      `;

      // 参考图缩略图异步加载（显示用 file-URL/base64 均可；发送时才强制 base64）
      contentEl.querySelectorAll('.anchor-ref-preview[data-img]').forEach((img) => {
        getGeneratedImageDataUrl(img.dataset.img).then((u) => {
          if (u && img.isConnected) img.src = u;
        }).catch(() => {});
      });

      // 隐藏文件选择器：参考图上传（每次渲染重建，target 名字存在 dataset 上）
      const refFileInput = document.createElement('input');
      refFileInput.type = 'file';
      refFileInput.accept = 'image/*';
      refFileInput.style.display = 'none';
      contentEl.appendChild(refFileInput);
      refFileInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        const targetName = refFileInput.dataset.targetName;
        refFileInput.value = '';
        if (!file || !targetName) return;
        try {
          const raw = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (ev) => resolve(ev.target.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          const resized = await resizeImageDataUrl(raw, 1536);
          const relPath = await saveAnchorRefImage(character.id, chat.id, targetName, resized);
          if (!appearanceAnchorsEdit[targetName]) appearanceAnchorsEdit[targetName] = { text: '', img: '' };
          appearanceAnchorsEdit[targetName].img = relPath;
          renderContent();
        } catch (err) {
          alert('参考图保存失败：' + (err && err.message ? err.message : err));
        }
      });

      contentEl.querySelectorAll('.anchor-value-input').forEach(input => {
        input.addEventListener('change', () => {
          const name = input.dataset.name;
          const rec = appearanceAnchorsEdit[name] || { text: '', img: '' };
          rec.text = input.value.trim();
          // 文本清空且有参考图时只清文字（纯图锚点合法）；都空才删整条
          if (!rec.text && !rec.img) {
            delete appearanceAnchorsEdit[name];
          } else {
            appearanceAnchorsEdit[name] = rec;
          }
          renderContent();
        });
      });
      contentEl.querySelectorAll('.btn-delete-anchor').forEach(btn => {
        btn.addEventListener('click', () => {
          const rec = appearanceAnchorsEdit[btn.dataset.name];
          if (rec && rec.img) deleteAnchorRefImage(rec.img).catch(() => {});
          delete appearanceAnchorsEdit[btn.dataset.name];
          renderContent();
        });
      });
      contentEl.querySelectorAll('.btn-upload-anchor-ref').forEach(btn => {
        btn.addEventListener('click', () => {
          refFileInput.dataset.targetName = btn.dataset.name;
          refFileInput.click();
        });
      });
      contentEl.querySelectorAll('.btn-clear-anchor-ref').forEach(btn => {
        btn.addEventListener('click', () => {
          const rec = appearanceAnchorsEdit[btn.dataset.name];
          if (rec && rec.img) {
            deleteAnchorRefImage(rec.img).catch(() => {});
            rec.img = '';
          }
          renderContent();
        });
      });
      // 🔄 重新提取外貌/身材锚点（有参考图时自动略过脸型五官，只提年龄与身材轮廓）
      contentEl.querySelectorAll('.btn-reextract-anchor').forEach(btn => {
        btn.addEventListener('click', async () => {
          const name = btn.dataset.name;
          const rec = appearanceAnchorsEdit[name] || { text: '', img: '' };
          const hasRefImage = Boolean(rec.img);
          const originalText = btn.textContent;
          btn.disabled = true;
          btn.textContent = '提取中…';
          try {
            const cfg = await getConfig();
            const msgs = Array.isArray(chat.messages) ? chat.messages : [];
            const assistantMsgs = msgs.filter((m) => m && m.role === 'assistant');
            const matched = assistantMsgs.filter((m) => (m.content || '').includes(name)).slice(-2);
            const recent = matched.length ? matched : assistantMsgs.slice(-2);
            const replyContent = recent.map((m) => m.content || '').join('\n\n');
            const extracted = await extractNamedAppearanceAnchor({
              name,
              replyContent,
              character,
              apiConfig: cfg.api || {},
              hasRefImage
            });
            appearanceAnchorsEdit[name] = { text: extracted, img: rec.img || '' };
            renderContent();
          } catch (err) {
            alert('重新提取失败：' + (err && err.message ? err.message : err));
            btn.disabled = false;
            btn.textContent = originalText;
          }
        });
      });
      // ⛶ 大窗口编辑（长锚点/英文锚点小框里太难改）
      contentEl.querySelectorAll('.btn-expand-anchor').forEach(btn => {
        btn.addEventListener('click', () => {
          const name = btn.dataset.name;
          const textarea = contentEl.querySelector(`.anchor-value-input[data-name="${CSS.escape(name)}"]`);
          const rec = appearanceAnchorsEdit[name] || { text: '', img: '' };
          openBigTextEditor({
            title: `「${name}」的外貌身材锚点`,
            value: textarea ? textarea.value : rec.text,
            onSave: (text) => {
              rec.text = (text || '').trim();
              if (!rec.text && !rec.img) {
                delete appearanceAnchorsEdit[name];
              } else {
                appearanceAnchorsEdit[name] = rec;
              }
              renderContent();
            }
          });
        });
      });
      const addAnchorBtn = contentEl.querySelector('#btn-add-anchor');
      if (addAnchorBtn) {
        addAnchorBtn.addEventListener('click', () => {
          const nameInput = contentEl.querySelector('#anchor-new-name');
          const name = (nameInput.value || '').trim();
          if (!name || appearanceAnchorsEdit[name]) return;
          openBigTextEditor({
            title: `新建「${name}」的外貌身材锚点`,
            value: '',
            placeholder: '一位26岁女性，及腰黑长直，鹅蛋脸，桃花眼，高挑匀称，曲线分明，肤质白皙',
            onSave: (text) => {
              const v = (text || '').trim();
              if (!v) return;
              appearanceAnchorsEdit[name] = { text: v, img: '' };
              renderContent();
            }
          });
        });
      }

      updateCounter();
      return;
    }

  }

  renderContent();
  updateCounter(true);
  refreshPromoteCandidates(false).catch(() => {});

  // 顶部页签切换：当前状态 / 对话索引 / 长期记忆 / 召回记录 / 辅助设定
  document.getElementById('tab-short').addEventListener('click', () => { activeTab = 'state'; renderContent(); });
  document.getElementById('tab-long').addEventListener('click', () => { activeTab = 'archive'; renderContent(); });
  document.getElementById('tab-longterm').addEventListener('click', () => { activeTab = 'longTerm'; renderContent(); });
  document.getElementById('tab-facts').addEventListener('click', () => { activeTab = 'recalls'; renderContent(); });
  document.getElementById('tab-worldsim').addEventListener('click', () => { activeTab = 'worldSim'; renderContent(); });
  document.getElementById('tab-seeds').addEventListener('click', () => { activeTab = 'seeds'; renderContent(); });
  document.getElementById('tab-anchors').addEventListener('click', () => { activeTab = 'anchors'; renderContent(); });
  document.getElementById('tab-supplement').addEventListener('click', () => { activeTab = 'supplement'; renderContent(); });

  function closeEditor() {
    if (counterTimer) clearTimeout(counterTimer);
    overlay.remove();
  }

  document.getElementById('btn-close-memory').addEventListener('click', closeEditor);
  document.getElementById('btn-cancel-memory').addEventListener('click', closeEditor);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeEditor();
  });

  document.getElementById('btn-save-memory').addEventListener('click', async () => {
    try {
      // 混合记忆：保存状态、索引、一级长期摘要与召回记录；原文档案不按摘要过滤
      stateEdit.characters = stateEdit.characters.filter((c) => String(c.name || '').trim());
      stateEdit.promises = stateEdit.promises.filter((p) => String(p.text || '').trim());
      stateEdit.events = stateEdit.events.filter((e) => String(e.text || '').trim());
      stateEdit.intel = stateEdit.intel.filter((i) => String(i.text || '').trim());
      const mergedMemory = mergeMemoryEditorSnapshots(memoryEditorBase, {
        state: stateEdit,
        archive: archiveEdit,
        longTermSummaries: longTermSummariesEdit.filter((item) => item && String(item.content || '').trim()),
        recallLog: recallLogEdit,
        worldSim: worldSimEdit,
        promoteIgnored: promoteIgnoredEdit
      }, chat.memory);
      stateEdit = mergedMemory.state || emptyMemoryState();
      archiveEdit = mergedMemory.archive;
      longTermSummariesEdit = mergedMemory.longTermSummaries;
      recallLogEdit = mergedMemory.recallLog;
      chat.memory.state = stateEdit;
      syncMemoryProfiles(chat.memory, true);
      chat.memory.archive = archiveEdit;
      chat.memory.longTermSummaries = longTermSummariesEdit;
      chat.memory.recallLog = recallLogEdit;
      chat.memory.worldSim = mergedMemory.worldSim || { lastSceneTime: '', pendingHooks: [], log: [] };
      ensureWorldSimState(chat.memory);
      chat.memory.promoteIgnored = mergedMemory.promoteIgnored || { characters: [], locations: [] };
      ensurePromoteIgnored(chat.memory);
      // 对话补充设定：单文本区，常驻注入 system（仅本对话生效）
      chat.memory.supplement = supplementEdit.trim();
      // 免费生图记忆（种子 + 英文锚点）：保留有合法种子或非空锚点的记录
      const cleanedSeeds = {};
      for (const [name, rec] of Object.entries(seedArchiveEdit)) {
        if (!name.trim()) continue;
        const seed = (rec && typeof rec === 'object') ? rec.seed : rec;
        const anchor = (rec && typeof rec === 'object') ? String(rec.anchor || '').trim() : '';
        const seedOk = Number.isFinite(seed) && seed >= 1;
        if (seedOk || anchor) cleanedSeeds[name.trim()] = { seed: seedOk ? seed : 0, anchor };
      }
      chat.seedArchive = cleanedSeeds;
      // 生图外貌身材锚点档案（{text, img} 形态；文本与参考图任一非空即保留——纯图锚点合法）
      const cleanedAnchors = {};
      for (const [name, rec] of Object.entries(appearanceAnchorsEdit)) {
        const text = String((rec && rec.text) || '').trim();
        const img = String((rec && rec.img) || '').trim();
        if (name.trim() && (text || img)) cleanedAnchors[name.trim()] = { text, img };
      }
      chat.appearanceAnchors = cleanedAnchors;

      await saveChat(chat);
      if (onUpdate) onUpdate();
      closeEditor();
    } catch (error) {
      console.error('[memory editor] save failed:', error);
      alert('保存记忆失败：' + (error && error.message ? error.message : String(error)));
    }
  });
}
