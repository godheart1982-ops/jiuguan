// 主界面悬浮「周边动态 / 番外剧场」浮窗组件
// 独立阅读与手动生成面板：不影响主消息列表与记忆系统；打开即清未读红点。

import { getConfig, saveConfig, saveChat } from '../../services/storage.js';
import {
  ensureSideStories,
  markAllSideStoriesRead,
  listSideStoryActors,
  generateSideStory,
  SIDE_STORY_CHANNELS,
  SIDE_STORY_CHANNEL_LABELS,
  SIDE_STORY_EFFORT_OPTIONS
} from '../../services/side-story.js';
import { sceneTimeFromText } from '../../services/memory-engine.js';
import { copyTextToClipboard } from '../settings/settings-shared.js';
import { icon } from '../../utils/icons.js';
import { escapeHtml } from './chat-utils.js';

let activeDrawer = null; // { overlay, renderList, getChat, onBadgeSync }

function formatChatLinesHtml(content) {
  const lines = String(content || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.map((line) => {
    const m = /^([^：:]{1,20})[：:]\s*(.+)$/.exec(line);
    if (!m) return `<div class="sidestory-chat-line">${escapeHtml(line)}</div>`;
    return `<div class="sidestory-chat-line"><span class="sidestory-chat-speaker">${escapeHtml(m[1])}</span><span class="sidestory-chat-bubble">${escapeHtml(m[2])}</span></div>`;
  }).join('');
}

function buildCopyText(item) {
  const ch = SIDE_STORY_CHANNEL_LABELS[item.channel] || item.channel;
  const parts = [`[${ch}] ${item.actor || ''}${item.title ? ` · ${item.title}` : ''}`.trim()];
  if (item.content) parts.push(item.content);
  if (Array.isArray(item.tags) && item.tags.length) parts.push(item.tags.map((t) => `#${t}`).join(' '));
  if (Array.isArray(item.comments) && item.comments.length) {
    parts.push('---', ...item.comments.map((c) => `${c.author}：${c.text}`));
  }
  return parts.join('\n');
}

function buildCardHtml(item) {
  const ch = item.channel || 'social';
  const chLabel = SIDE_STORY_CHANNEL_LABELS[ch] || '周边动态';
  const metaParts = [];
  if (item.sceneTime) metaParts.push(item.sceneTime);
  if (Number.isFinite(item.round)) metaParts.push(`#${item.round}`);
  if (item.auto) metaParts.push('自动');
  const avatarChar = (item.actor || '？').slice(0, 1);

  const tagsHtml = (Array.isArray(item.tags) && item.tags.length)
    ? `<div class="sidestory-tags">${item.tags.map((t) => `<span class="sidestory-tag">#${escapeHtml(t)}</span>`).join('')}</div>`
    : '';

  let bodyHtml = '';
  if (ch === 'chat') {
    bodyHtml = `<div class="sidestory-chat-list">${formatChatLinesHtml(item.content)}</div>`;
  } else {
    bodyHtml = `
      ${item.title ? `<div class="sidestory-card-title">${escapeHtml(item.title)}</div>` : ''}
      <div class="sidestory-card-content">${escapeHtml(item.content || '')}</div>
    `;
  }

  let commentsHtml = '';
  if (ch !== 'diary' && Array.isArray(item.comments) && item.comments.length) {
    const rows = item.comments.map((c, idx) =>
      ch === 'forum'
        ? `<div class="sidestory-comment"><span class="sidestory-floor">${idx + 1}L</span> <strong>${escapeHtml(c.author)}</strong>：${escapeHtml(c.text)}</div>`
        : `<div class="sidestory-comment"><strong>${escapeHtml(c.author)}</strong>：${escapeHtml(c.text)}</div>`
    ).join('');
    commentsHtml = `<div class="sidestory-comments">${rows}</div>`;
  }

  const likesHtml = (ch !== 'diary' && ch !== 'chat' && Number(item.likes) > 0)
    ? `<span class="sidestory-likes">♥ ${Number(item.likes)}</span>`
    : '';

  return `
    <article class="sidestory-card sidestory-card-${escapeHtml(ch)}" data-id="${escapeHtml(item.id || '')}">
      <div class="sidestory-card-head">
        <span class="sidestory-avatar">${escapeHtml(avatarChar)}</span>
        <div class="sidestory-head-info">
          <div class="sidestory-actor-row">
            <span class="sidestory-actor">${escapeHtml(item.actor || '未知')}</span>
            <span class="sidestory-badge sidestory-badge-${escapeHtml(ch)}">${escapeHtml(chLabel)}</span>
          </div>
          <div class="sidestory-meta">${escapeHtml(metaParts.join(' · ') || '刚刚')}</div>
        </div>
        <div class="sidestory-card-actions">
          ${likesHtml}
          <button type="button" class="btn btn-ghost btn-small btn-ss-copy" data-id="${escapeHtml(item.id || '')}" title="复制">复制</button>
          <button type="button" class="btn btn-ghost btn-small btn-ss-del" data-id="${escapeHtml(item.id || '')}" title="删除">删除</button>
        </div>
      </div>
      ${bodyHtml}
      ${tagsHtml}
      ${commentsHtml}
    </article>
  `;
}

/** 后台自动生成新动态到达时，若浮窗正开着则实时刷新列表并标记已读。 */
export function refreshOpenSideStoryDrawer() {
  if (!activeDrawer || !activeDrawer.overlay || !activeDrawer.overlay.isConnected) {
    activeDrawer = null;
    return;
  }
  const chat = activeDrawer.getChat();
  if (chat && markAllSideStoriesRead(chat)) {
    saveChat(chat).catch(() => {});
  }
  if (activeDrawer.onBadgeSync) activeDrawer.onBadgeSync();
  activeDrawer.renderList();
}

export async function openSideStoryDrawer({ getChat, character, onBadgeSync }) {
  const existing = document.getElementById('sidestory-drawer-overlay');
  if (existing) {
    existing.remove();
    activeDrawer = null;
    return;
  }

  const chat = getChat();
  if (!chat) return;
  ensureSideStories(chat);
  if (markAllSideStoriesRead(chat)) {
    await saveChat(chat).catch(() => {});
  }
  if (onBadgeSync) onBadgeSync();

  const cfg = await getConfig().catch(() => ({}));
  const behavior = cfg.behavior || {};
  const autoEnabled = behavior.sideStoryAuto !== false;
  const defaultChannel = behavior.sideStoryChannel || 'auto';
  const defaultEffort = behavior.sideStoryEffort || 'none';
  const actors = listSideStoryActors(chat.memory?.state, character);

  const overlay = document.createElement('div');
  overlay.className = 'sidestory-overlay';
  overlay.id = 'sidestory-drawer-overlay';
  overlay.innerHTML = `
    <div class="sidestory-drawer" role="dialog" aria-label="周边动态与番外剧场">
      <div class="sidestory-header">
        <div class="sidestory-title-wrap">
          <span class="sidestory-title">${icon('sparkles', { size: 16, className: 'ui-icon-inline' })} 番外 · 周边动态</span>
          <label class="sidestory-auto-toggle" title="每轮回复定稿后后台静默刷新 1 条">
            <input type="checkbox" id="ss-auto-toggle" ${autoEnabled ? 'checked' : ''}>
            <span>每轮自动更新</span>
          </label>
        </div>
        <div class="sidestory-header-actions">
          <button type="button" class="btn btn-ghost btn-small" id="ss-btn-clear">清空</button>
          <button type="button" class="btn btn-ghost btn-icon" id="ss-btn-close" aria-label="关闭">${icon('x', { size: 16 })}</button>
        </div>
      </div>

      <div class="sidestory-controls">
        <div class="sidestory-controls-row">
          <select class="form-input sidestory-select" id="ss-actor-select" aria-label="视角角色">
            <option value="">自动选角</option>
            ${actors.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')}
            <option value="__bystander__">路人 / 围观视角</option>
          </select>
          <select class="form-input sidestory-select" id="ss-channel-select" aria-label="频道">
            ${SIDE_STORY_CHANNELS.map((opt) => `<option value="${escapeHtml(opt.value)}" ${defaultChannel === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`).join('')}
          </select>
          <select class="form-input sidestory-select sidestory-select-effort" id="ss-effort-select" aria-label="思考等级">
            ${SIDE_STORY_EFFORT_OPTIONS.map((opt) => `<option value="${escapeHtml(opt.value)}" ${defaultEffort === opt.value ? 'selected' : ''}>${escapeHtml(opt.value)}</option>`).join('')}
          </select>
        </div>
        <div class="sidestory-controls-row">
          <input type="text" class="form-input sidestory-topic-input" id="ss-topic-input" placeholder="可选：想看什么切入点（如：发条嘴硬的朋友圈）">
          <button type="button" class="btn btn-primary btn-small" id="ss-btn-generate">生成一条</button>
        </div>
        <div class="sidestory-note">独立保存于本对话，绝不进入聊天历史与记忆（0 主 API token）</div>
      </div>

      <div class="sidestory-status hidden" id="ss-status"></div>
      <div class="sidestory-list" id="ss-list"></div>
    </div>
  `;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector('#ss-list');
  const statusEl = overlay.querySelector('#ss-status');
  const genBtn = overlay.querySelector('#ss-btn-generate');
  const autoToggle = overlay.querySelector('#ss-auto-toggle');
  const actorSel = overlay.querySelector('#ss-actor-select');
  const channelSel = overlay.querySelector('#ss-channel-select');
  const effortSel = overlay.querySelector('#ss-effort-select');
  const topicInput = overlay.querySelector('#ss-topic-input');
  let generating = false;

  function showStatus(text, isError = false) {
    if (!statusEl) return;
    if (!text) {
      statusEl.classList.add('hidden');
      statusEl.textContent = '';
      return;
    }
    statusEl.textContent = text;
    statusEl.className = `sidestory-status ${isError ? 'is-error' : ''}`;
  }

  function renderList() {
    const liveChat = getChat();
    const list = ensureSideStories(liveChat);
    if (!list.length) {
      listEl.innerHTML = '<div class="sidestory-empty">暂无周边动态。点上方「生成一条」，或等待下一轮回复后自动刷新。</div>';
      return;
    }
    listEl.innerHTML = [...list].reverse().map(buildCardHtml).join('');

    listEl.querySelectorAll('.btn-ss-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const item = list.find((it) => it && it.id === id);
        if (!item) return;
        const ok = await copyTextToClipboard(buildCopyText(item));
        btn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { if (btn.isConnected) btn.textContent = '复制'; }, 1400);
      });
    });

    listEl.querySelectorAll('.btn-ss-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const live = getChat();
        if (!live || !Array.isArray(live.sideStories)) return;
        const id = btn.dataset.id;
        const idx = live.sideStories.findIndex((it) => it && it.id === id);
        if (idx >= 0) {
          live.sideStories.splice(idx, 1);
          await saveChat(live).catch(() => {});
          renderList();
          if (onBadgeSync) onBadgeSync();
        }
      });
    });
  }

  function closeDrawer() {
    overlay.remove();
    activeDrawer = null;
  }

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeDrawer();
  });
  overlay.querySelector('#ss-btn-close').addEventListener('click', closeDrawer);

  autoToggle.addEventListener('change', async () => {
    const latestCfg = await getConfig().catch(() => null);
    if (!latestCfg) return;
    if (!latestCfg.behavior || typeof latestCfg.behavior !== 'object') latestCfg.behavior = {};
    latestCfg.behavior.sideStoryAuto = autoToggle.checked;
    await saveConfig(latestCfg).catch(() => {});
    showStatus(autoToggle.checked ? '已开启：每轮回复后自动刷新 1 条' : '已关闭自动刷新，可随时手动生成');
    setTimeout(() => { if (statusEl && statusEl.isConnected && !generating) showStatus(''); }, 2200);
  });

  overlay.querySelector('#ss-btn-clear').addEventListener('click', async () => {
    const live = getChat();
    if (!live || !Array.isArray(live.sideStories) || !live.sideStories.length) return;
    if (!confirm('确认清空本对话的所有周边动态？')) return;
    live.sideStories = [];
    await saveChat(live).catch(() => {});
    renderList();
    if (onBadgeSync) onBadgeSync();
  });

  genBtn.addEventListener('click', async () => {
    if (generating) return;
    const live = getChat();
    if (!live) return;
    generating = true;
    genBtn.disabled = true;
    genBtn.textContent = '生成中…';
    showStatus('正在召唤副 API 编写周边动态…');
    try {
      const msgs = Array.isArray(live.messages) ? live.messages : [];
      const latestAssistant = [...msgs].reverse().find((m) => m && m.role === 'assistant' && !m.meta);
      const latestUser = [...msgs].reverse().find((m) => m && m.role === 'user' && !m.meta);
      const round = Number.isFinite(latestAssistant?.round)
        ? latestAssistant.round
        : (Number.isFinite(live.roundCounter) ? live.roundCounter : null);
      const sceneTime = sceneTimeFromText(latestAssistant && latestAssistant.content);
      await generateSideStory({
        chat: live,
        character,
        recentReply: latestAssistant ? latestAssistant.content : '',
        userMessage: latestUser ? latestUser.content : '',
        channel: channelSel.value || 'auto',
        actor: actorSel.value || '',
        customTopic: topicInput.value.trim(),
        round,
        sceneTime,
        auto: false,
        unread: false,
        reasoningEffort: effortSel.value || 'none'
      });
      topicInput.value = '';
      showStatus('');
      renderList();
      if (onBadgeSync) onBadgeSync();
    } catch (err) {
      showStatus('生成失败：' + (err?.message || String(err)), true);
    } finally {
      generating = false;
      if (genBtn.isConnected) {
        genBtn.disabled = false;
        genBtn.textContent = '生成一条';
      }
    }
  });

  activeDrawer = { overlay, renderList, getChat, onBadgeSync };
  renderList();
}
