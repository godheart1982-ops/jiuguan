// 设置中心：一个弹窗承载四个设置页（API / 界面 / 插图 / 其他），顶部标签页切换 + 当前标签页设置项搜索。
//
// 复用方式：四个设置页的渲染函数一行不改。中心在页面渲染完成后「接管」它的内容——
// 把它的 .modal-body / .modal-footer 子节点搬进中心，摘掉它自己的 overlay，
// 再把 overlay.remove() 换成「关闭设置中心」，于是页面原有的保存 / 取消 / 预览回滚逻辑照旧生效。
// 同一时间只挂载一个标签页，避免各页全局 getElementById 互相串台。

import { renderApiSettingsModal } from './api-settings.js';
import { renderUiSettingsModal } from './ui-settings.js';
import { renderImageSettingsModal } from './image-settings.js';
import { renderOtherSettingsModal } from './other-settings.js';
import { escapeHtml } from './settings-shared.js';
import { icon } from '../../utils/icons.js';

// wide：内容多的标签页用 720px 档，界面 / 其他保持 540px（建议 2 的宽度分档）
const TABS = [
  { id: 'api', label: 'API', iconName: 'server', modalId: 'settings-modal', cancelId: 'btn-cancel-settings', render: renderApiSettingsModal, wide: true },
  { id: 'ui', label: '界面', iconName: 'palette', modalId: 'ui-settings-modal', cancelId: 'btn-cancel-ui-settings', render: renderUiSettingsModal, wide: false },
  { id: 'image', label: '插图', iconName: 'image', modalId: 'image-settings-modal', cancelId: 'btn-cancel-image-settings', render: renderImageSettingsModal, wide: true },
  { id: 'other', label: '其他', iconName: 'sliders', modalId: 'other-settings-modal', cancelId: 'btn-cancel-other-settings', render: renderOtherSettingsModal, wide: false }
];

// 可被搜索过滤的最小单元：表单项、顶层提示文字、测速记录块
const UNIT_SELECTOR = '.form-group, .form-hint, .st-records';

export async function renderSettingsCenter(initialTab = 'api') {
  const existing = document.getElementById('settings-center-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay settings-center-overlay';
  overlay.id = 'settings-center-modal';

  overlay.innerHTML = `
    <div class="modal settings-center-dialog" id="settings-center-dialog">
      <div class="modal-header">
        <h2>设置中心</h2>
        <button class="btn btn-ghost btn-icon" id="btn-close-settings-center" aria-label="关闭设置中心">${icon('x', { size: 16 })}</button>
      </div>
      <div class="settings-center-tabs" role="tablist">
        ${TABS.map((tab) => `
          <button type="button" class="settings-center-tab" role="tab" data-tab="${tab.id}" aria-selected="false">
            ${icon(tab.iconName, { size: 16 })}<span>${escapeHtml(tab.label)}</span>
          </button>`).join('')}
      </div>
      <div class="settings-center-search">
        <input class="form-input" id="settings-center-search" type="search" placeholder="搜索当前标签页的设置项…" autocomplete="off">
        <span class="settings-center-search-count" id="settings-center-search-count"></span>
      </div>
      <div class="modal-body settings-center-body" id="settings-center-body"></div>
      <div class="modal-footer settings-center-footer" id="settings-center-footer"></div>
    </div>
  `;

  document.body.appendChild(overlay);

  const dialog = overlay.querySelector('#settings-center-dialog');
  const bodyEl = overlay.querySelector('#settings-center-body');
  const footerEl = overlay.querySelector('#settings-center-footer');
  const searchEl = overlay.querySelector('#settings-center-search');
  const countEl = overlay.querySelector('#settings-center-search-count');
  const tabBtns = Array.from(overlay.querySelectorAll('.settings-center-tab'));

  let currentTab = null;
  let initialSignature = '';
  let closing = false;
  let suppressPageClose = false;
  let openState = new WeakMap();

  function setActiveTabUI(tabId) {
    tabBtns.forEach((btn) => {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  // 表单快照：切换标签页前判断有没有未保存的修改
  function signature() {
    const parts = [];
    bodyEl.querySelectorAll('input, textarea, select').forEach((el, idx) => {
      const value = (el.type === 'checkbox' || el.type === 'radio') ? String(el.checked) : el.value;
      parts.push(`${idx}|${el.id || el.name || ''}|${el.type}|${value}`);
    });
    bodyEl.querySelectorAll('.theme-card.active, .accent-swatch.active').forEach((el) => {
      parts.push(`active|${el.dataset.themeId || el.dataset.accentId || ''}`);
    });
    return parts.join('\n');
  }

  function isDirty() {
    return initialSignature !== '' && signature() !== initialSignature;
  }

  function unitsOf(root) {
    return Array.from(root.querySelectorAll(UNIT_SELECTOR))
      .filter((el) => !el.parentElement || !el.parentElement.closest(UNIT_SELECTOR));
  }

  // 搜索：只隐藏不匹配的单元（用 class，不覆盖页面自己管理的 inline display）
  function applySearch() {
    const keyword = (searchEl.value || '').trim().toLowerCase();
    const units = unitsOf(bodyEl);

    if (!keyword) {
      units.forEach((el) => el.classList.remove('search-hidden'));
      bodyEl.querySelectorAll('.form-section.search-hidden').forEach((el) => el.classList.remove('search-hidden'));
      bodyEl.querySelectorAll('details.form-section').forEach((sec) => {
        if (openState.has(sec)) {
          sec.open = openState.get(sec);
          openState.delete(sec);
        }
      });
      countEl.textContent = '';
      return;
    }

    units.forEach((el) => {
      const hit = (el.textContent || '').toLowerCase().includes(keyword);
      el.classList.toggle('search-hidden', !hit);
    });

    bodyEl.querySelectorAll('.form-section').forEach((sec) => {
      const titleEl = sec.querySelector(':scope > .form-section-title, :scope > summary.form-section-title');
      const titleHit = Boolean(titleEl) && (titleEl.textContent || '').toLowerCase().includes(keyword);
      if (titleHit) {
        unitsOf(sec).forEach((el) => el.classList.remove('search-hidden'));
        sec.classList.remove('search-hidden');
      } else {
        const anyVisible = unitsOf(sec).some((el) => !el.classList.contains('search-hidden'));
        sec.classList.toggle('search-hidden', !anyVisible);
      }
      if (sec.tagName === 'DETAILS' && !sec.classList.contains('search-hidden')) {
        if (!openState.has(sec)) openState.set(sec, sec.open);
        sec.open = true;
      }
    });

    const matched = units.filter((el) => !el.classList.contains('search-hidden')).length;
    countEl.textContent = matched ? `匹配 ${matched} 项` : '当前标签页无匹配项';
  }

  // 卸载当前标签页：先点它自己的「取消」，让页面回滚实时预览（界面设置会改主题/字号）
  function releaseCurrentTab() {
    if (!currentTab) return;
    const cancelBtn = footerEl.querySelector('#' + currentTab.cancelId);
    if (cancelBtn) {
      suppressPageClose = true;
      try {
        cancelBtn.click();
      } catch {
        // 页面自己的关闭逻辑出错也不影响切换
      } finally {
        suppressPageClose = false;
      }
    }
    bodyEl.innerHTML = '';
    footerEl.innerHTML = '';
    currentTab = null;
    initialSignature = '';
    openState = new WeakMap();
  }

  async function mountTab(tabId) {
    const tab = TABS.find((t) => t.id === tabId) || TABS[0];
    if (currentTab && currentTab.id === tab.id) return;
    if (currentTab && isDirty()) {
      const ok = confirm(`「${currentTab.label}」有未保存的修改，切换标签页会丢失这些修改。确定切换吗？`);
      if (!ok) return;
    }

    releaseCurrentTab();
    setActiveTabUI(tab.id);
    dialog.classList.toggle('modal-wide', tab.wide);
    bodyEl.innerHTML = '<div class="settings-center-loading">加载中…</div>';

    let pageOverlay = null;
    try {
      await tab.render();
      pageOverlay = document.getElementById(tab.modalId);
    } catch (error) {
      const stray = document.getElementById(tab.modalId);
      if (stray) stray.remove();
      const msg = error && error.message ? error.message : String(error);
      bodyEl.innerHTML = `<div class="settings-center-error">加载失败：${escapeHtml(msg)}</div>`;
      return;
    }

    if (!pageOverlay) {
      bodyEl.innerHTML = '<div class="settings-center-error">加载失败：设置页没有返回内容</div>';
      return;
    }

    const pageBody = pageOverlay.querySelector('.modal-body');
    const pageFooter = pageOverlay.querySelector('.modal-footer');
    bodyEl.innerHTML = '';
    if (pageBody) {
      while (pageBody.firstChild) bodyEl.appendChild(pageBody.firstChild);
    }
    footerEl.innerHTML = '';
    if (pageFooter) {
      while (pageFooter.firstChild) footerEl.appendChild(pageFooter.firstChild);
    }

    // 先真正摘掉页面自己的 overlay，再把它的 remove() 换成「关闭中心」：
    // 页面保存 / 取消时调用的 closeModal() 就会关掉整个设置中心。
    pageOverlay.remove();
    pageOverlay.remove = () => {
      if (suppressPageClose) return;
      closeCenter(true);
    };

    currentTab = tab;
    initialSignature = signature();
    openState = new WeakMap();
    applySearch();
  }

  // viaPage：页面自己（保存 / 取消）触发的关闭，不再点它的取消按钮，避免保存后被回滚
  function closeCenter(viaPage = false) {
    if (closing) return;
    closing = true;
    if (!viaPage && currentTab) {
      const cancelBtn = footerEl.querySelector('#' + currentTab.cancelId);
      if (cancelBtn) {
        try {
          cancelBtn.click();
        } catch {
          // 忽略页面关闭逻辑的异常
        }
      }
    }
    TABS.forEach((t) => {
      const stray = document.getElementById(t.modalId);
      if (stray) stray.remove();
    });
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape') return;
    // 有子弹窗（编辑器 / 备份选择 / 大图）时不抢 Esc
    if (document.querySelectorAll('.modal-overlay').length > 1) return;
    closeCenter();
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      mountTab(btn.dataset.tab);
    });
  });

  searchEl.addEventListener('input', applySearch);
  // 页面自己切换了服务商 / 子页签后，重新套一次过滤，避免被搜索隐藏的项该显示时显示不出来
  const reapply = () => {
    if ((searchEl.value || '').trim()) applySearch();
  };
  bodyEl.addEventListener('change', reapply);
  bodyEl.addEventListener('click', reapply);

  overlay.querySelector('#btn-close-settings-center').addEventListener('click', () => closeCenter());
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeCenter();
  });
  document.addEventListener('keydown', onKeyDown);

  await mountTab(initialTab);
}
