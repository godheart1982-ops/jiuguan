import { navigate, refreshCharacters, state, toggleGroupCollapsed } from '../app.js';
import { getAvatarDataUrl, deleteCharacter, listChats } from '../services/storage.js';
import { getCharacterModules } from '../services/card-modules.js';
import { icon } from '../utils/icons.js';
import { formatRelativeTime } from '../utils/relative-time.js';

const DEFAULT_GROUP = '未分组';

function getGroupName(char) {
  return (char.group || '').trim() || DEFAULT_GROUP;
}

function groupCharacters(characters) {
  const map = new Map();
  for (const char of characters) {
    const name = getGroupName(char);
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(char);
  }
  const sorted = [...map.entries()].sort((a, b) => {
    if (a[0] === DEFAULT_GROUP) return 1;
    if (b[0] === DEFAULT_GROUP) return -1;
    return a[0].localeCompare(b[0], 'zh-CN');
  });
  return new Map(sorted);
}

export async function renderHome(container) {
  container.innerHTML = '';
  installCardMenuCloser();

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = `
    <h1 class="page-title">角色卡</h1>
    <div class="page-actions">
      <button class="btn btn-primary" id="btn-create-char">${icon('plus', { size: 16 })}<span>新建角色</span></button>
    </div>
  `;
  container.appendChild(header);

  if (state.characters.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <div class="icon">${icon('beer', { size: 44 })}</div>
      <h3>还没有角色卡</h3>
      <p>点击右上角“新建角色”开始创建你的第一个 AI 角色吧。</p>
    `;
    container.appendChild(empty);
  } else {
    const groups = groupCharacters(state.characters);
    // 每张卡的「最近对话」并行读会话索引（只读 .meta.json，不读正文）
    const lastChatTimes = new Map(await Promise.all(
      state.characters.map(async (char) => [char.id, await getLastChatTime(char.id)])
    ));
    for (const [groupName, chars] of groups) {
      const collapsed = state.collapsedGroups.has(groupName);

      const section = document.createElement('section');
      section.className = 'character-group';

      const groupHeader = document.createElement('div');
      groupHeader.className = 'character-group-header';
      const toggle = document.createElement('span');
      toggle.className = 'group-toggle';
      toggle.innerHTML = icon(collapsed ? 'chevronRight' : 'chevronDown', { size: 14 });
      const title = document.createElement('span');
      title.className = 'group-title';
      title.textContent = groupName;
      const count = document.createElement('span');
      count.className = 'group-count';
      count.textContent = String(chars.length);
      groupHeader.appendChild(toggle);
      groupHeader.appendChild(title);
      groupHeader.appendChild(count);
      groupHeader.addEventListener('click', () => toggleGroupCollapsed(groupName));
      section.appendChild(groupHeader);

      const grid = document.createElement('div');
      grid.className = 'character-grid character-group-content' + (collapsed ? ' collapsed' : '');
      for (const char of chars) {
        const card = await createCharacterCard(char, lastChatTimes.get(char.id));
        grid.appendChild(card);
      }
      section.appendChild(grid);
      container.appendChild(section);
    }
  }

  document.getElementById('btn-create-char').addEventListener('click', () => {
    navigate('edit', { characterId: null });
  });
}

async function createCharacterCard(char, lastChatAt) {
  const card = document.createElement('div');
  card.className = 'character-card';

  const avatarUrl = char.avatarDataUrl || await getAvatarDataUrl(char.avatar) || defaultAvatarUrl();

  const firstModule = getCharacterModules(char)[0] || '';
  const desc = firstModule ? firstModule.slice(0, 80) + (firstModule.length > 80 ? '...' : '') : '暂无描述';
  const relative = lastChatAt ? formatRelativeTime(lastChatAt) : '';
  const metaText = relative ? `最近对话 ${relative}` : '暂无对话';

  card.innerHTML = `
    <img class="card-cover" src="${avatarUrl}" alt="${char.name}">
    <button class="card-more" type="button" aria-haspopup="true" aria-expanded="false" aria-label="更多操作" title="更多操作">${icon('more', { size: 16 })}</button>
    <div class="card-body">
      <h3 class="card-title">${escapeHtml(char.name)}</h3>
      <div class="card-desc">${escapeHtml(desc)}</div>
      <div class="card-meta">${escapeHtml(metaText)}</div>
      <div class="card-actions">
        <button class="btn btn-primary btn-chat" data-id="${char.id}">聊天</button>
      </div>
    </div>
    <div class="card-menu" role="menu">
      <button class="card-menu-item" type="button" role="menuitem" data-action="edit">${icon('edit', { size: 15 })}<span>编辑</span></button>
      <button class="card-menu-item danger" type="button" role="menuitem" data-action="delete">${icon('trash', { size: 15 })}<span>删除</span></button>
    </div>
  `;

  // 点击卡片（大图区域）直接进入聊天
  card.addEventListener('click', () => {
    navigate('chat', { characterId: char.id });
  });

  card.querySelector('.btn-chat').addEventListener('click', (e) => {
    e.stopPropagation();
    navigate('chat', { characterId: char.id });
  });

  const moreBtn = card.querySelector('.card-more');
  const menu = card.querySelector('.card-menu');

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = !menu.classList.contains('open');
    closeCardMenus();
    if (willOpen) {
      menu.classList.add('open');
      moreBtn.setAttribute('aria-expanded', 'true');
    }
  });

  // 菜单内的点击不触发卡片跳转
  menu.addEventListener('click', (e) => e.stopPropagation());

  menu.querySelector('[data-action="edit"]').addEventListener('click', () => {
    closeCardMenus();
    navigate('edit', { characterId: char.id });
  });

  menu.querySelector('[data-action="delete"]').addEventListener('click', async () => {
    closeCardMenus();
    if (confirm(`确定要删除角色“${char.name}”吗？相关的聊天记录也会被删除。`)) {
      await deleteCharacter(char.id);
      await refreshCharacters();
      navigate('home');
    }
  });

  return card;
}

function defaultAvatarUrl() {
  return 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22%3E%3Crect width=%22100%22 height=%22100%22 fill=%22%232a2a32%22/%3E%3Ctext x=%2250%22 y=%2255%22 font-size=%2240%22 text-anchor=%22middle%22 fill=%22%23888%22%3E👤%3C/text%3E%3C/svg%3E';
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// 卡片「⋯」菜单：同一时间只开一个，点空白处或按 Esc 关闭
let cardMenuCloserInstalled = false;

function closeCardMenus() {
  document.querySelectorAll('.character-card .card-menu.open').forEach((menu) => {
    menu.classList.remove('open');
    const btn = menu.parentElement && menu.parentElement.querySelector('.card-more');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
}

function installCardMenuCloser() {
  if (cardMenuCloserInstalled) return;
  cardMenuCloserInstalled = true;
  document.addEventListener('click', () => closeCardMenus());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCardMenus();
  });
}

// 最近一次对话时间：只读会话索引（.meta.json），不读正文；无会话或读取失败返回 null
async function getLastChatTime(characterId) {
  try {
    const chats = await listChats(characterId);
    return chats.length ? chats[0].updatedAt : null;
  } catch {
    return null;
  }
}
