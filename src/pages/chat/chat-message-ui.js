// 消息 DOM：气泡、右键菜单、编辑、新建会话
import { saveChat, createUUID } from '../../services/storage.js';
import { splitActionOptionsBlock } from '../../services/action-options.js';
import { countTokens } from '../../utils/tokenizer.js';
import { escapeHtml, extractThinkingForDisplay } from './chat-utils.js';
import { renderMarkdown, renderAssistantDisplay } from './chat-markdown.js';
import {
  swipeCount, activeSwipeIndex, isActiveSwipeAborted, syncActiveSwipe
} from './chat-swipes.js';
import { markMessageMemoryEdited } from '../../services/memory-engine.js';
import { getReplyQaReport, QA_CATEGORY_LABELS, QA_SEVERITY_LABELS } from '../../services/reply-qa.js';
import { icon } from '../../utils/icons.js';

export async function createNewChat(character) {
  const now = new Date().toISOString();
  const chat = {
    id: await createUUID(),
    characterId: character.id,
    title: `与 ${character.name} 的对话`,
    messages: [],
    memory: {
      shortTerm: [],
      longTerm: []
    },
    roundCounter: 0,
    createdAt: now,
    updatedAt: now
  };

  if (character.greeting) {
    chat.messages.push({
      role: 'assistant',
      content: character.greeting,
      timestamp: now,
      round: 0
    });
  }

  await saveChat(chat);
  return chat;
}

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];

function buildActionOptionsPickerHtml(options, selectedNumbers) {
  const selected = Array.isArray(selectedNumbers) ? selectedNumbers : [];
  const rows = options.map((opt) => {
    const orderIdx = selected.indexOf(opt.number);
    const isSel = orderIdx !== -1;
    const badge = isSel ? (CIRCLED_NUMS[orderIdx] || `#${orderIdx + 1}`) : '';
    return `
      <div class="action-option-row">
        <button type="button" class="action-option-card${isSel ? ' selected' : ''}" data-opt-num="${opt.number}">
          <span class="action-option-order">${badge}</span>
          <span class="action-option-num">${opt.number}.</span>
          <span class="action-option-text">${escapeHtml(opt.text)}</span>
        </button>
        <button type="button" class="action-option-fill-btn" data-opt-num="${opt.number}" title="抄入输入框编辑" aria-label="抄入输入框编辑">${icon('edit', { size: 14 })}</button>
      </div>
    `;
  }).join('');

  return `
    <div class="action-options-picker">
      <div class="action-options-picker-header">
        <span>行动选项</span>
        <span class="action-options-picker-hint">可多选按顺序组合，点右侧按钮抄入输入框</span>
      </div>
      <div class="action-options-list">${rows}</div>
    </div>
  `;
}

export function appendMessage(container, msg, avatarUrl, currentChat, onRefresh, onUpdate, onEditResend, onSwipe, onBranch, extraHandlers = {}) {
  const wrapper = document.createElement('div');
  wrapper.className = `message ${msg.role}`;
  wrapper.dataset.timestamp = msg.timestamp;
  if (Number.isFinite(msg.round)) wrapper.dataset.round = msg.round;

  const timeStr = msg.timestamp ? new Date(msg.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  const roundHtml = msg.round === 0
    ? '<span class="message-round">开场白</span>'
    : (Number.isFinite(msg.round) ? `<span class="message-round">#${msg.round}</span>` : '');

  const isAssistant = msg.role === 'assistant';
  const isUser = msg.role === 'user';
  const isLastMessage = currentChat.messages.length > 0 && currentChat.messages[currentChat.messages.length - 1] === msg;

  const { onContinue, onActionOptionToggle, onActionOptionFill, getSelectedActionOptions, onQaRefresh, onQaDismiss, onQaRun } = extraHandlers || {};

  // 操作按钮：AI 最后一条 → 滑动候选 + 续写 + 刷新；用户最后一条 → 编辑并重发
  let actionsHtml = '';
  if (isAssistant && isLastMessage && onRefresh) {
    const count = swipeCount(msg);
    const swipeAt = activeSwipeIndex(msg);
    const swipeHtml = (count > 1 && onSwipe) ? `
      <button type="button" class="message-action-btn btn-swipe" data-dir="-1" ${swipeAt <= 0 ? 'disabled' : ''} title="上一稿" aria-label="上一稿">${icon('chevronLeft', { size: 14 })}</button>
      <span class="swipe-indicator">${swipeAt + 1}/${count}</span>
      <button type="button" class="message-action-btn btn-swipe" data-dir="1" ${swipeAt >= count - 1 ? 'disabled' : ''} title="下一稿" aria-label="下一稿">${icon('chevronRight', { size: 14 })}</button>
    ` : '';
    const continueHtml = onContinue
      ? '<button type="button" class="message-action-btn btn-continue" title="接着这条回复末尾继续往下写（不新开轮次）">' + icon('fastForward', { size: 13 }) + '<span>续写</span></button>'
      : '';
    actionsHtml = `<div class="message-actions">${swipeHtml}${continueHtml}<button type="button" class="message-action-btn btn-refresh" title="再生成一稿，原来的会留下">${icon('refresh', { size: 13 })}<span>刷新</span></button></div>`;
  } else if (isUser && isLastMessage && onEditResend) {
    actionsHtml = `<div class="message-actions"><button type="button" class="message-action-btn btn-edit-resend" title="编辑并重发">${icon('edit', { size: 13 })}<span>编辑</span></button></div>`;
  }

  // 中止标记跟当前稿走：翻回被中止的那一稿才显示
  const abortedHtml = isActiveSwipeAborted(msg) ? `<span style="font-size:0.8em; color:#888; margin-left:6px;">⚠ 已中止</span>` : '';
  const _disp = isAssistant ? extractThinkingForDisplay(msg.content) : { thinking: '', body: msg.content };
  const thinkingHtml = (isAssistant && _disp.thinking)
    ? `<div class="message-thinking collapsed"><button type="button" class="message-thinking-toggle">${icon('thought', { size: 13 })}<span>思考过程（点击展开）</span></button><div class="message-thinking-body markdown-body">${renderMarkdown(_disp.thinking)}</div></div>`
    : '';

  let messageContentHtml = '';
  let interactiveOptions = [];
  if (isAssistant && isLastMessage && onActionOptionToggle) {
    const optSplit = splitActionOptionsBlock(_disp.body);
    if (optSplit.options.length > 0) {
      interactiveOptions = optSplit.options;
      const selected = getSelectedActionOptions ? getSelectedActionOptions() : [];
      messageContentHtml =
        renderAssistantDisplay(optSplit.before) +
        buildActionOptionsPickerHtml(optSplit.options, selected) +
        (optSplit.after ? renderMarkdown(optSplit.after) : '');
    } else {
      messageContentHtml = renderAssistantDisplay(_disp.body);
    }
  } else {
    messageContentHtml = isAssistant ? renderAssistantDisplay(_disp.body) : renderMarkdown(_disp.body);
  }

  const qaReport = (isAssistant && msg.round !== 0 && msg.meta !== true)
    ? getReplyQaReport(currentChat.id, msg, activeSwipeIndex(msg))
    : null;
  let qaHtml = '';
  if (qaReport && !qaReport.passed && Array.isArray(qaReport.issues) && qaReport.issues.length > 0) {
    const hasHigh = qaReport.issues.some((it) => it && it.severity === 'high');
    const issueRows = qaReport.issues.map((it) => {
      const cat = QA_CATEGORY_LABELS[it.category] || it.category;
      const sev = QA_SEVERITY_LABELS[it.severity] || it.severity;
      return `
        <div class="reply-qa-item">
          <div class="reply-qa-item-head">
            <span class="reply-qa-sev reply-qa-sev-${escapeHtml(it.severity || 'medium')}">${escapeHtml(sev)}</span>
            <span class="reply-qa-cat">${escapeHtml(cat)}</span>
            <span class="reply-qa-summary">${escapeHtml(it.summary || '')}</span>
          </div>
          ${it.evidence ? `<div class="reply-qa-evidence">片段：${escapeHtml(it.evidence)}</div>` : ''}
          ${it.fixHint ? `<div class="reply-qa-fix">建议：${escapeHtml(it.fixHint)}</div>` : ''}
        </div>
      `;
    }).join('');
    const qaRefreshBtn = (isLastMessage && onQaRefresh)
      ? '<button type="button" class="btn btn-ghost btn-small btn-qa-refresh">带修正提示重刷</button>'
      : '';
    const qaDismissBtn = onQaDismiss
      ? '<button type="button" class="btn btn-ghost btn-small btn-qa-dismiss">忽略</button>'
      : '';
    qaHtml = `
      <div class="reply-qa-bar collapsed${hasHigh ? ' has-high' : ''}">
        <div class="reply-qa-head">
          <button type="button" class="reply-qa-toggle">
            <span class="reply-qa-title">质检提示（${qaReport.issues.length}）</span>
            <span class="reply-qa-toggle-label">展开</span>
          </button>
          <div class="reply-qa-actions">${qaRefreshBtn}${qaDismissBtn}</div>
        </div>
        <div class="reply-qa-list">${issueRows}</div>
      </div>
    `;
  }

  wrapper.innerHTML = `
    <div class="message-body">
      ${thinkingHtml}
      <div class="message-content markdown-body">${messageContentHtml}</div>
      ${qaHtml}
      <div class="message-footer">
        ${actionsHtml}
        <div class="message-meta">${roundHtml}<span class="message-time">${timeStr}</span>${abortedHtml}</div>
      </div>
    </div>
  `;

  // 静默质检提示条事件
  const qaBarEl = wrapper.querySelector('.reply-qa-bar');
  if (qaBarEl && qaReport) {
    const qaToggle = qaBarEl.querySelector('.reply-qa-toggle');
    if (qaToggle) {
      qaToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const collapsed = qaBarEl.classList.toggle('collapsed');
        const label = qaToggle.querySelector('.reply-qa-toggle-label');
        if (label) label.textContent = collapsed ? '展开' : '收起';
      });
    }
    const qaRefreshBtn = qaBarEl.querySelector('.btn-qa-refresh');
    if (qaRefreshBtn && onQaRefresh) {
      qaRefreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'assistant');
        if (index !== -1) onQaRefresh(index, qaReport);
      });
    }
    const qaDismissBtn = qaBarEl.querySelector('.btn-qa-dismiss');
    if (qaDismissBtn && onQaDismiss) {
      qaDismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onQaDismiss(msg);
      });
    }
  }

  // 思考过程折叠展开
  const thinkingEl = wrapper.querySelector('.message-thinking');
  if (thinkingEl) {
    const thinkingToggle = thinkingEl.querySelector('.message-thinking-toggle');
    thinkingToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      thinkingEl.classList.toggle('collapsed');
      const label = thinkingEl.classList.contains('collapsed') ? '思考过程（点击展开）' : '思考过程（点击收起）';
      thinkingToggle.innerHTML = `${icon('thought', { size: 13 })}<span>${label}</span>`;
    });
  }

  // 绑定刷新 / 左右翻稿。只挂在最后一条回复上
  if (isAssistant && isLastMessage && onRefresh) {
    const refreshBtn = wrapper.querySelector('.btn-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'assistant');
        if (index !== -1) {
          onRefresh(index);
        }
      });
    }
    const continueBtn = wrapper.querySelector('.btn-continue');
    if (continueBtn && onContinue) {
      continueBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'assistant');
        if (index !== -1) onContinue(index);
      });
    }
    wrapper.querySelectorAll('.btn-swipe').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled || !onSwipe) return;
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'assistant');
        if (index !== -1) onSwipe(index, Number(btn.dataset.dir));
      });
    });
  }

  // 绑定最新一条 AI 回复的行动选项交互卡片
  if (interactiveOptions.length > 0 && onActionOptionToggle) {
    wrapper.querySelectorAll('.action-option-card').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const num = Number(btn.dataset.optNum);
        const opt = interactiveOptions.find((o) => o.number === num);
        if (opt) onActionOptionToggle(opt.number, opt.text);
      });
    });
    if (onActionOptionFill) {
      wrapper.querySelectorAll('.action-option-fill-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const num = Number(btn.dataset.optNum);
          const opt = interactiveOptions.find((o) => o.number === num);
          if (opt) onActionOptionFill(opt.text);
        });
      });
    }
  }

  // 绑定编辑并重发按钮
  if (isUser && isLastMessage && onEditResend) {
    const editBtn = wrapper.querySelector('.btn-edit-resend');
    if (editBtn) {
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'user');
        if (index !== -1) onEditResend(index);
      });
    }
  }

  // 消息操作菜单（编辑/复制/分支/删除）：右键与移动端长按共用
  const menuItems = [
    {
      label: '编辑消息',
      action: () => openMessageEditor(msg, wrapper, currentChat, onUpdate)
    },
    {
      label: '复制原文',
      action: () => navigator.clipboard.writeText(msg.content)
    },
    ...(isAssistant && msg.round !== 0 && msg.meta !== true && onQaRun ? [{
      label: '质检此条回复',
      action: () => {
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === 'assistant');
        if (index !== -1) onQaRun(index);
      }
    }] : []),
    ...(onBranch ? [{
      label: '从这里分支',
      action: () => {
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === msg.role);
        if (index !== -1) onBranch(index);
      }
    }] : []),
    {
      label: '删除消息',
      action: async () => {
        if (!confirm('确定要删除这条消息吗？')) return;
        const index = currentChat.messages.findIndex(m => m.timestamp === msg.timestamp && m.role === msg.role);
        if (index !== -1) {
          if (currentChat.memory) markMessageMemoryEdited(currentChat, msg);
          currentChat.messages.splice(index, 1);
          await saveChat(currentChat);
          if (onUpdate) onUpdate();
        }
      }
    }
  ];
  const openMenu = (x, y) => showContextMenu(x, y, menuItems);

  // 桌面右键（移动端长按走系统默认文字选择，不弹自定义菜单）
  wrapper.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY);
  });

  container.appendChild(wrapper);

  const contentEl = wrapper.querySelector('.message-content');
  return { wrapper, contentEl };
}

export function openMessageEditor(msg, wrapper, currentChat, onUpdate) {
  // 移除已存在的编辑器
  const existing = document.querySelector('.message-editor-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay message-editor-overlay';
  overlay.innerHTML = `
    <div class="modal" style="width: 680px; max-width: 90vw;">
      <div class="modal-header">
        <h2>编辑消息（Markdown 原文）</h2>
        <button class="btn btn-ghost btn-icon" id="btn-close-editor">${icon('x', { size: 16 })}</button>
      </div>
      <div class="modal-body">
        <textarea class="form-textarea" id="message-editor-text" style="min-height: 320px; font-family: monospace;">${escapeHtml(msg.content)}</textarea>
        <div class="char-counter" id="message-editor-counter">0 字符</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" id="btn-cancel-editor">取消</button>
        <button class="btn btn-primary" id="btn-save-editor">保存</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const textarea = document.getElementById('message-editor-text');
  const counter = document.getElementById('message-editor-counter');

  function updateCounter() {
    const tokens = countTokens(textarea.value);
    counter.textContent = `${tokens} tokens`;
    if (tokens > 0) {
      counter.classList.add('has-content');
    } else {
      counter.classList.remove('has-content');
    }
  }

  textarea.addEventListener('input', updateCounter);
  updateCounter();

  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);

  function closeEditor() {
    overlay.remove();
  }

  document.getElementById('btn-close-editor').addEventListener('click', closeEditor);
  document.getElementById('btn-cancel-editor').addEventListener('click', closeEditor);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeEditor();
  });

  document.getElementById('btn-save-editor').addEventListener('click', async () => {
    const newContent = textarea.value;
    msg.content = newContent;
    syncActiveSwipe(msg);
    if (currentChat.memory) markMessageMemoryEdited(currentChat, msg);
    msg.timestamp = new Date().toISOString();

    await saveChat(currentChat);

    if (onUpdate) {
      onUpdate(false);
    } else {
      const contentEl = wrapper.querySelector('.message-content');
      contentEl.innerHTML = msg.role === 'assistant' ? renderAssistantDisplay(newContent) : renderMarkdown(newContent);
    }

    closeEditor();
  });
}

export function showContextMenu(x, y, items) {
  // 移除已存在的菜单
  const existing = document.getElementById('tavern-context-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'tavern-context-menu';
  menu.className = 'context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  for (const item of items) {
    const div = document.createElement('div');
    div.className = 'context-menu-item';
    div.textContent = item.label;
    div.addEventListener('click', () => {
      item.action();
      menu.remove();
    });
    menu.appendChild(div);
  }

  document.body.appendChild(menu);

  // 点击其他地方关闭
  function closeMenu(e) {
    if (!menu.contains(e.target)) {
      menu.remove();
      document.removeEventListener('click', closeMenu);
      document.removeEventListener('contextmenu', closeMenu);
    }
  }

  setTimeout(() => {
    document.addEventListener('click', closeMenu);
    document.addEventListener('contextmenu', closeMenu);
  }, 0);
}
