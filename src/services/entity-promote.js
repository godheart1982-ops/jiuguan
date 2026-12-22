// 高频新 NPC / 新地点「自动升格建卡」核心服务
// 流程：本地零成本扫描 archive/state → 精准聚合证据切片 → 副 API 按模板草拟 → 人工审稿选去向落盘
// 关键保护：
// 1. 严格区分「本卡专属世界书（关键词+防递归，0 常驻 token）」「角色卡配角模块（常驻）」「仅本对话补充设定（单档隔离）」；
// 2. 草稿严格依据正文与账本已确立事实，严禁为了有戏硬编暗线/黑料/假冲突；
// 3. 升格进角色卡配角模块并勾选加入不在场重要 NPC 名单时，若原名单为空（全自动模式），自动保留已有模块角色，避免误把原有主角/配角排除出场外模拟。

import { getConfig, createUUID } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';
import { getCharacterModules } from './card-modules.js';
import { extractCharacterNamesFromModules } from './card-studio.js';
import {
  collectCharacterWorldBookEntries,
  normalizeWorldBookSettings,
  createEmptyWorldBookEntry,
  stripStatusBlocks
} from './world-book.js';
import { readArchivedTurn } from './memory-engine.js';

export const PROMOTE_DEFAULT_THRESHOLD = 3;

export const PROMOTE_EFFORT_OPTIONS = [
  { value: 'none', label: '关闭思考（none，最快）' },
  { value: 'low', label: '低（low，推荐）' },
  { value: 'high', label: '高（high，更细）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

const GENERIC_CHAR_NAMES = new Set([
  '主控', '玩家', '我', '你', '他', '她', '它', '自己', '本人', '旁白', '系统',
  '路人', '陌生人', '众人', '所有人', '大家', '服务员', '店员', '前台', '保安',
  '司机', '外卖员', '快递员', '医生', '护士', '警察', '老板', '老板娘',
  '同事', '同学', '邻居', '朋友', '客人', '顾客', '男子', '女子', '男人', '女人',
  '中年男人', '中年女人', '年轻男子', '年轻女子', '未知', '无', '暂无', '无人'
]);

const GENERIC_LOCATION_NAMES = new Set([
  '无', '暂无', '未知', '当前场景', '当前地点', '现场', '原地', '室内', '室外',
  '外面', '里面', '房间', '屋里', '家中', '家里', '公司', '学校', '街头', '街上',
  '路上', '车上', '车内', '走廊', '客厅', '卧室', '卫生间', '厨房', '阳台',
  '门口', '楼下', '楼上'
]);

const CHARACTER_FIELD_LABELS = {
  core: '一句话核心',
  presence: '在场状态',
  offscreen: '最近场外状态',
  appearance: '外貌身材',
  kinks: '特殊性癖',
  sexExp: '性经历',
  outerAura: '外在气质',
  innerAura: '实际内在气质',
  relation: '关系名分',
  stage: '关系阶段',
  scores: '三轴进度',
  mood: '当前情绪',
  goal: '当前目标',
  agreement: '关系约定',
  boundaries: '亲密边界',
  knowledge: '当前知情',
  plans: '个人计划'
};

function normStr(value) {
  return String(value ?? '').trim();
}

function stripOuterQuotes(text) {
  return normStr(text).replace(/^[「『"'《〈]+|[」』"'》〉]+$/g, '').trim();
}

function dedupeStrings(items) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const val = normStr(raw);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out;
}

function parseJsonLoose(raw) {
  const text = normStr(raw);
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* continue */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fence) {
    try { return JSON.parse(fence[1].trim()); } catch { /* continue */ }
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch { /* ignore */ }
  }
  return null;
}

/** 幂等初始化 chat.memory.promoteIgnored。 */
export function ensurePromoteIgnored(memory) {
  if (!memory || typeof memory !== 'object') {
    return { characters: [], locations: [] };
  }
  const raw = memory.promoteIgnored;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    memory.promoteIgnored = { characters: [], locations: [] };
    return memory.promoteIgnored;
  }
  raw.characters = dedupeStrings(raw.characters);
  raw.locations = dedupeStrings(raw.locations);
  return raw;
}

/**
 * 规范化实体名并拆分括号别名：
 * - "林小雨（对外自称小雨）" → { name: "林小雨", aliases: ["小雨"] }
 * - "「星河酒吧」(老张的店)" → { name: "星河酒吧", aliases: ["老张的店"] }
 */
export function splitCanonicalAndAliases(rawName) {
  const cleaned = stripOuterQuotes(rawName);
  if (!cleaned) return { name: '', aliases: [] };
  const aliases = [];
  let base = cleaned;
  const parenMatch = cleaned.match(/^([^（(]+)[（(]([^）)]+)[）)]$/);
  if (parenMatch) {
    base = stripOuterQuotes(parenMatch[1]);
    const inner = normStr(parenMatch[2]);
    for (const part of inner.split(/[,，;；、/／]/)) {
      const stripped = stripOuterQuotes(
        part.replace(/^(?:对外自称|自称|花名|小名|昵称|外号|简称|原名|别名|俗称)[：:\s]*/g, '')
      );
      if (stripped && stripped.length >= 2 && stripped.length <= 20 && stripped.toLowerCase() !== base.toLowerCase()) {
        aliases.push(stripped);
      }
    }
  }
  return { name: base, aliases: dedupeStrings(aliases) };
}

/** 收集当前角色卡与世界书中已经建档的名称，避免重复提示并用于防重名撞脸。 */
export function collectRegisteredEntities(character, worldBookEntries = []) {
  const c = character || {};
  const modules = getCharacterModules(c);
  const charNamesLower = new Set();
  const locationNamesLower = new Set();
  const existingCharNames = [];
  const seenCharDisplay = new Set();

  const addDisplayChar = (raw) => {
    const { name, aliases } = splitCanonicalAndAliases(raw);
    if (!name) return;
    charNamesLower.add(name.toLowerCase());
    for (const al of aliases) charNamesLower.add(al.toLowerCase());
    if (!seenCharDisplay.has(name.toLowerCase())) {
      seenCharDisplay.add(name.toLowerCase());
      existingCharNames.push(name);
    }
  };

  if (c.mainControl && c.mainControl.name) {
    addDisplayChar(c.mainControl.name);
  }
  for (const modName of extractCharacterNamesFromModules(modules)) {
    addDisplayChar(modName);
  }

  for (const entry of Array.isArray(worldBookEntries) ? worldBookEntries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, aliases } = splitCanonicalAndAliases(entry.name || '');
    const tokens = [name, ...aliases, ...(Array.isArray(entry.keys) ? entry.keys : [])];
    for (const tok of tokens) {
      const low = normStr(tok).toLowerCase();
      if (!low) continue;
      charNamesLower.add(low);
      locationNamesLower.add(low);
    }
  }

  const existingLookalikes = [];
  const seenLook = new Set();
  for (const mod of modules) {
    const text = normStr(mod);
    if (!text) continue;
    const re = /神似(?:明星)?[：:]\s*([^\s，,。；;（(\n/｜|]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const star = stripOuterQuotes(m[1]);
      if (star && star.length >= 2 && star.length <= 16 && !/^(无|暂无|未知|待定)$/.test(star)) {
        const key = star.toLowerCase();
        if (!seenLook.has(key)) {
          seenLook.add(key);
          existingLookalikes.push(star);
        }
      }
    }
  }

  return {
    charNamesLower,
    locationNamesLower,
    existingCharNames,
    existingLookalikes
  };
}

/** 纯本地零成本扫描 archive + state，返回达到阈值且未建档的新 NPC 与新地点候选。 */
export function scanPromoteCandidates({
  archive = [],
  state = null,
  character = null,
  worldBookEntries = [],
  ignored = null,
  threshold = PROMOTE_DEFAULT_THRESHOLD
} = {}) {
  const minCount = Math.max(1, Math.trunc(Number(threshold)) || PROMOTE_DEFAULT_THRESHOLD);
  const { charNamesLower, locationNamesLower } = collectRegisteredEntities(character, worldBookEntries);
  const ignoredCharsLower = new Set(dedupeStrings(ignored?.characters).map((s) => s.toLowerCase()));
  const ignoredLocsLower = new Set(dedupeStrings(ignored?.locations).map((s) => s.toLowerCase()));

  const stateCharMap = new Map();
  for (const ch of Array.isArray(state?.characters) ? state.characters : []) {
    const { name, aliases } = splitCanonicalAndAliases(ch?.name || '');
    if (!name) continue;
    const rec = {
      name,
      core: normStr(ch?.core),
      aliases
    };
    stateCharMap.set(name.toLowerCase(), rec);
    for (const al of aliases) {
      if (!stateCharMap.has(al.toLowerCase())) stateCharMap.set(al.toLowerCase(), rec);
    }
  }

  const charStats = new Map();
  const locStats = new Map();

  const touchStat = (map, rawName, round, roundKey, isGenericSet, registeredLower, ignoredLower) => {
    const { name, aliases } = splitCanonicalAndAliases(rawName);
    if (!name || name.length < 2 || name.length > 24) return;
    if (isGenericSet.has(name)) return;
    const lowerAll = [name.toLowerCase(), ...aliases.map((a) => a.toLowerCase())];
    if (lowerAll.some((k) => registeredLower.has(k) || ignoredLower.has(k))) return;

    const mapKey = name.toLowerCase();
    let stat = map.get(mapKey);
    if (!stat) {
      stat = {
        name,
        aliases: new Set(),
        rounds: new Set(),
        firstRound: Number.isFinite(round) ? round : null,
        lastRound: Number.isFinite(round) ? round : null
      };
      map.set(mapKey, stat);
    }
    for (const al of aliases) stat.aliases.add(al);
    stat.rounds.add(roundKey);
    if (Number.isFinite(round)) {
      stat.firstRound = stat.firstRound === null ? round : Math.min(stat.firstRound, round);
      stat.lastRound = stat.lastRound === null ? round : Math.max(stat.lastRound, round);
    }
  };

  const list = Array.isArray(archive) ? archive : [];
  list.forEach((entry, idx) => {
    if (!entry || !entry.index) return;
    const roundNum = Number.isFinite(Number(entry.round)) ? Number(entry.round) : null;
    const roundKey = normStr(entry.turnId) || (roundNum !== null ? `r:${roundNum}` : `i:${idx}`);
    const chars = Array.isArray(entry.index.characters) ? entry.index.characters : [];
    for (const chName of chars) {
      touchStat(charStats, chName, roundNum, roundKey, GENERIC_CHAR_NAMES, charNamesLower, ignoredCharsLower);
    }
    const loc = normStr(entry.index.location);
    if (loc) {
      touchStat(locStats, loc, roundNum, roundKey, GENERIC_LOCATION_NAMES, locationNamesLower, ignoredLocsLower);
    }
  });

  const finalize = (map, kind) => {
    const arr = [];
    for (const stat of map.values()) {
      const count = stat.rounds.size;
      if (count < minCount) continue;
      const item = {
        kind,
        name: stat.name,
        aliases: [...stat.aliases],
        count,
        firstRound: stat.firstRound,
        lastRound: stat.lastRound
      };
      if (kind === 'character') {
        const sc = stateCharMap.get(stat.name.toLowerCase());
        item.inState = Boolean(sc);
        item.core = sc ? sc.core : '';
      }
      arr.push(item);
    }
    arr.sort((a, b) => (b.count - a.count)
      || ((b.lastRound ?? -1) - (a.lastRound ?? -1))
      || a.name.localeCompare(b.name, 'zh'));
    return arr;
  };

  const characters = finalize(charStats, 'character');
  const locations = finalize(locStats, 'location');
  return { characters, locations, totalCount: characters.length + locations.length };
}

/** 异步封装：自动读取角色卡专属与绑定世界书后执行扫描。 */
export async function scanPromoteCandidatesForChat({
  chat,
  state,
  archive,
  character,
  ignored,
  threshold = PROMOTE_DEFAULT_THRESHOLD
} = {}) {
  let worldBookEntries = [];
  try {
    worldBookEntries = await collectCharacterWorldBookEntries(character);
  } catch {
    worldBookEntries = [];
  }
  const effectiveArchive = Array.isArray(archive) ? archive : (chat?.memory?.archive || []);
  const effectiveState = state || chat?.memory?.state || null;
  const effectiveIgnored = ignored || chat?.memory?.promoteIgnored || null;
  return scanPromoteCandidates({
    archive: effectiveArchive,
    state: effectiveState,
    character,
    worldBookEntries,
    ignored: effectiveIgnored,
    threshold
  });
}

function extractRelevantExcerpt(text, tokens, maxChars = 700) {
  const cleaned = stripStatusBlocks(text).replace(/\r\n/g, '\n').trim();
  if (!cleaned) return '';
  const paragraphs = cleaned.split(/\n{2,}|\n/).map((p) => p.trim()).filter(Boolean);
  if (!paragraphs.length) return '';
  const lowerTokens = tokens.map((t) => t.toLowerCase()).filter(Boolean);
  const hitIndices = new Set();
  paragraphs.forEach((p, idx) => {
    const low = p.toLowerCase();
    if (lowerTokens.some((tok) => low.includes(tok))) {
      hitIndices.add(idx);
    }
  });
  if (!hitIndices.size) return '';
  const picked = new Set(hitIndices);
  // 若命中段落不多，顺手带上前后各一段补充语气与语境
  if (picked.size <= 3) {
    for (const idx of hitIndices) {
      if (idx > 0) picked.add(idx - 1);
      if (idx + 1 < paragraphs.length) picked.add(idx + 1);
    }
  }
  const sorted = [...picked].sort((a, b) => a - b);
  let out = '';
  for (const idx of sorted) {
    const next = out ? `${out}\n${paragraphs[idx]}` : paragraphs[idx];
    if (next.length > maxChars) {
      if (!out) out = paragraphs[idx].slice(0, maxChars) + '…';
      break;
    }
    out = next;
  }
  return out;
}

/** 按目标实体名从索引、正文切片、状态账本、锚点与场外大事记中精准聚合证据。 */
export function gatherEntityEvidence({
  kind = 'character',
  name,
  aliases = [],
  archive = [],
  messages = [],
  state = null,
  appearanceAnchors = null,
  worldSim = null,
  character = null
} = {}) {
  const parsed = splitCanonicalAndAliases(name);
  const canonicalName = parsed.name || normStr(name);
  const allAliases = dedupeStrings([...parsed.aliases, ...aliases]).filter(
    (a) => a.toLowerCase() !== canonicalName.toLowerCase()
  );
  const matchTokens = dedupeStrings([canonicalName, ...allAliases]);
  const lowerTokens = matchTokens.map((t) => t.toLowerCase());
  const textMatches = (str) => {
    const low = normStr(str).toLowerCase();
    return Boolean(low) && lowerTokens.some((tok) => low.includes(tok));
  };

  const matchedEntries = [];
  for (const entry of Array.isArray(archive) ? archive : []) {
    if (!entry || !entry.index) continue;
    const idx = entry.index;
    const fields = [
      idx.title,
      idx.summary,
      idx.location,
      ...(Array.isArray(idx.characters) ? idx.characters : []),
      ...(Array.isArray(idx.keywords) ? idx.keywords : []),
      ...(Array.isArray(idx.aliases) ? idx.aliases : [])
    ];
    if (fields.some((f) => textMatches(f))) {
      matchedEntries.push(entry);
    }
  }

  // 索引行最多 25 条：超过时保留最早 5 条 + 最近 20 条，避免丢失初次登场信息
  const selectedForIndex = matchedEntries.length > 25
    ? [...matchedEntries.slice(0, 5), ...matchedEntries.slice(-20)]
    : matchedEntries;
  const indexLines = selectedForIndex.map((entry) => {
    const idx = entry.index || {};
    const roundLabel = Number.isFinite(Number(entry.round)) ? `第 ${entry.round} 轮` : '历史轮';
    const timeLabel = normStr(idx.sceneTime) || '时间未记录';
    const locLabel = normStr(idx.location) ? `｜地点：${normStr(idx.location)}` : '';
    const charsLabel = Array.isArray(idx.characters) && idx.characters.length
      ? `｜人物：${idx.characters.join('、')}`
      : '';
    return `${roundLabel}｜${timeLabel}${locLabel}${charsLabel}｜${normStr(idx.title) || '无标题'}：${normStr(idx.summary)}`;
  });

  // 从最近最多 4 轮命中里抽取剥离状态栏后的相关正文切片（每段 ≤700 字，总计 ≤2800 字）
  const excerpts = [];
  let totalExcerptChars = 0;
  const recentMatched = [...matchedEntries].reverse();
  for (const entry of recentMatched) {
    if (excerpts.length >= 4 || totalExcerptChars >= 2800) break;
    const raw = readArchivedTurn(messages, entry);
    if (!raw || !raw.assistantText) continue;
    const budget = Math.min(700, 2800 - totalExcerptChars);
    if (budget < 80) break;
    const excerpt = extractRelevantExcerpt(raw.assistantText, matchTokens, budget);
    if (!excerpt) continue;
    const roundLabel = Number.isFinite(Number(entry.round)) ? `第 ${entry.round} 轮` : '历史轮';
    excerpts.push({ round: roundLabel, text: excerpt });
    totalExcerptChars += excerpt.length;
  }

  let stateCharacter = null;
  let appearanceAnchor = '';
  const chronicleLines = [];
  const relatedEvents = [];
  const relatedIntel = [];
  const coCharacters = [];

  if (kind === 'character') {
    const chars = Array.isArray(state?.characters) ? state.characters : [];
    const hitChar = chars.find((ch) => {
      const chParsed = splitCanonicalAndAliases(ch?.name || '');
      const chLower = [chParsed.name, ...chParsed.aliases].map((s) => s.toLowerCase()).filter(Boolean);
      return lowerTokens.some((tok) => chLower.includes(tok));
    });
    if (hitChar) {
      stateCharacter = { name: normStr(hitChar.name) };
      for (const [k, label] of Object.entries(CHARACTER_FIELD_LABELS)) {
        const val = normStr(hitChar[k]);
        if (val) stateCharacter[label] = val;
      }
    }
    if (appearanceAnchors && typeof appearanceAnchors === 'object') {
      for (const tok of matchTokens) {
        const rec = appearanceAnchors[tok];
        const text = typeof rec === 'string' ? rec : normStr(rec?.text);
        if (text) {
          appearanceAnchor = text;
          break;
        }
      }
    }
    const chronicle = Array.isArray(worldSim?.chronicle) ? worldSim.chronicle : [];
    for (const item of [...chronicle].reverse()) {
      if (chronicleLines.length >= 6) break;
      const actors = Array.isArray(item?.actors) ? item.actors : [];
      if (actors.some((a) => textMatches(a)) || textMatches(item?.text)) {
        chronicleLines.push(`${normStr(item?.sceneTime) || '时间未记录'}：${normStr(item?.text)}`);
      }
    }
    for (const ev of Array.isArray(state?.events) ? state.events : []) {
      if (relatedEvents.length >= 6) break;
      if (textMatches(ev?.text) || textMatches(ev?.stage)) {
        relatedEvents.push(`${normStr(ev.text)}${normStr(ev.stage) ? `（${normStr(ev.stage)}）` : ''}`);
      }
    }
    for (const it of Array.isArray(state?.intel) ? state.intel : []) {
      if (relatedIntel.length >= 6) break;
      const known = Array.isArray(it?.knownBy) ? it.knownBy : [];
      if (textMatches(it?.text) || known.some((k) => textMatches(k))) {
        relatedIntel.push(`${normStr(it.text)}${known.length ? `（知情：${known.join('、')}）` : ''}`);
      }
    }
  } else {
    const coMap = new Map();
    for (const entry of matchedEntries) {
      for (const ch of Array.isArray(entry.index?.characters) ? entry.index.characters : []) {
        const { name: cName } = splitCanonicalAndAliases(ch);
        if (!cName || GENERIC_CHAR_NAMES.has(cName)) continue;
        coMap.set(cName, (coMap.get(cName) || 0) + 1);
      }
    }
    coCharacters.push(
      ...[...coMap.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([cName, cnt]) => `${cName}（${cnt}轮）`)
    );
    for (const ev of Array.isArray(state?.events) ? state.events : []) {
      if (relatedEvents.length >= 6) break;
      if (textMatches(ev?.text) || textMatches(ev?.stage)) {
        relatedEvents.push(`${normStr(ev.text)}${normStr(ev.stage) ? `（${normStr(ev.stage)}）` : ''}`);
      }
    }
  }

  const { existingCharNames, existingLookalikes } = collectRegisteredEntities(character, []);

  return {
    canonicalName,
    aliases: allAliases,
    indexLines,
    excerpts,
    stateCharacter,
    appearanceAnchor,
    chronicleLines,
    relatedEvents,
    relatedIntel,
    coCharacters,
    existingCharNames,
    existingLookalikes,
    indexCount: matchedEntries.length,
    excerptCount: excerpts.length
  };
}

/** 构造送往副 API 的升格草拟提示词（NPC 对齐配角卡模板 v2.1；地点对齐世界书条目）。 */
export function buildEntityPromoteMessages({ kind = 'character', name, aliases = [], evidence = {} } = {}) {
  const isLocation = kind === 'location';
  const targetName = normStr(evidence.canonicalName || name);
  const aliasList = dedupeStrings([...(evidence.aliases || []), ...aliases]).filter(
    (a) => a.toLowerCase() !== targetName.toLowerCase()
  );

  const evidenceBlocks = [];
  if (evidence.stateCharacter) {
    evidenceBlocks.push(`【状态账本已有档案】\n${Object.entries(evidence.stateCharacter).map(([k, v]) => `- ${k}：${v}`).join('\n')}`);
  }
  if (evidence.appearanceAnchor) {
    evidenceBlocks.push(`【已有生图外貌锚点】\n${evidence.appearanceAnchor}`);
  }
  if (Array.isArray(evidence.coCharacters) && evidence.coCharacters.length) {
    evidenceBlocks.push(`【常在此出现的人物】\n${evidence.coCharacters.join('、')}`);
  }
  if (Array.isArray(evidence.relatedEvents) && evidence.relatedEvents.length) {
    evidenceBlocks.push(`【相关进行中事件】\n${evidence.relatedEvents.map((s) => `- ${s}`).join('\n')}`);
  }
  if (Array.isArray(evidence.relatedIntel) && evidence.relatedIntel.length) {
    evidenceBlocks.push(`【相关未公开情报/知情边界】\n${evidence.relatedIntel.map((s) => `- ${s}`).join('\n')}`);
  }
  if (Array.isArray(evidence.chronicleLines) && evidence.chronicleLines.length) {
    evidenceBlocks.push(`【场外大事记】\n${evidence.chronicleLines.map((s) => `- ${s}`).join('\n')}`);
  }
  if (Array.isArray(evidence.indexLines) && evidence.indexLines.length) {
    evidenceBlocks.push(`【历史出现索引（共 ${evidence.indexCount ?? evidence.indexLines.length} 轮）】\n${evidence.indexLines.join('\n')}`);
  }
  if (Array.isArray(evidence.excerpts) && evidence.excerpts.length) {
    evidenceBlocks.push(`【近期相关正文切片（已剥离状态栏）】\n${evidence.excerpts.map((ex) => `--- ${ex.round} ---\n${ex.text}`).join('\n\n')}`);
  }
  if (!evidenceBlocks.length) {
    evidenceBlocks.push('（历史索引与正文中暂无详细记录，请仅输出保守的待补充框架，将未知项明确标注为「待正文落地」。）');
  }

  const avoidNote = !isLocation && ((evidence.existingCharNames?.length) || (evidence.existingLookalikes?.length))
    ? `\n已有角色名（防重名）：${(evidence.existingCharNames || []).join('、') || '无'}\n已有神似明星（防撞脸）：${(evidence.existingLookalikes || []).join('、') || '无'}\n`
    : '';

  if (isLocation) {
    const userPrompt = `请根据下面从历史剧情里汇总的资料，为高频新地点「${targetName}」${aliasList.length ? `（别名/简称：${aliasList.join('、')}）` : ''}草拟一条结构化的「世界书地点条目」。

只输出一个合法 JSON 对象，不要代码围栏或任何额外解释：
{
  "title": "规范地点名",
  "keys": ["触发关键词1", "触发关键词2"],
  "summary": "20字以内一句话定位",
  "content": "完整世界书正文"
}

写作要求：
1. content 按以下 4 段精炼组织，写具体、可直接供后续写作引用：
   【地点·规范名称】一句话定位与整体氛围。
   【环境与标志细节】空间布局、装潢/气味/声音/光线等已确立的视觉锚点。
   【常见时段与常驻人群】活跃/营业时段、常出现人物与场所习惯/规矩。
   【剧情关联记忆】主控与重要角色曾在此发生的关键事件与关系节点。
2. 严格忠于下方资料：未提及的细节留白或标「待正文落地」，不要编造未发生过的事件。
3. keys 填入地点全称以及文中实际用过的简称/别称；严禁放入「酒吧」「公司」「房间」「楼下」等过于宽泛的通用单义词，避免误触发。

${evidenceBlocks.join('\n\n')}`;

    return [
      { role: 'system', content: '你是严谨的小说设定整理编辑，负责从既有剧情证据中提炼结构化世界书地点条目。只输出合法 JSON，不虚构未确立事实。' },
      { role: 'user', content: userPrompt }
    ];
  }

  const userPrompt = `请根据下面从历史剧情里汇总的资料，为高频新 NPC「${targetName}」${aliasList.length ? `（别名/花名：${aliasList.join('、')}）` : ''}草拟一份对齐《配角卡模板 v2.1》的角色设定。

只输出一个合法 JSON 对象，不要代码围栏或任何额外解释：
{
  "title": "完整规范全名",
  "keys": ["全名", "实际使用过的小名或昵称"],
  "summary": "20字以内一句话核心",
  "content": "完整配角设定正文"
}

写作要求（对齐《配角卡模板 v2.1》）：
1. content 按以下结构输出，干练具体、有活人感：
   1. 【配角·完整全名】：完整姓名（如有花名/对外自称一并标明）+ 一句话核心。
   2. 【基础信息与外貌】：性别/年龄/职业身份、身高体重（女性若已提及三围罩杯一并保留，未提及标「待正文落地」）、外在气质与实际内在气质（可一致）、神似明星（仅已确立时写，且避免撞脸）、辨识特征与常见穿着、与主控及已有角色的关系。
   3. 【性格、习惯与雷区】：核心性格与处事逻辑、雷区、已展现的下意识小动作；表里如一的普通人不必硬编反差或矛盾。
   4. 【语言指纹与台词样本】：声线/自称与称谓/口癖、2–3 句贴合正文的代表台词、1–2 条「绝不说」禁句。
   5. 【当前关系与个人目标】：此人眼中的主控与诉求（不默认爱恋）、当前处境、近期忙的事与现实压力。
   6. 【背景速记与小秘密（可选）】：来历与生活圈；若资料里有贴合日常的小秘密或顾虑可顺带一句，没有则省略或只写生活事实，严禁为了有戏硬编暗线、黑料或悬疑阴谋。
   （仅当资料中已明确确立亲密边界/性经历/特殊稳定 XP 时，才附简短【亲密边界与XP】；否则直接省略。）
2. 严格忠于下方证据：未提及的信息明确写「待正文落地」，绝不编造剧情里没发生过的往事、黑料或隐藏身份。
3. keys 包含全名及文中使用过的花名/小名/称呼；严禁加入「老板」「同事」「女孩」「经理」等泛称。
${avoidNote}
${evidenceBlocks.join('\n\n')}`;

  return [
    { role: 'system', content: '你是严谨的小说角色设定整理编辑，负责从既有剧情证据中提炼忠实、活人感强的《配角卡模板 v2.1》设定。只输出合法 JSON，不虚构未确立事实，不硬编暗线或戏剧化黑料。' },
    { role: 'user', content: userPrompt }
  ];
}

/** 解析副 API 返回的升格草稿（支持 JSON、带围栏 JSON 与纯文本兜底）。 */
export function parsePromoteDraftResponse(raw, fallbackKind = 'character', fallbackName = '') {
  const safeKind = fallbackKind === 'location' ? 'location' : 'character';
  const safeFallbackName = splitCanonicalAndAliases(fallbackName).name || normStr(fallbackName);
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;

  if (parsed && typeof parsed === 'object' && normStr(parsed.content)) {
    const title = splitCanonicalAndAliases(parsed.title).name || normStr(parsed.title) || safeFallbackName;
    const rawKeys = Array.isArray(parsed.keys)
      ? parsed.keys
      : String(parsed.keys || '').split(/[,，;；、\n]/);
    const keys = dedupeStrings([title, safeFallbackName, ...rawKeys]);
    return {
      kind: safeKind,
      title,
      keys,
      summary: normStr(parsed.summary),
      content: normStr(parsed.content)
    };
  }

  const text = typeof raw === 'string' ? normStr(raw) : '';
  if (!text) {
    throw new Error('副 API 未返回有效草稿内容，请重试');
  }
  return {
    kind: safeKind,
    title: safeFallbackName,
    keys: dedupeStrings([safeFallbackName]),
    summary: '',
    content: text
  };
}

/** 调用副 API 生成新 NPC / 新地点升格草稿（支持单次临时覆盖思考等级）。 */
export async function generatePromoteDraft({
  kind = 'character',
  name,
  aliases = [],
  archive = [],
  messages = [],
  state = null,
  appearanceAnchors = null,
  worldSim = null,
  character = null,
  reasoningEffort = 'low',
  usageContext = {}
} = {}) {
  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整，请先在设置中配置 API');
  }

  const callApi = { ...baseMemApi };
  const override = normStr(reasoningEffort);
  if (override && override !== 'follow') {
    callApi.reasoningEffort = override;
  }

  const evidence = gatherEntityEvidence({
    kind,
    name,
    aliases,
    archive,
    messages,
    state,
    appearanceAnchors,
    worldSim,
    character
  });
  const promptMessages = buildEntityPromoteMessages({
    kind,
    name: evidence.canonicalName,
    aliases: evidence.aliases,
    evidence
  });
  const subLabel = kind === 'location'
    ? `升格地点「${evidence.canonicalName}」`
    : `升格角色「${evidence.canonicalName}」`;
  const raw = await sendChat(promptMessages, {
    api: callApi,
    usageContext: { kind: 'memory', subTask: 'entityPromote', subLabel, ...usageContext }
  });
  const draft = parsePromoteDraftResponse(raw, kind, evidence.canonicalName);
  return {
    ...draft,
    name: evidence.canonicalName,
    evidenceStats: {
      indexCount: evidence.indexCount,
      excerptCount: evidence.excerptCount
    }
  };
}

/**
 * 将用户确认后的草稿落入所选目标：
 * - worldBook：写入 character.worldBook.entries（constant:false, excludeRecursion:true；同名则覆盖更新）
 * - characterModule：追加到 character.characterModules；可选同步加入 offscreenRoles（若原名单为空则自动保留已有模块角色）
 * - supplement：仅追加到当前对话补充设定字符串，不动 character
 */
export function applyPromotedDraftToTarget({
  target = 'worldBook',
  draft,
  character,
  supplementText = '',
  addToOffscreenRoles = false,
  createId = createUUID
} = {}) {
  if (!draft || !normStr(draft.content)) {
    throw new Error('草稿正文为空，无法收录');
  }
  const title = normStr(draft.title) || normStr(draft.name);
  if (!title) {
    throw new Error('条目名称不能为空');
  }
  const content = normStr(draft.content);
  const keys = dedupeStrings([title, ...(Array.isArray(draft.keys) ? draft.keys : [])]);

  if (target === 'supplement') {
    const label = draft.kind === 'location' ? '地点' : '配角';
    const block = `【补充收录·${label}：${title}】\n${content}`;
    const base = normStr(supplementText);
    return {
      mutatedCharacter: false,
      mutatedSupplement: true,
      nextSupplement: base ? `${base}\n\n${block}` : block,
      title
    };
  }

  if (!character || typeof character !== 'object') {
    throw new Error('未找到目标角色卡');
  }

  if (target === 'characterModule') {
    const existing = getCharacterModules(character);
    character.characterModules = [...existing, content];
    let addedOffscreen = false;
    if (addToOffscreenRoles) {
      const currentRoster = dedupeStrings(
        Array.isArray(character.offscreenRoles) ? character.offscreenRoles : []
      );
      // 若原名单为空（全自动），先将原有角色模块姓名写入名单，防止切换为白名单模式后误排原有角色
      const seedRoster = currentRoster.length
        ? currentRoster
        : dedupeStrings(extractCharacterNamesFromModules(existing));
      character.offscreenRoles = dedupeStrings([...seedRoster, title]);
      addedOffscreen = true;
    }
    return {
      mutatedCharacter: true,
      mutatedSupplement: false,
      moduleIndex: character.characterModules.length - 1,
      addedOffscreen,
      title
    };
  }

  // 默认：写入本卡专属世界书（关键词触发 + 不可被递归激活，平时 0 常驻 token）
  const normalizedWb = normalizeWorldBookSettings(character.worldBook);
  const existingIdx = normalizedWb.entries.findIndex(
    (e) => normStr(e?.name).toLowerCase() === title.toLowerCase()
  );
  if (existingIdx >= 0) {
    const prev = normalizedWb.entries[existingIdx];
    const updatedEntry = {
      ...prev,
      name: title,
      enabled: true,
      constant: false,
      keys: dedupeStrings([...(prev.keys || []), ...keys]),
      content,
      excludeRecursion: true
    };
    normalizedWb.entries[existingIdx] = updatedEntry;
    character.worldBook = normalizedWb;
    return {
      mutatedCharacter: true,
      mutatedSupplement: false,
      updated: true,
      entry: updatedEntry,
      title
    };
  }

  const entry = {
    ...createEmptyWorldBookEntry(createId()),
    name: title,
    enabled: true,
    constant: false,
    keys,
    content,
    order: 100,
    preventRecursion: false,
    excludeRecursion: true
  };
  normalizedWb.entries.push(entry);
  character.worldBook = normalizedWb;
  return {
    mutatedCharacter: true,
    mutatedSupplement: false,
    updated: false,
    entry,
    title
  };
}
