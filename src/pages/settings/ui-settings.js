import { getConfig, saveConfig } from '../../services/storage.js';
import { icon } from '../../utils/icons.js';
import { escapeHtml, applyFontSize, applyTheme, normalizeTheme, THEMES } from './settings-shared.js';
import {
  ACCENT_OPTIONS,
  BUBBLE_OPTIONS,
  CHAT_FONT_OPTIONS,
  CHAT_WIDTH_OPTIONS,
  ENTER_OPTIONS,
  LINE_HEIGHT_OPTIONS,
  normalizeUiPrefs,
  applyUiPrefs
} from '../../utils/ui-prefs.js';

function renderSelect(id, options, selectedId) {
  const optionHtml = options
    .map((o) => `<option value="${o.id}"${o.id === selectedId ? ' selected' : ''}>${escapeHtml(o.name)}</option>`)
    .join('');
  return `<select class="form-select" id="${id}">${optionHtml}</select>`;
}

export async function renderUiSettingsModal() {
  const existing = document.getElementById('ui-settings-modal');
  if (existing) existing.remove();

  const config = await getConfig();
  const ui = config.ui || { fontSize: 14, theme: 'tavern' };
  const initialTheme = normalizeTheme(ui.theme);
  const initialFontSize = ui.fontSize || 14;
  let selectedTheme = initialTheme;
  let prefs = normalizeUiPrefs(ui);
  const initialPrefs = { ...prefs };

  const themeCardsHtml = THEMES.map((t) => {
    const activeClass = t.id === selectedTheme ? ' active' : '';
    const dots = t.swatches
      .map((c) => `<span class="theme-swatch-dot" style="background:${c}"></span>`)
      .join('');
    return `
      <button type="button" class="theme-card${activeClass}" data-theme-id="${t.id}">
        <div class="theme-swatch-row">${dots}</div>
        <div class="theme-card-name">${escapeHtml(t.name)}</div>
        <div class="theme-card-desc">${escapeHtml(t.desc)}</div>
      </button>
    `;
  }).join('');

  const accentSwatchesHtml = ACCENT_OPTIONS.map((a) => `
      <button type="button" class="accent-swatch${a.id === prefs.accent ? ' active' : ''}" data-accent-id="${a.id}" title="${escapeHtml(a.name)}" aria-label="${escapeHtml(a.name)}" style="--swatch: ${a.swatch}"></button>
    `).join('');

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'ui-settings-modal';

  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <h2>界面设置</h2>
        <button class="btn btn-ghost btn-icon" id="btn-close-ui-settings">${icon('x', { size: 16 })}</button>
      </div>
      <div class="modal-body">
        <div class="form-section" style="margin-top: 0; padding-top: 0; border-top: none;">
          <div class="form-section-title">外观主题</div>
          <div class="form-group">
            <label class="form-label">界面主题（点击实时预览，保存后生效）</label>
            <div class="theme-picker-grid" id="setting-theme-picker">
              ${themeCardsHtml}
            </div>
            <div class="form-hint" style="margin-top: 8px;">选择「跟随系统」后，每次启动 App 及系统切换深/浅色模式时，都会自动切换为羊皮纸浅色或暗夜酒馆深色。</div>
          </div>
          <div class="form-group">
            <label class="form-label">强调色</label>
            <div class="accent-picker" id="setting-accent-picker">
              ${accentSwatchesHtml}
            </div>
            <div class="form-hint">作用于按钮、高亮与光晕；「琥珀」为各主题默认色。</div>
          </div>
        </div>

        <div class="form-section">
          <div class="form-section-title">聊天排版</div>
          <div class="form-group">
            <label class="form-label" for="setting-chat-font">聊天字体</label>
            ${renderSelect('setting-chat-font', CHAT_FONT_OPTIONS, prefs.chatFont)}
            <div class="form-hint">无衬线利落，衬线更有书卷感；只影响聊天正文，不影响界面文字。</div>
          </div>
          <div class="form-group">
            <label class="form-label" for="setting-line-height">正文行距</label>
            ${renderSelect('setting-line-height', LINE_HEIGHT_OPTIONS, prefs.lineHeight)}
          </div>
          <div class="form-group">
            <label class="form-label" for="setting-chat-width">聊天栏宽度</label>
            ${renderSelect('setting-chat-width', CHAT_WIDTH_OPTIONS, prefs.chatWidth)}
            <div class="form-hint">宽屏下限制阅读宽度，长段落不再铺满整行；「全宽」保持旧版铺满效果。</div>
          </div>
          <div class="form-group">
            <label class="form-label" for="setting-bubble">气泡风格</label>
            ${renderSelect('setting-bubble', BUBBLE_OPTIONS, prefs.bubble)}
            <div class="form-hint">「通栏」会去掉 AI 回复的底色与边框，只保留用户气泡。</div>
          </div>
        </div>

        <div class="form-section">
          <div class="form-section-title">输入</div>
          <div class="form-group">
            <label class="form-label" for="setting-enter-behavior">回车键行为</label>
            ${renderSelect('setting-enter-behavior', ENTER_OPTIONS, prefs.enterBehavior)}
            <div class="form-hint">「自动」= 实体键盘回车发送、触屏软键盘回车换行，避免手机上误触发送。</div>
          </div>
        </div>

        <div class="form-section">
          <div class="form-section-title">排版</div>
          <div class="form-group">
            <label class="form-label">字体大小（px）</label>
            <input class="form-input" id="setting-font-size" type="number" min="10" max="24" step="1" value="${initialFontSize}">
            <div class="form-hint">聊天界面和全局文字大小，范围 10–24px，默认 14px</div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" id="btn-cancel-ui-settings">取消</button>
        <button class="btn btn-primary" id="btn-save-ui-settings">保存</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  function previewPrefs() {
    applyUiPrefs(prefs);
  }

  const themePicker = overlay.querySelector('#setting-theme-picker');
  if (themePicker) {
    themePicker.querySelectorAll('.theme-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedTheme = normalizeTheme(btn.dataset.themeId);
        themePicker.querySelectorAll('.theme-card').forEach((el) => {
          el.classList.toggle('active', el.dataset.themeId === selectedTheme);
        });
        applyTheme(selectedTheme);
      });
    });
  }

  const accentPicker = overlay.querySelector('#setting-accent-picker');
  if (accentPicker) {
    accentPicker.querySelectorAll('.accent-swatch').forEach((btn) => {
      btn.addEventListener('click', () => {
        prefs.accent = btn.dataset.accentId;
        accentPicker.querySelectorAll('.accent-swatch').forEach((el) => {
          el.classList.toggle('active', el.dataset.accentId === prefs.accent);
        });
        previewPrefs();
      });
    });
  }

  const prefSelects = [
    ['setting-chat-font', 'chatFont'],
    ['setting-line-height', 'lineHeight'],
    ['setting-chat-width', 'chatWidth'],
    ['setting-bubble', 'bubble'],
    ['setting-enter-behavior', 'enterBehavior']
  ];
  for (const [id, key] of prefSelects) {
    const el = overlay.querySelector(`#${id}`);
    if (!el) continue;
    el.addEventListener('change', () => {
      prefs[key] = el.value;
      previewPrefs();
    });
  }

  function closeModal(revert = true) {
    if (revert) {
      applyTheme(initialTheme);
      applyFontSize(initialFontSize);
      applyUiPrefs(initialPrefs);
    }
    overlay.remove();
  }

  document.getElementById('btn-close-ui-settings').addEventListener('click', () => closeModal(true));
  document.getElementById('btn-cancel-ui-settings').addEventListener('click', () => closeModal(true));
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal(true);
  });

  document.getElementById('btn-save-ui-settings').addEventListener('click', async () => {
    const fontSizeRaw = document.getElementById('setting-font-size').value.trim();
    const fontSize = fontSizeRaw ? parseInt(fontSizeRaw, 10) : 14;
    if (isNaN(fontSize) || fontSize < 10 || fontSize > 24) {
      alert('字体大小请输入 10-24 之间的数字');
      return;
    }
    const latestConfig = await getConfig();
    latestConfig.ui = {
      ...(latestConfig.ui || {}),
      ...prefs,
      fontSize,
      theme: selectedTheme
    };
    applyFontSize(fontSize);
    applyTheme(selectedTheme);
    applyUiPrefs(latestConfig.ui);
    await saveConfig(latestConfig);
    closeModal(false);
  });
}
