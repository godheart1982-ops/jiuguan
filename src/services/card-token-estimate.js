import { countTokens } from '../utils/tokenizer.js';
import { getCharacterModules, buildOffscreenRosterBlock } from './card-modules.js';
import { EVENT_SYSTEM_RULE, RANDOM_NPC_RULE } from './narrative-rules.js';
import { resolveCardPrompt } from './prompt-library.js';
import {
  normalizeEntry,
  normalizeWorldBookSettings,
  activateWorldBookEntries,
  partitionDefaultWorldBookEntries,
  formatWorldBookBlock
} from './world-book.js';

function buildMainControlBlock(character) {
  const mc = (character && character.mainControl) || {};
  const name = String(mc.name || '').trim();
  const desc = String(mc.description || '').trim();
  if (!name && !desc) return '';
  let text = '【主控信息】';
  if (name) text += '\n主控名称：' + name;
  if (desc) text += '\n' + desc;
  return text;
}

function buildOutputFormatBlock(resolvedOutputFormat) {
  if (!resolvedOutputFormat) return '';
  let block = '【输出格式要求】\n你必须严格按照以下 Markdown 格式回复：\n\n' + resolvedOutputFormat;
  const headings = [];
  const headingRegex = /^>###\s*(.+)$/gm;
  let match;
  while ((match = headingRegex.exec(resolvedOutputFormat)) !== null) {
    headings.push(match[1].trim());
  }
  if (headings.length > 0) {
    block += '\n\n【模块顺序清单】回复必须按顺序包含以下 ' + headings.length + ' 个模块，缺一不可：\n' +
      headings.map((h, i) => `${i + 1}. ${h}`).join('\n');
    block += '\n\n【收尾强制校验】输出完正文后，最后一步必须完整输出模块「' + headings[headings.length - 1] + '」。' +
      '如果因长度限制无法完成，请优先压缩正文，但绝对不允许删除、省略或截断该模块。';
  }
  block += '\n\n【强制要求】在输出回复前，请再次仔细阅读并核对上面的输出格式与模块顺序清单。' +
    '回复时必须严格、完整、逐条地按照该格式执行，不得省略、合并或跳过任何模块。';
  return block;
}

/**
 * 预估角色卡每轮常驻进入 system prompt 的 token 消耗（与 buildMessages 拼接规则保持一致）。
 * 不含全局反 AI 腔/插图规则与对话历史记忆；开场白单独返回 greetingTokens，不计入 totalTokens。
 */
export function estimateCharacterContextTokens(character, { config = {}, worldBooks = [] } = {}) {
  const draft = character || {};

  const bgRaw = String(draft.background || '').trim();
  const bgBlock = bgRaw ? ('【背景设定】\n' + bgRaw) : '';

  const roleModules = getCharacterModules(draft);
  const roleModulesBlock = roleModules.map((text) => '【角色设定】\n' + text).join('\n\n');

  const mainControlBlock = buildMainControlBlock(draft);
  const offscreenBlock = buildOffscreenRosterBlock(draft);

  // 世界书：统计每轮常驻激活（含常驻递归）与未激活的关键词条目
  let wbRegularBlock = '';
  let wbFinalBlock = '';
  let worldBookKeywordCount = 0;
  let worldBookKeywordTokens = 0;
  const wbSettings = normalizeWorldBookSettings(draft.worldBook);
  if (wbSettings.enabled) {
    const bookMap = new Map((Array.isArray(worldBooks) ? worldBooks : []).map((b) => [b && b.id, b]));
    const pool = [];
    for (let i = 0; i < wbSettings.entries.length; i++) {
      const e = normalizeEntry(wbSettings.entries[i]);
      if (!e) continue;
      pool.push({
        ...e,
        uid: 'char:' + (e.id || i),
        source: 'character'
      });
    }
    for (const bookId of wbSettings.boundBookIds) {
      const book = bookMap.get(bookId);
      if (!book || !Array.isArray(book.entries)) continue;
      for (const raw of book.entries) {
        const e = normalizeEntry(raw);
        if (!e || !e.id) continue;
        pool.push({
          ...e,
          uid: 'book:' + bookId + ':' + e.id,
          source: book.name || bookId
        });
      }
    }
    const selected = activateWorldBookEntries(pool, [], '', wbSettings);
    const selectedIds = new Set(selected.map((e) => e.uid));
    const { regular, finalEntries } = partitionDefaultWorldBookEntries(selected);
    wbRegularBlock = formatWorldBookBlock(regular);
    wbFinalBlock = finalEntries.map((entry) => String(entry.content || '').trim()).filter(Boolean).join('\n\n');

    const keywordContents = [];
    for (const entry of pool) {
      if (!entry || entry.enabled === false || !String(entry.content || '').trim()) continue;
      if (!entry.constant && !selectedIds.has(entry.uid)) {
        worldBookKeywordCount++;
        keywordContents.push(String(entry.content || '').trim());
      }
    }
    worldBookKeywordTokens = countTokens(keywordContents.join('\n'));
  }
  const wbConstantJoined = [wbRegularBlock, wbFinalBlock].filter(Boolean).join('\n\n');

  const narrativeEnabled = draft.enableRandomNarrative !== false;
  const narrativeBlock = narrativeEnabled
    ? ('【叙事规则：事件系统】\n' + EVENT_SYSTEM_RULE + '\n\n【叙事规则：随机 NPC 生成】\n' + RANDOM_NPC_RULE)
    : '';

  const cfgApi = (config && config.api) || {};
  const nativeThinking = cfgApi.format === 'anthropic'
    && cfgApi.reasoningEffort && cfgApi.reasoningEffort !== 'off';
  const thinkingOn = !!(cfgApi.enableThinking === true) && !nativeThinking;
  const resolvedThinking = resolveCardPrompt(draft, config, 'thinkingFormat');
  const thinkingBlock = resolvedThinking
    ? ('【思考过程】\n回复正文之前，你必须先按以下要求输出思考过程：\n\n' + resolvedThinking)
    : '';
  const thinkingActive = Boolean(thinkingOn && thinkingBlock);
  const thinkingConfiguredTokens = countTokens(thinkingBlock);

  const resolvedOutput = resolveCardPrompt(draft, config, 'outputFormat');
  const outputBlock = buildOutputFormatBlock(resolvedOutput);

  const injectedParts = [
    bgBlock,
    roleModulesBlock,
    mainControlBlock,
    offscreenBlock,
    wbRegularBlock,
    narrativeBlock,
    thinkingActive ? thinkingBlock : '',
    outputBlock,
    wbFinalBlock
  ].filter(Boolean);

  const totalTokens = countTokens(injectedParts.join('\n\n'));
  const greetingTokens = countTokens(String(draft.greeting || '').trim());

  return {
    totalTokens,
    greetingTokens,
    roleModuleCount: roleModules.length,
    narrativeEnabled,
    worldBookEnabled: wbSettings.enabled,
    worldBookKeywordCount,
    worldBookKeywordTokens,
    thinkingActive,
    thinkingConfiguredTokens,
    breakdown: {
      background: countTokens(bgBlock),
      characterModules: countTokens(roleModulesBlock),
      mainControl: countTokens(mainControlBlock),
      offscreenRoles: countTokens(offscreenBlock),
      worldBookConstant: countTokens(wbConstantJoined),
      narrativeRules: countTokens(narrativeBlock),
      thinkingFormat: thinkingActive ? thinkingConfiguredTokens : 0,
      outputFormat: countTokens(outputBlock)
    }
  };
}
