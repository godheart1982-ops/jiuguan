import { navigate } from '../app.js';
import { getCharacter, getAvatarDataUrl, listChats, getChat, saveChat, deleteChat, getConfig, saveConfig, readChatPing, deleteChatPing, deleteGeneratedImage, createUUID } from '../services/storage.js';
import { buildBranchedChat } from '../services/chat-branch.js';
import { DEFAULT_AUTO_ADVANCE_PROMPT } from '../services/narrative-rules.js';
import { openMemoryEditor, migrateMemory } from './memory-editor.js';
import { openContextInspectorModal } from './chat/chat-context-modal.js';
import { countTokens } from '../utils/tokenizer.js';
import { isSearchReady, runWebSearch, formatSearchReferenceBrief, buildSearchQueryFromInput, extractUrlContent } from '../services/search-api.js';
import {
  escapeHtml, defaultAvatarUrl, scrollToBottom, isNearBottom, renderEmptyChat
} from './chat/chat-utils.js';
import {
  applyImageUiFromConfig,
  normalizePollinationsUrls, extractImageSeeds
} from './chat/chat-image.js';
import { createNewChat, appendMessage } from './chat/chat-message-ui.js';
import { createIllustrationController } from './chat/chat-illustration.js';
import { createMemoryStatus } from './chat/chat-memory-ui.js';
import { createMessageListController } from './chat/chat-message-list.js';
import { createSendController } from './chat/chat-send.js';
import { normalizeAuthorNote } from '../services/author-note.js';
import { extractActionOptions, composeActionOptionMessage } from '../services/action-options.js';
import { beginNewSwipe, activateSwipe, discardInactiveSwipes, syncActiveSwipe, activeSwipeIndex, imagePathsLostByDiscard } from './chat/chat-swipes.js';
import { buildQaRevisionHint, dismissReplyQaReport } from '../services/reply-qa.js';
import { countUnreadSideStories } from '../services/side-story.js';
import { openSideStoryDrawer, refreshOpenSideStoryDrawer } from './chat/chat-sidestory-drawer.js';
import { turnIdOf, truncateMemoryForResend, emptyMemoryState } from '../services/memory-engine.js';
import { icon } from '../utils/icons.js';
import { resolveEnterSends, isCoarsePointer } from '../utils/ui-prefs.js';
import { draftStorageKey, readDraft, writeDraft, clearDraft } from '../utils/chat-draft.js';

// 会话级未发送草稿暂存（内存 Map，切换角色/世界书/设置后再切回不丢字）
const chatDrafts = new Map();

// 输入框展开高度依赖窗口高度；同一时刻只保留一个 resize 监听，避免每次渲染聊天页叠加
let activeResizeHandler = null;
let activeConfigUpdateHandler = null;

export async function renderChat(container, characterId, chatId) {
  container.innerHTML = '';

  if (!characterId) {
    renderEmptyChat(container);
    return;
  }

  const character = await getCharacter(characterId);
  if (!character) {
    navigate('home');
    return;
  }

  // 插图显示档位 / 服务商 / 镜头（写入 imageUi，供渲染与生图共用）
  const appConfig = await getConfig().catch(() => ({}));
  applyImageUiFromConfig(appConfig);

  const avatarUrl = await getAvatarDataUrl(character.avatar) || defaultAvatarUrl();
  // 会话列表只是索引（id/title/updatedAt），当前会话正文按需单独加载
  let chats = await listChats(characterId);

  // 如果没有指定 chatId，使用最近的对话；如果没有对话，创建新对话
  let currentChat = null;
  if (chatId) {
    currentChat = await getChat(characterId, chatId);
  }
  if (!currentChat && chats.length > 0) {
    currentChat = await getChat(characterId, chats[0].id);
  }
  if (!currentChat) {
    currentChat = await createNewChat(character);
    chats = [currentChat];
  }

  // 兼容旧对话：迁移并确保 memory 字段为新的长期记忆结构
  migrateMemory(currentChat);

  // 插图种子档案：旧对话缺失时从历史消息补建（本地正则扫描，一次性，不调 AI）
  if (!currentChat.seedArchive) {
    const archive = {};
    for (const msg of currentChat.messages) {
      if (msg.role !== 'assistant') continue;
      for (const { name, seed } of extractImageSeeds(normalizePollinationsUrls(msg.content))) {
        archive[name] = seed;
      }
    }
    currentChat.seedArchive = archive;
    saveChat(currentChat).catch(() => {});
  }

  // 自愈：App 被杀/页面重载后 generating 标记残留会导致永远无法发送
  // 生成中每 5 秒刷新 .ping 心跳文件；标记在但心跳超 20 秒未更新，视为残留并清除
  if (currentChat.generating) {
    const ping = await readChatPing(characterId, currentChat.id) || 0;
    if (!ping || Date.now() - ping > 20000) {
      currentChat.generating = false;
      // 残留的"AI 正在输入…"占位消息标记为失败，避免一直显示输入中
      const lastMsg = currentChat.messages[currentChat.messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant' && lastMsg.content === 'AI 正在输入…') {
        lastMsg.content = '（生成失败：连接中断）';
      }
      saveChat(currentChat).catch(() => {});
      deleteChatPing(characterId, currentChat.id).catch(() => {});
    }
  }

  // 构建聊天容器
  const chatContainer = document.createElement('div');
  chatContainer.className = 'chat-container';

  // 头部
  const header = document.createElement('div');
  header.className = 'chat-header';
  header.innerHTML = `
    <div class="chat-header-info">
      <img class="chat-header-avatar" src="${avatarUrl}" alt="${character.name}">
      <div>
        <div class="chat-header-title">${escapeHtml(character.name)}</div>
      </div>
    </div>
    <div class="chat-header-actions">
      <select class="form-select" id="chat-selector">
        ${chats.map(c => `<option value="${c.id}" ${c.id === currentChat.id ? 'selected' : ''}>${escapeHtml(c.title)}</option>`).join('')}
      </select>
      <button class="btn btn-ghost btn-icon" id="btn-tools" title="工具" aria-label="工具">${icon('compass', { size: 18 })}</button>
    </div>
  `;
  chatContainer.appendChild(header);

  // 工具面板（默认折叠，点 🧭 展开；后续额外功能加在这里面）
  const toolsPanel = document.createElement('div');
  toolsPanel.className = 'chat-tools-panel hidden';
  toolsPanel.id = 'chat-tools-panel';
  toolsPanel.innerHTML = `
    <div class="chat-tools-grid">
      <button class="chat-tool-btn" id="btn-memory" title="编辑当前状态与原文记忆">${icon('layers', { size: 16 })}<span>记忆</span></button>
      <button class="chat-tool-btn" id="btn-context-inspector" title="查看本轮上下文 Token 构成与缓存占比">${icon('chart', { size: 16 })}<span>上下文</span></button>
      <button class="chat-tool-btn" id="btn-tool-sidestory" title="打开周边动态与番外剧场">${icon('sparkles', { size: 16 })}<span>番外动态</span></button>
      <button class="chat-tool-btn" id="btn-tool-director" title="快捷开关：发送前与召回并发生成极短防跑偏提醒">${icon('compass', { size: 16 })}<span>导演简报：关</span></button>
      <button class="chat-tool-btn" id="btn-author-note" title="作者注释：不进记录，按深度插进每次请求">${icon('edit', { size: 16 })}<span>作者注释</span></button>
      <button class="chat-tool-btn" id="btn-new-chat" title="新建对话">${icon('plus', { size: 16 })}<span>新对话</span></button>
      <button class="chat-tool-btn" id="btn-refresh-chat" title="刷新当前对话（重新读取最新内容）">${icon('refresh', { size: 16 })}<span>刷新</span></button>
      <button class="chat-tool-btn" id="btn-reset-chat" title="重置对话">${icon('reset', { size: 16 })}<span>重置</span></button>
      <button class="chat-tool-btn" id="btn-edit-char" title="编辑角色">${icon('edit', { size: 16 })}<span>编辑角色</span></button>
      <button class="chat-tool-btn chat-tool-danger" id="btn-delete-chat" title="删除当前对话">${icon('trash', { size: 16 })}<span>删除对话</span></button>
    </div>
    <div class="chat-tools-divider"></div>
    <div class="chat-tools-row">
      <span class="chat-round-bar-label">跳至</span>
      <input type="number" class="chat-round-jump-input" id="round-jump-input" min="0" placeholder="轮次">
      <span class="chat-round-bar-label">轮</span>
      <button class="btn btn-ghost btn-small" id="btn-round-jump">跳转</button>
      <span class="chat-round-bar-total" id="round-jump-total"></span>
    </div>
    <div class="chat-tools-row">
      <input type="text" class="chat-round-jump-input" id="msg-search-input" placeholder="搜索消息内容...">
      <button class="btn btn-ghost btn-small" id="btn-search-prev" title="上一条">${icon('chevronUp', { size: 14 })}</button>
      <button class="btn btn-ghost btn-small" id="btn-search-next" title="下一条">${icon('chevronDown', { size: 14 })}</button>
      <span class="chat-round-bar-total" id="msg-search-count"></span>
    </div>
  `;
  chatContainer.appendChild(toolsPanel);

  // 消息列表
  const messagesContainer = document.createElement('div');
  messagesContainer.className = 'chat-messages';
  messagesContainer.id = 'chat-messages';
  chatContainer.appendChild(messagesContainer);

  // 一键回到底部悬浮按钮（上翻超过一定距离时出现）
  const scrollBottomBtn = document.createElement('button');
  scrollBottomBtn.type = 'button';
  scrollBottomBtn.className = 'chat-scroll-bottom-btn hidden';
  scrollBottomBtn.id = 'btn-scroll-bottom';
  scrollBottomBtn.title = '回到底部';
  scrollBottomBtn.setAttribute('aria-label', '回到底部');
  scrollBottomBtn.innerHTML = icon('arrowDown', { size: 18 });
  chatContainer.appendChild(scrollBottomBtn);

  // 周边动态 / 番外剧场悬浮球（独立于回到底部，上方错开）
  const sideStoryFab = document.createElement('button');
  sideStoryFab.type = 'button';
  sideStoryFab.className = 'chat-sidestory-fab hidden';
  sideStoryFab.id = 'btn-side-story-fab';
  sideStoryFab.title = '番外 · 周边动态';
  sideStoryFab.setAttribute('aria-label', '番外 · 周边动态');
  sideStoryFab.innerHTML = `${icon('sparkles', { size: 18 })}<span class="chat-sidestory-badge hidden" id="side-story-badge">0</span>`;
  chatContainer.appendChild(sideStoryFab);

  // 输入区
  const inputArea = document.createElement('div');
  inputArea.className = 'chat-input-area';
  inputArea.innerHTML = `
    <div class="memory-status hidden" id="memory-status"></div>
    <div class="search-mount-bar hidden" id="search-mount-bar">
      <div class="search-mount-header">
        <span class="search-mount-label" id="search-mount-label">${icon('paperclip', { size: 14, className: 'ui-icon-inline' })} 已挂载联网参考</span>
        <span class="search-mount-actions">
          <button type="button" class="btn btn-ghost btn-small" id="btn-search-expand">展开</button>
          <button type="button" class="btn btn-ghost btn-small" id="btn-search-clear">清除</button>
        </span>
      </div>
      <div class="search-mount-detail hidden" id="search-mount-detail"></div>
    </div>
    <div class="action-combo-bar hidden" id="action-combo-bar"></div>
    <div class="chat-input-wrapper">
      <textarea class="chat-input" id="chat-input" placeholder="输入消息..." rows="1"></textarea>
      <div class="chat-input-actions">
        <button class="btn btn-ghost btn-icon" id="btn-input-expand" title="展开输入框" aria-label="展开输入框">${icon('maximize', { size: 16 })}</button>
        <button class="btn btn-ghost" id="btn-web-search" title="联网检索（仅用输入框内容）" aria-label="联网检索">${icon('search', { size: 18 })}</button>
        <button class="btn btn-primary" id="btn-send">${icon('send', { size: 16 })}<span>发送</span></button>
        <button class="btn btn-danger hidden" id="btn-stop">${icon('stop', { size: 16 })}<span>停止</span></button>
      </div>
      <div class="char-counter" id="chat-input-counter">0 字符</div>
    </div>
  `;
  chatContainer.appendChild(inputArea);
  container.appendChild(chatContainer);

  const memoryStatus = document.getElementById('memory-status');

  const { showMemoryStatus, showMemoryRetryBar } = createMemoryStatus(memoryStatus);

  // 消息列表：分页 / 轮次跳转 / 搜索（见 chat/chat-message-list.js）
  // onRefresh / onEditResend 在下方定义；调用时已初始化（function 声明提升）
  let selectedOptionNumbers = [];
  const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];

  function getLatestOptions() {
    if (!currentChat || !Array.isArray(currentChat.messages) || !currentChat.messages.length) return [];
    const last = currentChat.messages[currentChat.messages.length - 1];
    if (!last || last.role !== 'assistant') return [];
    return extractActionOptions(last.content);
  }

  function syncActionOptionUi() {
    const latestOpts = getLatestOptions();
    const validSet = new Set(latestOpts.map((o) => o.number));
    selectedOptionNumbers = selectedOptionNumbers.filter((n) => validSet.has(n));

    const cards = messagesContainer.querySelectorAll('.message.assistant:last-child .action-option-card');
    cards.forEach((card) => {
      const num = Number(card.dataset.optNum);
      const orderIdx = selectedOptionNumbers.indexOf(num);
      const isSel = orderIdx !== -1;
      card.classList.toggle('selected', isSel);
      const badgeEl = card.querySelector('.action-option-order');
      if (badgeEl) {
        badgeEl.textContent = isSel ? (CIRCLED_NUMS[orderIdx] || `#${orderIdx + 1}`) : '';
      }
    });

    const comboBar = document.getElementById('action-combo-bar');
    const chatInputEl = document.getElementById('chat-input');
    if (!comboBar) return;
    if (!selectedOptionNumbers.length) {
      comboBar.classList.add('hidden');
      comboBar.innerHTML = '';
      if (chatInputEl) chatInputEl.placeholder = '输入消息...';
      return;
    }

    const optMap = new Map(latestOpts.map((o) => [o.number, o.text]));
    const chipsHtml = selectedOptionNumbers.map((num, idx) => {
      const badge = CIRCLED_NUMS[idx] || `#${idx + 1}`;
      const rawText = optMap.get(num) || '';
      const shortText = rawText.length > 14 ? `${rawText.slice(0, 14)}…` : rawText;
      return `<button type="button" class="action-combo-chip" data-opt-num="${num}" title="${escapeHtml(rawText)}（点击移除）"><span>${badge} ${num}. ${escapeHtml(shortText)}</span><span class="action-combo-chip-x">${icon('x', { size: 12, className: 'ui-icon-inline' })}</span></button>`;
    }).join('');

    comboBar.innerHTML = `
      <div class="action-combo-chips">${chipsHtml}</div>
      <button type="button" class="btn btn-ghost btn-small action-combo-clear" id="btn-clear-action-combo">清空</button>
    `;
    comboBar.classList.remove('hidden');
    if (chatInputEl) {
      chatInputEl.placeholder = '补充细节/台词（选填），留空则仅执行上方已选行动…';
    }

    comboBar.querySelectorAll('.action-combo-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const num = Number(chip.dataset.optNum);
        selectedOptionNumbers = selectedOptionNumbers.filter((n) => n !== num);
        syncActionOptionUi();
      });
    });
    const clearBtn = comboBar.querySelector('#btn-clear-action-combo');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        selectedOptionNumbers = [];
        syncActionOptionUi();
      });
    }
  }

  const messageList = createMessageListController({
    getChat: () => currentChat,
    messagesContainer,
    getAvatarUrl: () => avatarUrl,
    toolsPanel,
    onRefresh: (...args) => handleRefresh(...args),
    onEditResend: (...args) => handleEditResend(...args),
    onSwipe: (...args) => handleSwipe(...args),
    onBranch: (...args) => handleBranch(...args),
    onContinue: (...args) => handleContinue(...args),
    onActionOptionToggle: (...args) => handleActionOptionToggle(...args),
    onActionOptionFill: (...args) => handleActionOptionFill(...args),
    getSelectedActionOptions: () => selectedOptionNumbers,
    onQaRefresh: (...args) => handleQaRefresh(...args),
    onQaDismiss: (...args) => handleQaDismiss(...args),
    onQaRun: (...args) => handleQaRun(...args),
    onAfterRender: () => syncActionOptionUi(),
    showMemoryStatus,
    els: {
      roundJumpInput: document.getElementById('round-jump-input'),
      roundJumpBtn: document.getElementById('btn-round-jump'),
      roundJumpTotal: document.getElementById('round-jump-total'),
      searchInput: document.getElementById('msg-search-input'),
      searchCount: document.getElementById('msg-search-count'),
      toolsBtn: document.getElementById('btn-tools')
    }
  });
  const { renderMessages } = messageList;
  messageList.bind();

  // 插图：事件委托 + 付费/手动生图（见 chat/chat-illustration.js）
  const illustration = createIllustrationController({
    getChat: () => currentChat,
    character,
    characterId,
    showMemoryStatus,
    renderMessages,
    getAbortController: () => sendController.getAbortController()
  });
  const { processSeedreamMarkers, showSeedreamLoading } = illustration;
  illustration.bind(messagesContainer);

  // 手动刷新当前对话：重新从存储读取最新内容并重渲染（用于切走后回来跟上后台生成进度）
  async function refreshCurrentChat() {
    const fresh = await getChat(characterId, currentChat.id);
    if (!fresh) return;
    currentChat = fresh;
    messageList.resetPaging();
    renderMessages();
    showMemoryStatus('已刷新到最新内容', 'success');
  }


  renderMessages();

  // 事件绑定
  const input = document.getElementById('chat-input');
  const expandBtn = document.getElementById('btn-input-expand');
  const sendBtn = document.getElementById('btn-send');
  const stopBtn = document.getElementById('btn-stop');
  const webSearchBtn = document.getElementById('btn-web-search');
  const searchMountBar = document.getElementById('search-mount-bar');
  const searchMountLabel = document.getElementById('search-mount-label');
  const searchMountDetail = document.getElementById('search-mount-detail');
  const btnSearchExpand = document.getElementById('btn-search-expand');
  const btnSearchClear = document.getElementById('btn-search-clear');
  // 发送/流式/记忆回调（见 chat/chat-send.js）
  // handleRefresh / handleEditResend 是下方 function 声明（提升后此处可引用）；调用发生在初始化之后
  const sendController = createSendController({
    getChat: () => currentChat,
    character,
    characterId,
    avatarUrl,
    messagesContainer,
    els: { sendBtn, stopBtn },
    showMemoryStatus,
    showMemoryRetryBar,
    renderMessages,
    handleRefresh,
    handleSwipe,
    illustration: { processSeedreamMarkers, showSeedreamLoading },
    onSideStoryUpdate: () => {
      syncSideStoryFab();
      refreshOpenSideStoryDrawer();
    }
  });

  async function syncSideStoryFab() {
    const cfg = await getConfig().catch(() => ({}));
    const enabled = cfg.behavior?.sideStoryEnabled !== false;
    sideStoryFab.classList.toggle('hidden', !enabled);
    const badgeEl = sideStoryFab.querySelector('#side-story-badge');
    if (badgeEl) {
      const unread = countUnreadSideStories(currentChat);
      badgeEl.textContent = unread > 99 ? '99+' : String(unread);
      badgeEl.classList.toggle('hidden', unread <= 0);
    }
    const directorBtn = document.getElementById('btn-tool-director');
    if (directorBtn) {
      const directorOn = cfg.behavior?.directorBriefEnabled === true;
      directorBtn.classList.toggle('active', directorOn);
      const labelEl = directorBtn.querySelector('span');
      if (labelEl) labelEl.textContent = directorOn ? '导演简报：开' : '导演简报：关';
    }
  }
  syncSideStoryFab();

  if (activeConfigUpdateHandler) window.removeEventListener('jiuguan:config-updated', activeConfigUpdateHandler);
  activeConfigUpdateHandler = () => {
    if (!sideStoryFab.isConnected) {
      window.removeEventListener('jiuguan:config-updated', activeConfigUpdateHandler);
      activeConfigUpdateHandler = null;
      return;
    }
    syncSideStoryFab();
  };
  window.addEventListener('jiuguan:config-updated', activeConfigUpdateHandler);

  const openSideStory = () => {
    openSideStoryDrawer({
      getChat: () => currentChat,
      character,
      onBadgeSync: () => syncSideStoryFab()
    });
  };
  sideStoryFab.addEventListener('click', openSideStory);
  // 本轮挂载的联网参考（仅内存；发送时注入 buildMessages，不写聊天历史/记忆）
  let mountedSearch = null; // { query, brief, items }

  const inputCounter = document.getElementById('chat-input-counter');

  function clearMountedSearch() {
    mountedSearch = null;
    searchMountBar.classList.add('hidden');
    searchMountDetail.classList.add('hidden');
    searchMountDetail.innerHTML = '';
    btnSearchExpand.textContent = '展开';
  }

  // 展开区渲染：每条一个卡片（标题+摘要/全文+链接+抓全文按钮）
  // 抓全文：AnySearch /v1/extract 抓该条 URL 的完整正文，替换摘要并同步重建注入用 brief
  function renderSearchDetail() {
    if (!mountedSearch) { searchMountDetail.innerHTML = ''; return; }
    searchMountDetail.innerHTML =
      `<div style="margin-bottom:6px;">【联网参考·仅本轮·事实摘录】查询：${escapeHtml(mountedSearch.query)}</div>` +
      mountedSearch.items.map((it, i) => `
        <div class="search-mount-item">
          <div style="font-weight:600;">${i + 1}. ${escapeHtml(it.title || '（无标题）')}</div>
          ${it.snippet ? `<div style="white-space:pre-wrap; margin:2px 0;">${escapeHtml(it.snippet)}</div>` : ''}
          <div style="display:flex; align-items:center; gap:8px; margin-top:2px;">
            ${it.url ? `<span style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; opacity:0.65;">${escapeHtml(it.url)}</span>` : ''}
            ${it.url ? `<button type="button" class="btn btn-ghost btn-small btn-extract-full" data-index="${i}" ${it.extracted ? 'disabled' : ''}>${it.extracted ? '已抓全文' : '抓全文'}</button>` : ''}
          </div>
        </div>
      `).join('');

    searchMountDetail.querySelectorAll('.btn-extract-full').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!mountedSearch) return;
        const i = parseInt(btn.dataset.index, 10);
        const it = mountedSearch.items[i];
        if (!it || !it.url || it.extracted) return;
        btn.disabled = true;
        btn.textContent = '抓取中…';
        try {
          const cfg = await getConfig().catch(() => ({}));
          const full = await extractUrlContent(it.url, cfg.search);
          it.snippet = full;
          it.extracted = true;
          mountedSearch.brief = formatSearchReferenceBrief(mountedSearch.query, mountedSearch.items);
          renderSearchDetail();
          showMemoryStatus(`📄 第 ${i + 1} 条全文已替换（约 ${full.length} 字）`, 'success');
        } catch (e) {
          showMemoryStatus('📄 抓取失败：' + ((e && e.message) || e), 'error');
          btn.disabled = false;
          btn.textContent = '抓全文';
        }
      });
    });
  }

  function setMountedSearch(payload) {
    mountedSearch = payload;
    searchMountLabel.innerHTML = `${icon('paperclip', { size: 14, className: 'ui-icon-inline' })} 已挂载联网参考 · ${payload.items.length} 条 · 「${escapeHtml(payload.query.slice(0, 24))}${payload.query.length > 24 ? '…' : ''}」`;
    renderSearchDetail();
    searchMountDetail.classList.add('hidden');
    btnSearchExpand.textContent = '展开';
    searchMountBar.classList.remove('hidden');
  }

  btnSearchClear.addEventListener('click', () => {
    clearMountedSearch();
    showMemoryStatus('已清除联网参考', 'info');
  });
  btnSearchExpand.addEventListener('click', () => {
    const open = searchMountDetail.classList.toggle('hidden');
    btnSearchExpand.textContent = open ? '展开' : '收起';
  });

  webSearchBtn.addEventListener('click', async () => {
    if (sendController.isGenerating() || currentChat.generating) {
      showMemoryStatus('生成中，请稍后再检索', 'info');
      return;
    }
    const q = buildSearchQueryFromInput(input.value);
    if (!q) {
      showMemoryStatus('请先在输入框填写要检索的内容（不会上传聊天记录）', 'info');
      return;
    }
    const cfg = await getConfig().catch(() => ({}));
    if (!isSearchReady(cfg.search)) {
      showMemoryStatus('请先在 API 设置 → 搜索 API 中启用并填写配置', 'error');
      return;
    }
    webSearchBtn.disabled = true;
    const prevHtml = webSearchBtn.innerHTML;
    webSearchBtn.textContent = '…';
    showMemoryStatus('🔍 正在检索（仅输入框内容）…', 'info');
    try {
      const { query, items } = await runWebSearch(q, cfg.search);
      const brief = formatSearchReferenceBrief(query, items);
      setMountedSearch({ query, brief, items });
      showMemoryStatus(`🔍 已挂载 ${items.length} 条参考，发送时注入本轮`, 'success');
    } catch (e) {
      showMemoryStatus('🔍 检索失败：' + ((e && e.message) || e), 'error');
    } finally {
      webSearchBtn.disabled = false;
      webSearchBtn.innerHTML = prevHtml;
    }
  });

  const draftKey = `${characterId}:${currentChat.id}`;
  const draftLsKey = draftStorageKey(characterId, currentChat.id);
  const draftStorage = (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })();

  function updateScrollBottomBtn() {
    const dist = messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight;
    scrollBottomBtn.classList.toggle('hidden', dist <= 220);
  }
  messagesContainer.addEventListener('scroll', updateScrollBottomBtn, { passive: true });
  scrollBottomBtn.addEventListener('click', () => {
    messagesContainer.scrollTo({ top: messagesContainer.scrollHeight, behavior: 'smooth' });
  });

  const INPUT_MAX_HEIGHT = 240;
  const INPUT_EXPANDED_RATIO = 0.55; // 与 styles.css 的 .chat-input.expanded max-height 保持一致
  const INPUT_EXPANDED_MIN_RATIO = 0.7; // 展开时至少给到上限的 70%，短文本也能看出展开效果

  function getInputMaxHeight() {
    return input.classList.contains('expanded')
      ? Math.round(window.innerHeight * INPUT_EXPANDED_RATIO)
      : INPUT_MAX_HEIGHT;
  }

  function adjustInputHeight() {
    const max = getInputMaxHeight();
    const expanded = input.classList.contains('expanded');
    input.style.height = 'auto';
    const natural = input.scrollHeight;
    // 展开模式：内容不足也要撑到最小展开高度；收起模式：按内容高度，封顶 240px
    const target = expanded
      ? Math.max(Math.min(natural, max), Math.round(max * INPUT_EXPANDED_MIN_RATIO))
      : Math.min(natural, max);
    input.style.height = target + 'px';
  }

  function updateInputCounter() {
    const tokens = countTokens(input.value);
    inputCounter.textContent = `${tokens} tokens`;
    if (input.value.length > 0) {
      inputCounter.classList.add('has-content');
    } else {
      inputCounter.classList.remove('has-content');
    }
  }

  // 恢复本对话未发送草稿（内存优先，其次上次运行留在 localStorage 的草稿）
  const savedDraft = chatDrafts.get(draftKey) || readDraft(draftStorage, draftLsKey);
  if (savedDraft) {
    input.value = savedDraft;
    adjustInputHeight();
    updateInputCounter();
  }

  input.addEventListener('input', () => {
    if (input.value) chatDrafts.set(draftKey, input.value);
    else chatDrafts.delete(draftKey);
    writeDraft(draftStorage, draftLsKey, input.value);
    adjustInputHeight();
    updateInputCounter();
  });

  // 回车行为：桌面默认发送；触屏默认换行（软键盘回车误触发送很常见），可在「界面设置」改
  const enterSends = resolveEnterSends(
    appConfig && appConfig.ui ? appConfig.ui.enterBehavior : 'auto',
    isCoarsePointer()
  );

  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // 中文输入法选词时的回车（isComposing / keyCode 229）不能当发送
    if (e.isComposing || e.keyCode === 229) return;
    if (!enterSends) return;
    e.preventDefault();
    sendBtn.click();
  });

  if (expandBtn) {
    expandBtn.addEventListener('click', () => {
      const expanded = input.classList.toggle('expanded');
      expandBtn.innerHTML = icon(expanded ? 'minimize' : 'maximize', { size: 16 });
      expandBtn.title = expanded ? '收起输入框' : '展开输入框';
      expandBtn.setAttribute('aria-label', expandBtn.title);
      adjustInputHeight();
      input.focus();
      // 展开后把光标放到末尾，方便接着写
      if (expanded) input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  // 窗口尺寸变化会影响展开高度上限，重新算一次（先摘掉上一次渲染留下的监听）
  if (activeResizeHandler) window.removeEventListener('resize', activeResizeHandler);
  activeResizeHandler = () => {
    if (input.classList.contains('expanded')) adjustInputHeight();
  };
  window.addEventListener('resize', activeResizeHandler);

  sendBtn.addEventListener('click', async () => {
    const rawInput = input.value.trim();
    const isMetaInput = /^[\$＄]/.test(rawInput);
    let text = rawInput;
    if (sendController.isGenerating()) return;
    // 防竞态：后台仍有未完成的生成时禁止发送，避免与后台的 currentChat 互相覆盖
    if (currentChat.generating) {
      showMemoryStatus('上一条回复仍在后台生成中，请点 🔄 刷新查看进度或等待完成', 'info');
      return;
    }
    if (selectedOptionNumbers.length > 0 && !isMetaInput) {
      text = composeActionOptionMessage(selectedOptionNumbers, rawInput);
    }
    selectedOptionNumbers = [];
    syncActionOptionUi();
    // 空输入 = AI 自主推演一轮：用占位指令作为 user 消息（入历史，AI 可知上一轮是它在推演）
    if (!text) {
      if (!currentChat.messages || currentChat.messages.length === 0) {
        showMemoryStatus('还没有对话历史，先发送一条消息开始吧', 'info');
        return;
      }
      const cfg = await getConfig();
      text = ((cfg.behavior && cfg.behavior.autoAdvancePrompt) || '').trim() || DEFAULT_AUTO_ADVANCE_PROMPT;
    }

    // $ 开头 = 元指令（系统指令，非剧情输入）：不推进剧情、不占轮次、不进记忆总结
    const isMeta = /^[\$＄]/.test(text);
    if (isMeta && !/^[\$＄]\s*\S/.test(text)) {
      showMemoryStatus('$ 后需要跟指令内容，例如：$总结现在所有人的关系', 'info');
      return;
    }

    // 取走本轮联网参考（只注入 API，不写入用户气泡/历史）
    const webSearchRef = mountedSearch ? mountedSearch.brief : '';
    clearMountedSearch();

    // 进入下一轮：上一条回复只保留当前稿，其余候选删掉
    const tail = currentChat.messages[currentChat.messages.length - 1];
    if (tail && tail.role === 'assistant') {
      for (const relPath of imagePathsLostByDiscard(tail)) deleteGeneratedImage(relPath);
      discardInactiveSwipes(tail);
    }

    // 添加用户消息（meta 轮不分配轮次号，剧情轮编号保持连续）
    const userMsg = {
      role: 'user',
      content: text,
      timestamp: new Date().toISOString(),
      round: isMeta ? null : (currentChat.roundCounter = (Number.isFinite(currentChat.roundCounter) ? currentChat.roundCounter : 0) + 1),
      ...(isMeta ? { meta: true } : {})
    };
    turnIdOf({ user: userMsg }); // 永久轮次 ID：编辑时间戳也不会改变记忆指向
    currentChat.messages.push(userMsg);
    appendMessage(messagesContainer, userMsg, null, currentChat, handleRefresh, renderMessages, handleEditResend, handleSwipe, handleBranch);
    input.value = '';
    chatDrafts.delete(draftKey);
    clearDraft(draftStorage, draftLsKey);
    adjustInputHeight(); // 发送后清空内容，但保留用户当前的展开/收起状态
    updateInputCounter();
    scrollToBottom(messagesContainer);
    await saveChat(currentChat);

    // 生成回复（联网参考仅本轮）
    await sendController.generate(currentChat.messages.length - 1, { webSearchRef });
  });

  function handleQaDismiss(msg) {
    if (!msg || !msg.timestamp) return;
    dismissReplyQaReport(currentChat.id, msg.timestamp, activeSwipeIndex(msg));
    const follow = isNearBottom(messagesContainer);
    const prevTop = messagesContainer.scrollTop;
    renderMessages(follow);
    if (!follow) messagesContainer.scrollTop = prevTop;
  }

  function handleQaRun(assistantIndex) {
    if (sendController.isGenerating()) {
      showMemoryStatus('生成中，请稍后再质检', 'info');
      return;
    }
    sendController.runQa(assistantIndex);
  }

  async function handleQaRefresh(assistantIndex, report) {
    if (sendController.isGenerating()) {
      alert('请等待当前生成完成后再重刷');
      return;
    }
    if (assistantIndex !== currentChat.messages.length - 1) {
      alert('只能重刷最近一次回复');
      return;
    }
    let userIndex = -1;
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (currentChat.messages[i].role === 'user') {
        userIndex = i;
        break;
      }
    }
    if (userIndex === -1) {
      alert('找不到对应的用户消息，无法重刷');
      return;
    }
    const hint = buildQaRevisionHint(report);
    const assistantMsg = currentChat.messages[assistantIndex];
    selectedOptionNumbers = [];
    syncActionOptionUi();
    beginNewSwipe(assistantMsg);
    assistantMsg.content = 'AI 正在输入…';
    syncActiveSwipe(assistantMsg);
    await sendController.generate(userIndex, { reuseMessage: assistantMsg, qaRevisionHint: hint });
  }

  function handleActionOptionToggle(num) {
    if (sendController.isGenerating()) return;
    const idx = selectedOptionNumbers.indexOf(num);
    if (idx === -1) selectedOptionNumbers.push(num);
    else selectedOptionNumbers.splice(idx, 1);
    syncActionOptionUi();
  }

  function handleActionOptionFill(optText) {
    if (!optText) return;
    const cur = input.value.trim();
    input.value = cur ? `${cur}\n${optText}` : optText;
    chatDrafts.set(draftKey, input.value);
    writeDraft(draftStorage, draftLsKey, input.value);
    adjustInputHeight();
    updateInputCounter();
    input.focus();
  }

  async function handleContinue(assistantIndex) {
    selectedOptionNumbers = [];
    syncActionOptionUi();
    await sendController.continue(assistantIndex);
  }

  async function handleRefresh(assistantIndex) {
    if (sendController.isGenerating()) {
      alert('请等待当前生成完成后再刷新');
      return;
    }

    // 只允许刷新最近一次回复（更老的回复可能已进入短期记忆，刷新会造成记忆断层）
    if (assistantIndex !== currentChat.messages.length - 1) {
      alert('只能刷新最近一次回复');
      return;
    }

    // 找到前一条 user 消息
    let userIndex = -1;
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (currentChat.messages[i].role === 'user') {
        userIndex = i;
        break;
      }
    }

    if (userIndex === -1) {
      alert('找不到对应的用户消息，无法刷新');
      return;
    }

    if (!confirm('再生成一稿？原来的会留下，可以用 ◀ ▶ 切换。发出下一句后，没选中的稿会删掉。')) return;

    // 不删除这条回复。最近一轮还在原文窗口内、尚未进入短期记忆。
    // 旧正文收进候选，新稿写回同一条消息。
    const assistantMsg = currentChat.messages[assistantIndex];
    selectedOptionNumbers = [];
    syncActionOptionUi();
    beginNewSwipe(assistantMsg);
    assistantMsg.content = 'AI 正在输入…';
    syncActiveSwipe(assistantMsg);

    // 重新生成（不算新一轮，不触发短期记忆总结）。
    // generate 一开始就会置 isGenerating，中间不能先 await，否则翻稿会写进还没锁定的新槽。
    await sendController.generate(userIndex, { reuseMessage: assistantMsg });
  }

  // 对话分支：该条及之前的消息 + 全部记忆快照复制成新对话并跳过去，原线原样保留
  async function handleBranch(index) {
    if (sendController.isGenerating()) {
      alert('请等待当前生成完成后再分支');
      return;
    }
    if (!confirm('从这条消息开新对话？新对话包含该条及之前的全部消息与记忆快照，当前对话不受影响。')) return;
    const branched = buildBranchedChat(currentChat, index, await createUUID(), new Date().toISOString());
    await saveChat(branched);
    navigate('chat', { characterId: currentChat.characterId, chatId: branched.id });
  }

  async function handleSwipe(assistantIndex, dir) {
    if (sendController.isGenerating()) {
      alert('请等待当前生成完成后再切换');
      return;
    }
    if (assistantIndex !== currentChat.messages.length - 1) return;
    const msg = currentChat.messages[assistantIndex];
    const next = activeSwipeIndex(msg) + dir;
    if (!activateSwipe(msg, next)) return;
    selectedOptionNumbers = [];
    await saveChat(currentChat);
    renderMessages(false);
  }

  // 编辑最后一条用户消息并重发
  async function handleEditResend(userIndex) {
    if (sendController.isGenerating()) {
      alert('请等待当前生成完成后再编辑');
      return;
    }
    const userMsg = currentChat.messages[userIndex];
    if (!userMsg || userMsg.role !== 'user') return;
    openMessageEditorWithResend(userMsg, userIndex);
  }

  function openMessageEditorWithResend(msg, userIndex) {
    const existing = document.querySelector('.edit-resend-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay edit-resend-overlay';
    overlay.innerHTML = `
      <div class="modal" style="width: 680px; max-width: 90vw;">
        <div class="modal-header">
          <h2>编辑并重发</h2>
          <button class="btn btn-ghost btn-icon" id="btn-close-edit-resend">${icon('x', { size: 16 })}</button>
        </div>
        <div class="modal-body">
          <textarea class="form-textarea" id="edit-resend-text" style="min-height: 200px; font-family: inherit;">${escapeHtml(msg.content)}</textarea>
          <div class="form-hint" style="margin-top:6px;">保存后将删除此条之后的所有消息并重新生成回复。</div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" id="btn-cancel-edit-resend">取消</button>
          <button class="btn btn-primary" id="btn-confirm-edit-resend">保存并重发</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const textarea = document.getElementById('edit-resend-text');
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    function closeEditor() { overlay.remove(); }

    document.getElementById('btn-close-edit-resend').addEventListener('click', closeEditor);
    document.getElementById('btn-cancel-edit-resend').addEventListener('click', closeEditor);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeEditor(); });

    document.getElementById('btn-confirm-edit-resend').addEventListener('click', async () => {
      const newContent = textarea.value.trim();
      if (!newContent) return;

      msg.content = newContent;
      msg.timestamp = new Date().toISOString();
      truncateMemoryForResend(currentChat, msg);
      // 删除该用户消息之后的所有消息（旧的 AI 回复）
      currentChat.messages.splice(userIndex + 1);

      closeEditor();
      await saveChat(currentChat);
      renderMessages();
      // 重新生成（不计新轮，不触发记忆总结）
      await sendController.generate(userIndex);
    });
  }

  stopBtn.addEventListener('click', () => {
    sendController.stop();
  });

  // 手动刷新当前对话
  document.getElementById('btn-refresh-chat').addEventListener('click', refreshCurrentChat);

  // 对话选择器
  document.getElementById('chat-selector').addEventListener('change', (e) => {
    navigate('chat', { characterId: character.id, chatId: e.target.value });
  });

  // 新建对话
  document.getElementById('btn-new-chat').addEventListener('click', async () => {
    const newChat = await createNewChat(character);
    navigate('chat', { characterId: character.id, chatId: newChat.id });
  });

  // 重置对话
  document.getElementById('btn-reset-chat').addEventListener('click', async () => {
    if (!confirm('确定要重置当前对话吗？所有聊天记录、原文索引与当前状态将被清除，并重新输出开场白。')) return;

    currentChat.messages = [];
    currentChat.memory.shortTerm = [];
    currentChat.memory.archive = [];
    currentChat.memory.state = emptyMemoryState();
    currentChat.memory.recallLog = [];
    currentChat.memory.engineStartedAt = new Date().toISOString();
    currentChat.sideStories = [];
    delete currentChat.memory.shortTermBatchCounter;
    if (character.greeting) {
      currentChat.messages.push({
        role: 'assistant',
        content: character.greeting,
        timestamp: new Date().toISOString()
      });
    }
    selectedOptionNumbers = [];
    await saveChat(currentChat);
    syncSideStoryFab();
    renderMessages();
  });

  function openAuthorNoteEditor() {
    const existing = document.querySelector('.author-note-overlay');
    if (existing) existing.remove();
    const note = normalizeAuthorNote(currentChat.authorNote);
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay author-note-overlay';
    overlay.innerHTML = `
      <div class="modal" style="width: 640px; max-width: 92vw;">
        <div class="modal-header">
          <h2>作者注释</h2>
          <button class="btn btn-ghost btn-icon" id="btn-close-author-note">${icon('x', { size: 16 })}</button>
        </div>
        <div class="modal-body">
          <textarea class="form-textarea" id="author-note-text" style="min-height: 140px; font-family: inherit;" placeholder="例如：这轮她在冷战，禁止当场和好。">${escapeHtml(note.text)}</textarea>
          <div class="form-hint" style="margin-top:8px;">不写进聊天记录，也不进记忆。每次发送时再插进请求。不改原文的话，会按频率一直送。</div>
          <div class="chat-tools-row" style="margin-top:12px;">
            <span class="chat-round-bar-label">深度</span>
            <input type="number" class="chat-round-jump-input" id="author-note-depth" min="0" max="20" value="${note.depth}">
            <span class="chat-round-bar-label">频率</span>
            <input type="number" class="chat-round-jump-input" id="author-note-frequency" min="0" max="50" value="${note.frequency}">
          </div>
          <div class="form-hint" style="margin-top:6px;">深度 0 = 放在最末尾，离本次生成最近。深度 4 = 后面还留 4 条消息。频率 1 = 每轮都送，4 = 第 4、8、12… 轮才送，0 = 暂停但保留原文。</div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" id="btn-clear-author-note">清空</button>
          <button class="btn btn-primary" id="btn-save-author-note">保存</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    function closeEditor() { overlay.remove(); }
    document.getElementById('btn-close-author-note').addEventListener('click', closeEditor);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeEditor(); });

    async function saveNote(text) {
      const depth = parseInt(document.getElementById('author-note-depth').value, 10);
      const frequency = parseInt(document.getElementById('author-note-frequency').value, 10);
      const saved = normalizeAuthorNote({ text, depth, frequency });
      if (!saved.text) delete currentChat.authorNote;
      else currentChat.authorNote = saved;
      await saveChat(currentChat);
      closeEditor();
    }

    document.getElementById('btn-clear-author-note').addEventListener('click', () => saveNote(''));
    document.getElementById('btn-save-author-note').addEventListener('click', () => {
      saveNote(document.getElementById('author-note-text').value);
    });
  }

  document.getElementById('btn-author-note').addEventListener('click', openAuthorNoteEditor);
  document.getElementById('btn-tool-sidestory').addEventListener('click', () => {
    toolsPanel.classList.add('hidden');
    document.getElementById('btn-tools')?.classList.remove('active');
    openSideStory();
  });
  document.getElementById('btn-tool-director').addEventListener('click', async () => {
    const cfg = await getConfig().catch(() => null);
    if (!cfg) return;
    if (!cfg.behavior || typeof cfg.behavior !== 'object') cfg.behavior = {};
    const next = !(cfg.behavior.directorBriefEnabled === true);
    cfg.behavior.directorBriefEnabled = next;
    await saveConfig(cfg).catch(() => {});
    await syncSideStoryFab();
    showMemoryStatus(
      next ? '已开启发送前「执行导演简报」（与召回并发，可能增加数秒等待）' : '已关闭发送前「执行导演简报」',
      next ? 'success' : 'info',
      { duration: 3000 }
    );
  });

  // 编辑记忆
  document.getElementById('btn-memory').addEventListener('click', () => {
    openMemoryEditor(currentChat, character, renderMessages);
  });

  // 上下文构成透视
  document.getElementById('btn-context-inspector').addEventListener('click', () => {
    const inputEl = document.getElementById('chat-input');
    openContextInspectorModal({
      chat: currentChat,
      character,
      draftText: inputEl ? inputEl.value : '',
      webSearchRef: mountedSearch ? mountedSearch.brief : ''
    });
  });

  // 编辑角色
  document.getElementById('btn-edit-char').addEventListener('click', () => {
    navigate('edit', { characterId: character.id });
  });

  // 删除当前对话
  document.getElementById('btn-delete-chat').addEventListener('click', async () => {
    if (confirm('确定要删除当前对话吗？')) {
      await deleteChat(character.id, currentChat.id);
      navigate('chat', { characterId: character.id, chatId: null });
    }
  });
}
