// 混合记忆：当前状态 + 动态原文窗口 + 连续索引 + 固定十轮长期摘要 + 远史召回。
// 未提及的旧状态保持不变，刷新稿只有在退到历史区后才入库；原索引和原文永不因压缩删除。

import { getConfig, saveChat } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi, trimAssistantForMemory, extractMemoryCorrections } from './api-memory.js';
import { assembleCardDescription } from './card-modules.js';
import {
  ensureLongTermSummaries, catchUpLongTermMemories, markLongTermMemoryEdited,
  filterLongTermSummariesForTurns, formatContinuousMemoryIndexes, getCoveredMemoryTurnIds,
  getContinuousIndexEntries
} from './memory-long-term.js';

export const RECENT_RAW_TURNS = 1;
export const MEMORY_ENGINE_VERSION = 'archive-v2';
export const MEMORY_RECALL_LIMIT = 16;
export const RECALL_BATCH_SIZE = 200;
export const MEMORY_RECALL_DETAIL_LIMIT = 2;
export const MEMORY_RECALL_LOG_LIMIT = 20;
export const CHARACTER_FOLD_THRESHOLD = 6;
export const CHARACTER_ACTIVE_WINDOW = 10;

export function emptyMemoryState() {
  return {
    scene: '',
    characters: [],
    promises: [],
    events: [],
    intel: [],
    asOfTurn: '',
    stale: false
  };
}

const PROFILE_FIELDS = ['appearance', 'kinks', 'outerAura', 'innerAura'];
const REQUIRED_PROFILE_FIELDS = ['appearance', 'outerAura', 'innerAura'];
const SNAPSHOT_PROFILE_FIELDS = ['kinks', 'outerAura', 'innerAura'];

export function syncMemoryProfiles(memory, overwrite = false) {
  if (!memory || typeof memory !== 'object') return memory;
  if (!memory.profiles || typeof memory.profiles !== 'object' || Array.isArray(memory.profiles)) memory.profiles = {};
  const characters = memory.state && Array.isArray(memory.state.characters) ? memory.state.characters : [];
  for (const character of characters) {
    const name = String(character && character.name || '').trim();
    if (!name) continue;
    const profile = memory.profiles[name] || {};
    for (const field of PROFILE_FIELDS) {
      const value = String(character[field] || '').trim();
      if (value && (overwrite || !String(profile[field] || '').trim())) profile[field] = value;
    }
    memory.profiles[name] = profile;
  }
  return memory;
}

export function makeMemoryStateSnapshot(state) {
  const snapshot = clone(state || emptyMemoryState());
  for (const character of snapshot.characters || []) {
    for (const field of SNAPSHOT_PROFILE_FIELDS) delete character[field];
  }
  return snapshot;
}

export function restoreMemoryStateSnapshot(snapshot, memory) {
  const state = clone(snapshot || emptyMemoryState());
  const profiles = memory && memory.profiles && typeof memory.profiles === 'object' ? memory.profiles : {};
  for (const character of state.characters || []) {
    const profile = profiles[String(character.name || '').trim()] || {};
    for (const field of PROFILE_FIELDS) {
      if (!String(character[field] || '').trim() && profile[field]) character[field] = profile[field];
    }
  }
  return state;
}

function applyLockedProfiles(patch, profiles) {
  for (const character of Array.isArray(patch && patch.characters) ? patch.characters : []) {
    const profile = profiles[String(character.name || '').trim()] || {};
    for (const field of PROFILE_FIELDS) {
      if (!String(character[field] || '').trim() && profile[field]) character[field] = profile[field];
    }
  }
  return patch;
}

export function ensureMemoryEngine(memory) {
  if (!memory || typeof memory !== 'object') return memory;
  if (!Array.isArray(memory.archive)) memory.archive = [];
  // 早期新版曾把原文复制进索引；原 messages 才是唯一数据源，旧重复字段读取时剔除
  for (const entry of memory.archive) {
    if (!entry || typeof entry !== 'object') continue;
    if (String(entry.assistantText || '').startsWith('【开场白】')) entry.includeGreeting = true;
    delete entry.userText;
    delete entry.assistantText;
  }
  if (!memory.state || typeof memory.state !== 'object') memory.state = emptyMemoryState();
  const state = memory.state;
  if (typeof state.scene !== 'string') state.scene = '';
  for (const key of ['characters', 'promises', 'events', 'intel']) {
    if (!Array.isArray(state[key])) state[key] = [];
  }
  if (typeof state.asOfTurn !== 'string') state.asOfTurn = '';
  if (state.stale !== true) state.stale = false;
  if (!Array.isArray(memory.recallLog)) memory.recallLog = [];
  if (memory.recallLog.length > MEMORY_RECALL_LOG_LIMIT) memory.recallLog = memory.recallLog.slice(-MEMORY_RECALL_LOG_LIMIT);
  ensureLongTermSummaries(memory);
  syncMemoryProfiles(memory);
  memory.engine = MEMORY_ENGINE_VERSION;
  return memory;
}

export function turnIdOf(round) {
  const user = round && round.user;
  const assistant = round && round.assistant;
  if (user && user.turnId) return String(user.turnId);
  const stamp = (user && user.timestamp) || (assistant && assistant.timestamp) || '';
  const number = user && Number.isFinite(user.round) ? user.round : 0;
  const id = `turn-${stamp || 'unknown'}-r${number}`;
  // 老消息首次使用时补上永久 ID；之后编辑 timestamp 不会改变记忆指向
  if (user && typeof user === 'object') user.turnId = id;
  return id;
}

export function revisionOf(userText, assistantText) {
  const text = String(userText || '') + '\n' + String(assistantText || '');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
  return `${text.length}-${hash.toString(36)}`;
}

function cleanAssistantForArchive(content) {
  return trimAssistantForMemory(String(content || ''))
    .replace(/<思考>[\s\S]*?<\/思考>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^>###\s*🖼️插图[\s\S]*$/m, '')
    .trim();
}

/** 召回消歧用的最近一轮 AI 文本：剥离思考块/插图/行动选项，并限制长度以省 token。 */
export function cleanRecentAssistantForRecall(content, maxLen = 1400) {
  const cleaned = cleanAssistantForArchive(content);
  if (cleaned.length <= maxLen) return cleaned;
  const head = Math.floor(maxLen * 0.65);
  const tail = maxLen - head;
  return `${cleaned.slice(0, head)}\n…（中略）…\n${cleaned.slice(-tail)}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function stringArray(value, limit = 12) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, limit);
}

export function sceneTimeFromText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  let dateVal = '';
  let timeVal = '';

  const emojiDate = /[📅📆🗓]\uFE0F?\s*日期[:：]\s*([^🕑🕐🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛🕜🕝🕞🕟🕠🕡🕢🕣🕤🕥🕦🕧⏰⏱⌚⏳\n]+)/u.exec(raw);
  if (emojiDate) {
    dateVal = emojiDate[1].trim();
  } else {
    const plainDate = /(?:^|[\s|│])日期[:：]\s*([^\n|│]+?)(?=\s+(?:[🕐-🕧⏰⏱⌚⏳]\uFE0F?\s*)?时间[:：]|$|\n)/u.exec(raw);
    if (plainDate && /[\d第]/.test(plainDate[1])) {
      dateVal = plainDate[1].trim();
    }
  }

  const emojiTime = /[🕐-🕧⏰⏱⌚⏳]\uFE0F?\s*时间[:：]\s*([^【\n]+)/u.exec(raw);
  if (emojiTime) {
    timeVal = emojiTime[1].trim();
  } else {
    const plainTime = /(?:^|[\s|│])时间[:：]\s*([^【\n|│]+)/u.exec(raw);
    if (plainTime && /(?:\d|凌晨|清晨|早上|早晨|上午|中午|正午|下午|傍晚|黄昏|晚上|夜间|夜里|夜晚|深夜|午夜|半夜)/.test(plainTime[1])) {
      timeVal = plainTime[1].trim();
    }
  }

  return [dateVal, timeVal].filter(Boolean).join(' ');
}

function normalizeIndexCard(raw, fallbackText) {
  const card = raw && typeof raw === 'object' ? raw : {};
  const flat = String(fallbackText || '').replace(/\s+/g, ' ').trim();
  return {
    title: String(card.title || '').trim().slice(0, 60) || (flat.slice(0, 30) || '未命名对话'),
    summary: String(card.summary || '').trim() || flat.slice(0, 160),
    characters: stringArray(card.characters, 12),
    location: String(card.location || '').trim(),
    sceneTime: String(card.sceneTime || sceneTimeFromText(fallbackText)).trim(),
    keywords: stringArray(card.keywords, 16),
    aliases: stringArray(card.aliases, 16),
    topics: stringArray(card.topics, 8),
    importance: Math.max(1, Math.min(5, Math.trunc(Number(card.importance) || 1)))
  };
}

export function archiveEntryForRound(round, greeting = '') {
  const userText = String(round && round.user && round.user.content || '');
  const reply = cleanAssistantForArchive(round && round.assistant && round.assistant.content);
  return {
    turnId: turnIdOf(round),
    round: Number.isFinite(round && round.user && round.user.round) ? round.user.round : null,
    turnTimestamp: String(round && round.user && round.user.timestamp || ''),
    revision: revisionOf(userText, reply),
    includeGreeting: Boolean(greeting),
    index: null,
    stateAfter: null
  };
}

function roundFromMessages(messages, turnId) {
  if (!Array.isArray(messages)) return null;
  for (let i = 0; i < messages.length; i++) {
    const user = messages[i];
    if (!user || user.role !== 'user' || turnIdOf({ user }) !== turnId) continue;
    for (let j = i + 1; j < messages.length; j++) {
      if (messages[j].role === 'user') break;
      if (messages[j].role === 'assistant') return { user, assistant: messages[j] };
    }
  }
  return null;
}

/** 索引只存 turnId；需要原文时从当前消息与选定稿实时读取。 */
export function readArchivedTurn(messages, entryOrId) {
  const entry = entryOrId && typeof entryOrId === 'object' ? entryOrId : { turnId: String(entryOrId || '') };
  const round = roundFromMessages(messages, entry.turnId);
  if (!round) return null;
  let assistantText = cleanAssistantForArchive(round.assistant.content);
  if (entry.includeGreeting && messages[0] && messages[0].role === 'assistant') {
    assistantText = `【开场白】\n${messages[0].content || ''}\n\n【本轮回复】\n${assistantText}`;
  }
  return { userText: String(round.user.content || ''), assistantText, round };
}

export function fillMissingIndexSceneTimes(archive, messages) {
  let filled = 0;
  for (const entry of Array.isArray(archive) ? archive : []) {
    if (!entry || !entry.index || String(entry.index.sceneTime || '').trim()) continue;
    const raw = readArchivedTurn(messages, entry);
    const sceneTime = raw ? sceneTimeFromText(raw.assistantText) : '';
    if (!sceneTime) continue;
    entry.index.sceneTime = sceneTime;
    filled++;
  }
  return filled;
}

function normalizeState(state) {
  const src = state && typeof state === 'object' ? state : {};
  return {
    scene: typeof src.scene === 'string' ? src.scene : '',
    characters: Array.isArray(src.characters) ? src.characters : [],
    promises: Array.isArray(src.promises) ? src.promises : [],
    events: Array.isArray(src.events) ? src.events : [],
    intel: Array.isArray(src.intel) ? src.intel : [],
    asOfTurn: typeof src.asOfTurn === 'string' ? src.asOfTurn : '',
    stale: src.stale === true
  };
}

const CHARACTER_FIELDS = ['core', 'presence', 'offscreen', 'appearance', 'kinks', 'sexExp', 'outerAura', 'innerAura', 'relation', 'stage', 'scores', 'mood', 'goal', 'agreement', 'boundaries', 'knowledge', 'plans'];
const CLEARABLE_CHARACTER_FIELDS = new Set(['goal', 'plans', 'agreement', 'mood', 'offscreen']);
const CLEAR_SENTINEL_RE = /^(?:无|暂无|没有|已结束|已完成|已取消|已解除|none|null|-|—)$/i;
const FINISHED_EVENT_STAGE_RE = /^(?:完结|已完结|结束|已结束|解决|已解决|取消|已取消|尘埃落定)$/;

function upsertById(list, item, kind, turnId) {
  if (!item || typeof item !== 'object') return;
  const text = String(item.text || '').trim();
  const id = String(item.id || '').trim() || (text ? `${kind}-${revisionOf(text, '')}` : '');
  if (!id && kind !== 'character') return;
  const existing = kind === 'character'
    ? list.find((it) => String(it.name || '') === String(item.name || '').trim())
    : list.find((it) => String(it.id || '') === id || (text && String(it.text || '') === text));
  if (item.op === 'remove') {
    const index = list.indexOf(existing);
    if (index >= 0) list.splice(index, 1);
    return;
  }
  const target = existing || (kind === 'character' ? { name: String(item.name || '').trim() } : { id, text });
  if (kind === 'character' && !target.name) return;
  if (kind !== 'character') {
    target.id = id;
    if (text) target.text = text;
    if (kind === 'promise' && item.status !== undefined) target.status = item.status === 'done' ? 'done' : 'open';
    if (item.due !== undefined) target.due = String(item.due || '').trim();
    if (kind === 'event' && item.stage !== undefined) target.stage = String(item.stage || '').trim();
    if (kind === 'intel' && item.knownBy !== undefined) target.knownBy = stringArray(item.knownBy, 30);
  } else {
    for (const field of CHARACTER_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(item, field)) continue;
      const value = String(item[field] || '').trim();
      if (CLEARABLE_CHARACTER_FIELDS.has(field) && CLEAR_SENTINEL_RE.test(value)) {
        delete target[field];
        continue;
      }
      // 空字段=模型没提供新值，不允许顺手清空旧状态
      if (value) target[field] = value;
    }
  }
  if (item.evidence) target.evidence = String(item.evidence).trim();
  target.sourceTurn = turnId;
  if (!existing) list.push(target);
}

/** 增量应用状态补丁：未出现的旧条目不变，删除必须显式 op=remove。 */
export function applyMemoryStatePatch(stateRaw, patch, turnId) {
  const state = normalizeState(stateRaw);
  if (!patch || typeof patch !== 'object') return state;
  if (typeof patch.scene === 'string' && patch.scene.trim()) state.scene = patch.scene.trim();
  for (const item of Array.isArray(patch.characters) ? patch.characters : []) {
    upsertById(state.characters, item, 'character', turnId);
  }
  for (const item of Array.isArray(patch.promises) ? patch.promises : []) {
    upsertById(state.promises, item, 'promise', turnId);
  }
  for (const item of Array.isArray(patch.events) ? patch.events : []) {
    upsertById(state.events, item, 'event', turnId);
  }
  for (const item of Array.isArray(patch.intel) ? patch.intel : []) {
    upsertById(state.intel, item, 'intel', turnId);
  }
  state.asOfTurn = turnId || state.asOfTurn;
  return state;
}

const CHARACTER_FIELD_LABELS = {
  core: '一句话核心',
  presence: '在场状态',
  offscreen: '最近场外状态',
  appearance: '外貌身材',
  kinks: '性癖',
  sexExp: '性经历',
  outerAura: '外在气质',
  innerAura: '实际内在气质',
  relation: '关系',
  stage: '阶段',
  scores: '进度',
  mood: '情绪',
  goal: '目标',
  agreement: '关系约定',
  boundaries: '亲密边界',
  knowledge: '知情',
  plans: '个人计划'
};
const DORMANT_CHARACTER_FIELDS = ['core', 'presence', 'offscreen', 'relation', 'stage'];
const PROMISE_WAKE_HORIZON_DAYS = 3;
const PROMISE_OVERDUE_HIDE_DAYS = 7;
const CN_SMALL_NUMS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function parseSmallCount(token) {
  const s = String(token || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  return Object.prototype.hasOwnProperty.call(CN_SMALL_NUMS, s) ? CN_SMALL_NUMS[s] : NaN;
}

function storyDateToDayNumber(d) {
  return Math.floor(Date.UTC(d.year, d.month - 1, d.day) / 86400000);
}

function parseStoryDate(text, fallbackYear = null, referenceDate = null) {
  const s = String(text || '').trim();
  if (!s) return null;
  let m = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(s)
    || /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { year, month, day, precision: 'day' };
  }
  m = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(上旬|初|中旬|下旬|底)?/.exec(s)
    || /(\d{4})-(\d{1,2})(?!\d)/.exec(s);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const part = m[3] || '';
    const day = part === '中旬' ? 15 : (part === '下旬' || part === '底' ? 25 : 1);
    if (month >= 1 && month <= 12) return { year, month, day, precision: 'month' };
  }
  if (Number.isFinite(fallbackYear)) {
    m = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(s);
    if (m) {
      const month = Number(m[1]);
      const day = Number(m[2]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const year = (referenceDate && referenceDate.month >= 11 && month <= 2) ? fallbackYear + 1 : fallbackYear;
        return { year, month, day, precision: 'day' };
      }
    }
    m = /(\d{1,2})\s*月\s*(上旬|初|中旬|下旬|底)?/.exec(s);
    if (m) {
      const month = Number(m[1]);
      const part = m[2] || '';
      const day = part === '中旬' ? 15 : (part === '下旬' || part === '底' ? 25 : 1);
      if (month >= 1 && month <= 12) {
        const year = (referenceDate && referenceDate.month >= 11 && month <= 2) ? fallbackYear + 1 : fallbackYear;
        return { year, month, day, precision: 'month' };
      }
    }
  }
  return null;
}

function resolveCurrentStoryDate(state, options = {}) {
  if (options.currentSceneTime) {
    const parsed = parseStoryDate(options.currentSceneTime);
    if (parsed) return parsed;
  }
  const archive = Array.isArray(options.archive) ? options.archive : [];
  for (let i = archive.length - 1; i >= 0; i--) {
    const st = archive[i] && archive[i].index && archive[i].index.sceneTime;
    const parsed = parseStoryDate(st);
    if (parsed) return parsed;
  }
  return parseStoryDate(state && state.scene);
}

function estimateRelativeDueDay(dueAndText, createdDate) {
  const s = String(dueAndText || '');
  if (!s.trim()) return null;
  if (/明年|来年/.test(s)) {
    return { targetDay: createdDate ? storyDateToDayNumber({ year: createdDate.year + 1, month: 1, day: 1 }) : null };
  }
  if (/半年[后之]/.test(s)) {
    return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + 180 : null };
  }
  if (/下个?季度/.test(s)) {
    return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + 90 : null };
  }
  if (/下个?月|下月/.test(s)) {
    const target = createdDate
      ? { year: createdDate.month === 12 ? createdDate.year + 1 : createdDate.year, month: createdDate.month === 12 ? 1 : createdDate.month + 1, day: 1 }
      : null;
    return { targetDay: target ? storyDateToDayNumber(target) : null };
  }
  let m = /(\d+|[两二三四五六七八九十])个?月[后之]/.exec(s);
  if (m) {
    const n = parseSmallCount(m[1]);
    if (n >= 1) return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + n * 30 : null };
  }
  if (/下(?:周|星期|礼拜)/.test(s)) {
    return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + 7 : null };
  }
  m = /(\d+|[两二三四])(?:周|星期|礼拜)[后之]/.exec(s);
  if (m) {
    const n = parseSmallCount(m[1]);
    if (n >= 1) return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + n * 7 : null };
  }
  m = /(\d+|[四五六七八九十])天[后之]/.exec(s);
  if (m) {
    const n = parseSmallCount(m[1]);
    if (n > PROMISE_WAKE_HORIZON_DAYS) return { targetDay: createdDate ? storyDateToDayNumber(createdDate) + n : null };
  }
  return null;
}

function isPromiseMentionedByUser(promise, userMentionText, characterNames) {
  const mention = String(userMentionText || '').trim();
  if (!mention) return false;
  let cleaned = String(promise && promise.text || '');
  for (const name of Array.isArray(characterNames) ? characterNames : []) {
    const n = String(name || '').trim();
    if (n) cleaned = cleaned.split(n).join(' ');
  }
  cleaned = cleaned.replace(/主控|约定|承诺|一起|下个月|下月|下周|下星期|下礼拜|明年|准备|计划|去|到|和|跟|与|的|了|在/g, ' ');
  const segments = cleaned.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,}/g) || [];
  for (const seg of segments) {
    if (mention.includes(seg)) return true;
    if (seg.length > 2) {
      for (let i = 0; i <= seg.length - 2; i++) {
        if (mention.includes(seg.slice(i, i + 2))) return true;
      }
    }
  }
  return false;
}

function isPromiseActiveForInjection(promise, ctx) {
  if (isPromiseMentionedByUser(promise, ctx.userMentionText, ctx.characterNames)) return true;
  const horizon = Number.isFinite(ctx.horizonDays) ? ctx.horizonDays : PROMISE_WAKE_HORIZON_DAYS;
  const overdueLimit = Number.isFinite(ctx.overdueDays) ? ctx.overdueDays : PROMISE_OVERDUE_HIDE_DAYS;
  const currentDate = ctx.currentDate;
  const fallbackYear = currentDate ? currentDate.year : null;
  const dueDate = parseStoryDate(promise && promise.due, fallbackYear, currentDate)
    || parseStoryDate(promise && promise.text, fallbackYear, currentDate);
  if (dueDate && currentDate) {
    const diffDays = storyDateToDayNumber(dueDate) - storyDateToDayNumber(currentDate);
    return diffDays <= horizon && diffDays >= -overdueLimit;
  }
  const sourceEntry = promise && promise.sourceTurn && Array.isArray(ctx.archive)
    ? ctx.archive.find((e) => e && e.turnId === promise.sourceTurn)
    : null;
  const createdDate = parseStoryDate(sourceEntry && sourceEntry.index && sourceEntry.index.sceneTime) || currentDate;
  const rel = estimateRelativeDueDay(`${promise && promise.due || ''} ${promise && promise.text || ''}`, createdDate);
  if (rel) {
    if (rel.targetDay !== null && currentDate) {
      const diffDays = rel.targetDay - storyDateToDayNumber(currentDate);
      return diffDays <= horizon && diffDays >= -overdueLimit;
    }
    return false;
  }
  return true;
}

function isIntelActiveForInjection(intel, ctx) {
  const text = String(intel && intel.text || '');
  if (/主控|玩家/.test(text)) return true;
  const characters = Array.isArray(ctx && ctx.characters) ? ctx.characters : [];
  const mention = String(ctx && ctx.mentionText || '');
  const related = new Set();
  for (const k of Array.isArray(intel && intel.knownBy) ? intel.knownBy : []) {
    const name = String(k || '').trim();
    if (name && name !== '主控' && name !== '玩家') related.add(name);
  }
  for (const c of characters) {
    const name = String(c && c.name || '').trim();
    if (name && text.includes(name)) related.add(name);
  }
  if (!related.size) return true;
  for (const name of related) {
    const charObj = characters.find((c) => String(c && c.name || '').trim() === name);
    if (charObj && String(charObj.presence || '').trim() === '在场') return true;
    if (mention && mention.includes(name)) return true;
  }
  let cleaned = text;
  for (const name of related) cleaned = cleaned.split(name).join(' ');
  cleaned = cleaned.replace(/未公开|秘密|隐瞒|其实|已经|正在|关系|计划|的|了|在|与|和/g, ' ');
  const segments = cleaned.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,}/g) || [];
  return segments.some((seg) => mention.includes(seg));
}

function formatCharacterLine(c, fields) {
  const details = fields
    .map((key) => [key, String(c[key] || '').trim()])
    .filter(([key, value]) => value && !(CLEARABLE_CHARACTER_FIELDS.has(key) && CLEAR_SENTINEL_RE.test(value)))
    .map(([key, value]) => `${CHARACTER_FIELD_LABELS[key]}=${value}`);
  return c.name ? `人物【${c.name}】${details.join('；')}` : '';
}

function isCharacterActiveForInjection(c, recentTurnIds, mentionText) {
  const name = String(c && c.name || '').trim();
  if (!name) return false;
  if (String(c.presence || '').trim() === '在场') return true;
  if (mentionText && mentionText.includes(name)) return true;
  if (c.sourceTurn && recentTurnIds.has(String(c.sourceTurn))) return true;
  return false;
}

export function formatMemoryState(stateRaw, options = {}) {
  const state = normalizeState(stateRaw);
  const lines = [];
  if (state.scene.trim()) lines.push('场景：' + state.scene.trim());
  const threshold = Number.isFinite(options.foldThreshold) ? options.foldThreshold : CHARACTER_FOLD_THRESHOLD;
  const activeWindow = Number.isFinite(options.activeWindow) ? options.activeWindow : CHARACTER_ACTIVE_WINDOW;
  const shouldFold = options.foldDormant === true && state.characters.length > threshold;
  const recentTurnIds = shouldFold
    ? new Set((Array.isArray(options.archive) ? options.archive : []).slice(-activeWindow).map((e) => String(e && e.turnId || '')).filter(Boolean))
    : null;
  const mentionText = shouldFold ? String(options.mentionText || '') : '';
  for (const c of state.characters) {
    const fields = (!shouldFold || isCharacterActiveForInjection(c, recentTurnIds, mentionText))
      ? CHARACTER_FIELDS
      : DORMANT_CHARACTER_FIELDS;
    const line = formatCharacterLine(c, fields);
    if (line) lines.push(line);
  }
  let openPromises = state.promises.filter((p) => p.status !== 'done');
  if (options.foldFarPromises === true && openPromises.length) {
    const currentDate = resolveCurrentStoryDate(state, options);
    const characterNames = state.characters.map((c) => c && c.name).filter(Boolean);
    const promiseCtx = {
      currentDate,
      archive: options.archive,
      userMentionText: options.promiseMentionText || '',
      characterNames,
      horizonDays: options.promiseHorizonDays ?? PROMISE_WAKE_HORIZON_DAYS
    };
    openPromises = openPromises.filter((p) => isPromiseActiveForInjection(p, promiseCtx));
  }
  if (openPromises.length) lines.push('备忘约定（未到时间勿提）：' + openPromises.map((p) => `${p.text}${p.due ? `（${p.due}）` : ''}`).join('｜'));
  const activeEvents = options.foldFinishedEvents === true
    ? state.events.filter((e) => !FINISHED_EVENT_STAGE_RE.test(String(e && e.stage || '').trim()))
    : state.events;
  if (activeEvents.length) lines.push('进行中事件：' + activeEvents.map((e) => `${e.text}${e.stage ? `→${e.stage}` : ''}`).join('｜'));
  const activeIntel = options.foldOffscreenIntel === true
    ? state.intel.filter((i) => isIntelActiveForInjection(i, { characters: state.characters, mentionText: options.mentionText || '' }))
    : state.intel;
  if (activeIntel.length) lines.push('关系与秘密知情：' + activeIntel.map((i) => `${i.text}【可知：${(i.knownBy || []).join('、') || '暂无'}】`).join('｜'));
  return lines.join('\n');
}

const RECALL_STATE_CHARACTER_FIELDS = ['core', 'presence', 'relation', 'stage', 'mood', 'goal'];

/** 召回消歧精简状态：只保留场景、人物核心/关系/在场/情绪/目标与未完成约定/进行中事件，省略外貌/性癖/气质等大字段。 */
export function formatMemoryStateForRecall(stateRaw) {
  const state = normalizeState(stateRaw);
  const lines = [];
  if (state.scene.trim()) lines.push('场景：' + state.scene.trim());
  for (const c of state.characters) {
    const details = RECALL_STATE_CHARACTER_FIELDS
      .map((key) => [key, String(c[key] || '').trim()])
      .filter(([, value]) => value)
      .map(([key, value]) => `${({ core: '核心', presence: '在场', relation: '关系', stage: '阶段', mood: '情绪', goal: '目标' })[key]}=${value}`);
    if (c.name) lines.push(`人物【${c.name}】${details.join('；')}`);
  }
  const openPromises = state.promises.filter((p) => p.status !== 'done');
  if (openPromises.length) lines.push('未完成约定：' + openPromises.map((p) => `${p.text}${p.due ? `（${p.due}）` : ''}`).join('｜'));
  if (state.events.length) lines.push('进行中事件：' + state.events.map((e) => `${e.text}${e.stage ? `→${e.stage}` : ''}`).join('｜'));
  return lines.join('\n');
}

export function formatCurrentMemoryState(memory, options = {}) {
  if (!memory || !memory.state) return '';
  const body = formatMemoryState(memory.state, {
    foldDormant: options.foldDormant !== false,
    foldFarPromises: options.foldFarPromises !== false,
    foldFinishedEvents: options.foldFinishedEvents !== false,
    foldOffscreenIntel: options.foldOffscreenIntel !== false,
    archive: memory.archive,
    mentionText: options.mentionText || '',
    promiseMentionText: options.promiseMentionText || '',
    currentSceneTime: options.currentSceneTime || '',
    promiseHorizonDays: options.promiseHorizonDays,
    foldThreshold: options.foldThreshold,
    activeWindow: options.activeWindow
  });
  if (!body) return '';
  return '【当前状态账本】（记录当前有效状态；与最近一轮状态栏存在新旧差异时，以最近一轮为准。角色卡提供初始一句话核心、人格、外貌与性癖，首次补全值和明确后续变化以账本为准；一句话核心只在身份、主要矛盾或长期处境变化时更新，核心人格不得单轮骤变。人物已在场时，最近场外状态仅供衔接，不覆盖当前正文；场外旁白、性癖与内在气质均不等于主控知情。备忘约定仅为静默备忘：未临近或未到约定时间前，严禁角色在日常对话中反复提起、催促或强行铺垫，只有临近/到达约定时间或用户主动提及时才自然提及。人物的个人计划/长期目标与背景进行中事件仅作生活重心与世界底噪，无关日常闲聊或亲密场景勿反复强行提及；但当角色的目标、个人计划或未满足的情感/亲密诉求遇到合适时机时，应自然驱动其当下主动行动或场外推进。关系与秘密知情仅用于防止不知情者说漏嘴，禁止每轮刻意铺垫或让角色动辄“欲言又止、眼神闪烁”）\n' + body;
}

function parseJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* continue */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fence) {
    try { return JSON.parse(fence[1].trim()); } catch { /* continue */ }
  }
  for (const match of [text.match(/\{[\s\S]*\}/), text.match(/\[[\s\S]*\]/)]) {
    if (!match) continue;
    try { return JSON.parse(match[0]); } catch { /* continue */ }
  }
  return null;
}

function memoryApiOrThrow(config) {
  const api = resolveMemoryApi((config && config.api) || {});
  if (!api.baseUrl || !api.apiKey || !api.model) throw new Error('记忆副 API 配置不完整');
  return api;
}

export function memoryStateForRound(state, round) {
  const source = state && typeof state === 'object' ? state : emptyMemoryState();
  const raw = `${String(round && round.user && round.user.content || '')}\n${String(round && round.assistant && round.assistant.content || '')}`;
  const characters = Array.isArray(source.characters)
    ? source.characters.filter((character) => String(character.name || '').trim() && raw.includes(String(character.name || '').trim()))
    : [];
  return { ...source, characters };
}

export function characterCardForMemoryRound(character, state, round) {
  const relevant = memoryStateForRound(state, round);
  const existing = Array.isArray(state && state.characters) ? state.characters : [];
  // kinks 允许对无特殊 XP 或未成年角色留空，不能因为 kinks 为空就每轮重复附带整份角色卡
  const needsCard = !existing.length || !relevant.characters.length || relevant.characters.some(
    (item) => !String(item.core || '').trim() || REQUIRED_PROFILE_FIELDS.some((field) => !String(item[field] || '').trim())
  );
  return needsCard ? assembleCardDescription(character) : '';
}

/** 副 API 一次调用：生成一轮索引卡 + 增量状态补丁。 */
export async function processRoundForMemory(round, context = {}) {
  const config = await getConfig();
  const api = memoryApiOrThrow(config);
  const entry = archiveEntryForRound(round, context.greeting || '');
  const rawReply = cleanAssistantForArchive(round && round.assistant && round.assistant.content);
  const rawTurn = {
    userText: String(round && round.user && round.user.content || ''),
    assistantText: context.greeting ? `【开场白】\n${context.greeting}\n\n【本轮回复】\n${rawReply}` : rawReply
  };
  const prompt = `请为这一轮角色扮演对话建立“召回索引卡”，上报真实状态变化，并补全本轮重要人物首次缺失的固定设定。

只输出一个 JSON 对象：
{
 "index":{"title":"含人名和事件的短标题","summary":"可独立阅读的一到两句摘要","characters":["全名"],"location":"地点","sceneTime":"本轮剧情年月日+时分，必填","keywords":["专名与关键概念"],"aliases":["以后提起此事的其他常见说法"],"topics":["关系/约定/亲密/工作/场外等"],"importance":1},
 "statePatch":{
  "scene":"当前场景；无变化留空",
  "characters":[{"name":"全名","core":"一句话核心，20字以内：身份+当前主要矛盾或目标+当前状态","presence":"在场/不在场；有变化才填","offscreen":"不在场重要NPC模块的最近状态，含最后确认时段","appearance":"一行当前外貌身材；含明确持续变化","kinks":"成年角色稳定特殊XP；普通体位/力度/节奏偏好不算，首次补全后固定","sexExp":"性经历（照抄状态栏🍆性经历或角色卡设定，如总共1人合计:3次/无；确定后固定，仅本轮实际发生实质性行为时才更新）","outerAura":"外人第一眼感受到的气质","innerAura":"实际内在气质","relation":"当前关系名分","stage":"阶段","scores":"只照抄状态栏三轴","mood":"当前情绪","goal":"当前最想达成或满足的诉求（含非主控向的现实私心、事务，以及暂时被阻力压下的情感/亲密念头；须有正文或心声明确依据，禁止脑补，达成或放弃后清空）","agreement":"已明确的关系约定","boundaries":"当前亲密接受边界","knowledge":"当前知道的关键情报","plans":"正在推进的个人计划","evidence":"本轮正文/状态栏证据，或首次设定补全"}],
  "promises":[{"id":"旧条目id；新增留空","text":"约定","status":"open/done","due":"具体剧情到期时间（结合本轮sceneTime把下个月/下周五/明天尽量换算成具体年月或年月日，如2026年6月、2026年5月22日；无具体时间再写触发条件）","evidence":"证据","op":"upsert/remove"}],
  "events":[{"id":"旧id/新增留空","text":"事件名","stage":"当前阶段","evidence":"证据","op":"upsert/remove"}],
  "intel":[{"id":"旧id/新增留空","text":"符合白名单的关系或秘密","knownBy":["当前全量知情人"],"evidence":"证据及提前知情会改变什么","op":"upsert/remove"}]
 }
}

硬性规则：
1. 索引摘要必须写具体人名，禁止只用她/他/对方；keywords 与 aliases 用于以后找回这一轮详细原文。sceneTime 必须从本轮状态栏📅日期与🕑时间提取完整剧情日期时间，禁止留空、只写时段或使用现实发送时间；状态栏缺失时才结合当前状态和上一轮时间合理补全。
2. statePatch 只写变化项与首次缺失设定；没提到的旧数据保持原样。禁止因旧约定本轮没出现就标 done，删除必须 op=remove 且有明确依据。人物的 goal/plans/agreement 已结束或取消时可填「无」清空，避免过期计划长期滞留。
3. 本轮重要或持续互动人物首次进入账本，或上述固定字段仍为空时，必须补齐缺失值：角色卡已有内容优先照抄，缺失处结合年龄、职业、人设、正文与世界背景生成，生成后即为固定正史，后续不得重抽，只有怀孕、伤病、体重变化等明确事件才更新当前外貌。女性 appearance 包含神似明星、身高、体重、三围、罩杯；男性包含身高、体重、性器长度与粗度，数值须合理协调，明星不照抄示例且避免不同角色重复。一次性路人/功能NPC不要建立完整人物状态。
4. core 是人物当前的一句话锚点，20字以内，用大白话说明身份、当前主要矛盾或目标及当前状态，没有主要矛盾时不硬编。首次缺失时必须补齐：角色卡有【一句话核心】就原文照抄，否则结合本轮正文与人设生成。后续只有身份、主要矛盾或长期处境确实变化才更新；单轮情绪、争吵、亲密或一次选择不得重写。core 不属于锁定固定档案，但必须防止无理由漂移。
5. kinks 与 sexExp：kinks 只给成年角色生成；未成年角色不生成性癖或性器信息。性癖是对特定情境、权力关系、对象特征或行为模式的稳定而特别的性唤起倾向，不是一切喜欢或舒服。首次补全可依据人设生成1-2项真正符合定义的特殊XP；后续新增必须有角色卡明示、角色明确自认，或至少两次不同场景主动寻求的稳定模式。喜欢某体位、快慢、力度、亲吻、拥抱、情话、普通地点、一般亲密行为、一次好奇/配合/高潮及主控单方面偏好均不算性癖，禁止换词包装后新增。性癖属于AI内部设定，不等于主控知情或角色会立即表现。sexExp 首次入库优先照抄状态栏性经历或角色卡设定（如「总共1人合计:3次」或「无」），确定后严格锁定，仅当本轮正文实际发生实质性性行为时才按真实变化递增更新人数与次数；未发生时禁止估算、改写或飘移（未成年或非亲密线角色可留空）。外在/内在气质可以一致，禁止为反差而反差，内在气质不因一次失态永久重写。
6. 发生关系不自动等于恋爱；炮友不自动获得恋人式占有权。一次亲密、心软或吃醋不得无依据改写永久人格、性观念或既有关系约定。
7. 三轴数值只抄本轮状态栏，禁止估算；角色未出场则不要更新其数值。
8. 「不在场重要NPC」有实际进展时，更新该人物 presence=不在场、offscreen 及有依据的 mood/goal/plans；只是照抄旧状态则不要重复上报。NPC实体入场时更新 presence=在场，offscreen 保留作最近场外衔接，不得覆盖当前正文。
9. 场外地点绝不能覆盖主控所在的 scene。普通场外生活不得自动修改 relation/stage/scores/boundaries 或永久人格。场外旁白不等于主控知情。
10. intel 只允许这些类别：未公开的恋爱/婚姻/血缘/真实身份；未公开怀孕/疾病/伤情；未公开离职/裁员/转学/财务危机；犯罪/报复/危险计划；明确要求保密的行程/约定/计划。且必须同时满足：至少一个相关者目前不能知道、提前知道会改变其台词/决定/冲突、有明确正文依据；缺一不加，拿不准不加。天气、衣着、普通地点、饮食、公开新闻/关系、普通情绪、一次性对话、一般喜好及当前状态可见事实禁止加入。
11. 同一关系或秘密只保留一条，知情人增加必须用旧id更新全量 knownBy，不得新建重复条目；完全公开后可 op=remove，把事实留在人物状态或 events。有重要公共事件时才更新 events；事件完结或平息结束后用 op=remove 移除，不要长期保留已完结事件。
12. 没有变化且没有首次补全需要时，对应数组输出 []。不要编造。已锁定固定档案中的值必须原样沿用、不得重抽；外貌只按原文明确后续事件更新。

【当前状态账本（含旧条目id）】
${JSON.stringify(context.currentState || emptyMemoryState())}

【角色卡设定（仅用于本轮人物首次或缺失字段初始化，不得每轮重抄）】
${String(context.characterCard || '').trim() || '无'}

【已锁定人物固定档案（仅供重建时保留，不得重抽）】
${JSON.stringify(context.lockedProfiles || {})}

【对话补充设定（仅供理解，不入索引）】
${String(context.supplement || '').trim() || '无'}

【主模型记忆修正（如有，作为权威更正）】
${(context.corrections || []).join('\n') || '无'}

【本轮对话原文】
用户：${rawTurn.userText}

AI：${rawTurn.assistantText}`;
  const raw = await sendChat([
    { role: 'system', content: '你是原文记忆索引与状态抽取助手。只输出合法 JSON，不输出解释。' },
    { role: 'user', content: prompt }
  ], { api, usageContext: { kind: 'memory', subTask: 'memoryArchive', subLabel: '记忆索引与状态' } });
  const parsed = parseJson(raw);
  entry.index = normalizeIndexCard(parsed && (parsed.index || parsed.card), rawTurn.userText + ' ' + rawTurn.assistantText);
  return {
    entry,
    statePatch: parsed && parsed.statePatch && typeof parsed.statePatch === 'object' ? parsed.statePatch : {}
  };
}

/** 回复完成后整理所有已退出最近一轮窗口的轮次；旧轮次编辑只重建索引，不擅自改当前状态。 */
export async function catchUpMemoryArchive(chat, character, rounds, hooks = {}) {
  ensureMemoryEngine(chat.memory);
  const list = Array.isArray(rounds) ? rounds.filter((r) => !r.user.meta) : [];
  const targets = list.slice(0, -RECENT_RAW_TURNS);
  let processed = 0;
  for (const round of targets) {
    const candidate = archiveEntryForRound(round, '');
    const existingIndex = chat.memory.archive.findIndex((a) => a.turnId === candidate.turnId);
    const existing = existingIndex >= 0 ? chat.memory.archive[existingIndex] : null;
    if (existing && existing.revision === candidate.revision && existing.index) continue;
    if (!existing && chat.memory.engineStartedAt && candidate.turnTimestamp && candidate.turnTimestamp < chat.memory.engineStartedAt) continue;

    hooks.onStatus?.(`正在整理第 ${candidate.round ?? '—'} 轮记忆…`, 'info');
    const greeting = processed === 0 && !chat.memory.archive.length ? (hooks.greeting || '') : '';
    const result = await processRoundForMemory(round, {
      currentState: memoryStateForRound(chat.memory.state, round),
      supplement: chat.memory.supplement || '',
      corrections: extractMemoryCorrections(round.assistant.content || ''),
      characterName: character.name || '',
      characterCard: characterCardForMemoryRound(character, chat.memory.state, round),
      lockedProfiles: chat.memory.profiles || {},
      greeting
    });
    if (existing) {
      result.entry.stateAfter = null;
      chat.memory.archive[existingIndex] = result.entry;
      chat.memory.state.stale = true;
    } else {
      chat.memory.state = applyMemoryStatePatch(chat.memory.state, result.statePatch, result.entry.turnId);
      syncMemoryProfiles(chat.memory);
      result.entry.stateAfter = makeMemoryStateSnapshot(chat.memory.state);
      chat.memory.archive.push(result.entry);
    }
    processed++;
    await saveChat(chat).catch(() => {});
  }
  if (processed) hooks.onStatus?.(`已整理 ${processed} 轮原文记忆`, 'success');
  await catchUpLongTermMemories(chat, hooks);
  return processed;
}

/** 本地检查整理进度：所有连续待整理的新轮次都带原文，直到最近一张有效索引。 */
export function getMemoryRawWindowSize(memory, rounds) {
  const list = Array.isArray(rounds) ? rounds.filter((r) => !r.user.meta) : [];
  if (!list.length) return 0;
  let size = Math.min(RECENT_RAW_TURNS, list.length);
  const startedAt = memory && memory.engineStartedAt ? String(memory.engineStartedAt) : '';
  for (let i = list.length - 1; i >= 0; i--) {
    const round = list[i];
    const entry = archiveEntryForRound(round);
    if (startedAt && entry.turnTimestamp && entry.turnTimestamp < startedAt) break;
    const found = memory && Array.isArray(memory.archive)
      ? memory.archive.find((a) => a.turnId === entry.turnId)
      : null;
    if (found && found.index && found.revision === entry.revision) break;
    size = list.length - i;
  }
  return Math.min(size, list.length);
}

/** 兼容旧调用：是否存在基础原文窗口之外的待整理轮次。 */
export function needsMemoryRawFallback(memory, rounds) {
  return getMemoryRawWindowSize(memory, rounds) > RECENT_RAW_TURNS;
}

/** 已入库轮次被编辑后：旧索引立即停用，当前状态等待手动重建；最新未入库轮次无需处理。 */
export function markMessageMemoryEdited(chat, message) {
  if (!chat || !Array.isArray(chat.messages) || !message) return false;
  const index = chat.messages.indexOf(message);
  if (index < 0) return false;
  let user = message.role === 'user' ? message : null;
  if (!user) {
    for (let i = index - 1; i >= 0; i--) {
      if (chat.messages[i].role === 'user') { user = chat.messages[i]; break; }
    }
  }
  if (!user) return false;
  const turnId = turnIdOf({ user });
  const entry = chat.memory && Array.isArray(chat.memory.archive)
    ? chat.memory.archive.find((a) => a.turnId === turnId)
    : null;
  if (!entry) return false;
  entry.index = null;
  entry.stateAfter = null;
  markLongTermMemoryEdited(chat.memory, turnId);
  if (chat.memory.state) chat.memory.state.stale = true;
  return true;
}

/** 编辑并重发：删除目标轮及之后的档案，恢复重发点之前的最近状态快照。 */
export function truncateMemoryForResend(chat, userMessage) {
  if (!chat || !userMessage) return;
  ensureMemoryEngine(chat.memory);
  const messageIndex = chat.messages.indexOf(userMessage);
  const allowed = new Set(chat.messages.slice(0, Math.max(0, messageIndex))
    .filter((m) => m.role === 'user').map((user) => turnIdOf({ user })));
  chat.memory.archive = chat.memory.archive.filter((entry) => allowed.has(entry.turnId));
  filterLongTermSummariesForTurns(chat.memory, allowed);
  const snapshot = [...chat.memory.archive].reverse().find((entry) => entry && entry.stateAfter);
  chat.memory.state = snapshot ? restoreMemoryStateSnapshot(snapshot.stateAfter, chat.memory) : emptyMemoryState();
  chat.memory.recallLog = [];
}

function selectorCards(memory, excluded) {
  return memory.archive.filter((entry) => entry && entry.index && !excluded.has(entry.turnId));
}

export function chunkRecallCards(cards, size = RECALL_BATCH_SIZE) {
  const chunks = [];
  for (let i = 0; i < cards.length; i += size) chunks.push(cards.slice(i, i + size));
  return chunks;
}

function recallScopeRank(scope) {
  return ({ none: 0, normal: 1, specific: 2, review: 3 })[scope] ?? 1;
}

/** 普通续写后置去掉常驻重复项；明确旧事、长线回顾或原文核验仍可召回长期覆盖区。 */
export function filterCoveredRecallRows(rows, scope, coveredTurnIds, needsDetail = false) {
  const list = Array.isArray(rows) ? rows : [];
  if (scope !== 'normal' || needsDetail) return list;
  const covered = coveredTurnIds instanceof Set ? coveredTurnIds : new Set(coveredTurnIds || []);
  return list.filter((row) => !covered.has(String(row && (row.turnId || row.id) || '')));
}

/** 远史默认只给摘要；只有明确核对原话/细节或摘要冲突时，最近两轮 high 才展开原文。 */
export function finalizeRecallSelections(memory, rows, scope = 'normal', options = {}) {
  const safeScope = ['none', 'normal', 'specific', 'review'].includes(scope) ? scope : 'normal';
  if (safeScope === 'none') return [];
  const limit = safeScope === 'review' ? MEMORY_RECALL_LIMIT : (safeScope === 'specific' ? 8 : 6);
  const seen = new Set();
  const valid = [];
  const ordered = (Array.isArray(rows) ? rows : []).slice().sort((a, b) => {
    const rank = (level) => level === 'high' ? 0 : 1;
    return rank(a && a.level) - rank(b && b.level);
  });
  for (const row of ordered) {
    const turnId = String(row && (row.turnId || row.id) || '');
    const level = row && row.level === 'medium' ? 'medium' : (row && row.level === 'low' ? 'low' : 'high');
    if (!turnId || seen.has(turnId) || level === 'low') continue;
    const index = memory.archive.findIndex((a) => a.turnId === turnId && a.index);
    if (index < 0) continue;
    seen.add(turnId);
    valid.push({
      turnId,
      level,
      reason: String(row.reason || '').trim(),
      includeContext: row.includeContext === true,
      entry: memory.archive[index],
      before: row.includeContext === true && index > 0 ? memory.archive[index - 1].index?.summary || '' : '',
      after: row.includeContext === true && index < memory.archive.length - 1 ? memory.archive[index + 1].index?.summary || '' : ''
    });
    if (valid.length >= limit) break;
  }
  const high = valid.filter((r) => r.level === 'high');
  const newest = high.slice().sort((a, b) => memory.archive.indexOf(a.entry) - memory.archive.indexOf(b.entry))
    .slice(-MEMORY_RECALL_DETAIL_LIMIT);
  const detailIds = options.allowDetail === true ? new Set(newest.map((r) => r.turnId)) : new Set();
  valid.forEach((recall) => { recall.detail = detailIds.has(recall.turnId); });
  return valid;
}

export function queryNeedsHistoricalDetail(text) {
  const value = String(text || '');
  return /原话|逐字|原文|详细|细节|具体(?:怎么|如何|过程|互动|说了|说了什么)|当时(?:说|回答|回应|怎么互动)|说了什么|怎么说的/.test(value);
}

/**
 * 判断本轮发送前是否真的需要阻塞调用副 API 召回：
 * 若所有候选索引卡均已全量常驻在「连续剧情脉络」中（例如尚未生成长期压缩的前 10 轮），
 * 且本轮输入未要求核验原话/逐字细节，则跳过召回以省去无意义的延迟与 token。
 */
export function shouldRunMemoryRecall(memory, query = {}) {
  if (!memory || !Array.isArray(memory.archive)) return false;
  const excluded = new Set(query.excludeTurnIds || []);
  const candidates = selectorCards(memory, excluded);
  if (!candidates.length) return false;
  if (queryNeedsHistoricalDetail(query.userMessage)) return true;
  const continuousIds = new Set(getContinuousIndexEntries(memory).map((entry) => String(entry.turnId)));
  return candidates.some((entry) => !continuousIds.has(String(entry.turnId)));
}

/** 优先从最近回复状态栏提取最新剧情时间，依次回退最新索引 sceneTime 与当前状态 scene。 */
export function resolveRecallReferenceTime(query = {}) {
  const fromRecent = sceneTimeFromText(query && query.recentAssistant);
  if (fromRecent) return fromRecent;
  const fromArchive = String(query && query.latestArchiveSceneTime || '').trim();
  if (fromArchive) return fromArchive;
  const fromScene = String(query && query.currentState && query.currentState.scene || '').trim();
  return fromScene || '未记录';
}

async function requestRecallBatch(api, cards, query, phase = 'coarse') {
  const finalPhase = phase === 'final';
  const prompt = `请从索引卡中找出本轮真正需要的历史记忆。允许一个也不选，禁止为凑数而选。

只输出 JSON：{"rewrittenQuery":"结合上下文后的明确检索意图","needsRerank":false,"needsDetail":false,"scope":"none/normal/specific/review","recall":[{"turnId":"原id","level":"high/medium/low","reason":"一句理由","includeContext":false}]}
turnId 必须照抄。scope 含义：none=当前状态足够或无历史需要；normal=普通续写；specific=针对某件旧事；review=明确要求回顾一段长期关系/事件线。远史默认只返回索引摘要；只有用户明确问原话、具体互动细节，或不同摘要存在必须核验的冲突时才设 needsDetail=true。

选择纪律：
1. high=能直接回答当前问题、解释当前冲突或提供不可缺少的前因；medium=人物与主题相关，可作背景摘要；low=只有人名/地点/关系/物品/情绪等宽泛重合。low 会在本地直接丢弃。
2. 人名、地点、关系、当前状态只用于定位与消歧，不能单独构成召回理由。纯人名最多选一条 medium，也可为空。
3. 普通续写默认少选或不选；specific 围绕一件事，不多带其他经历；review 才选择多个关键节点。
4. 同一事件的多轮过程不得全选：普通问题选最直接一轮；长线回顾选起点/转折/结果/最新进展。
5. 最近一轮已直接携带，不要选排除项。索引卡中带 "covered":true 的轮次已由连续索引或长期摘要常驻提供：normal 不要重复选择；specific/review 因长期摘要可能漏细节，仍可选择最相关轮次；needsDetail 时也可用于原文核验。需要前因后果时才设 includeContext=true。
6. 粗筛时先结合行动选项、当前状态与最近对话，把“她/那件事/还记得吗”等模糊说法改写为 rewrittenQuery；只能明确已有指代，禁止添加未发生的事实。涉及“昨天/前天/上周/上次”等相对时间时，必须按当前剧情日期换算成绝对日期或日期范围写进 rewrittenQuery，只使用索引 sceneTime 消歧，禁止参考现实时间或 turnTimestamp。specific/review 在多个候选需要辨析或组织关键节点时设 needsRerank=true；只有一个明确候选可设 false。normal 仅在指代不清楚或候选相似时设为 true。
7. ${finalPhase ? '本次是复选：依据已明确检索意图严格精选，不得选择候选卡之外的 turnId。' : '本次是粗筛：保留真正相关的候选，但不要为凑数放宽到纯人名或宽泛话题重合。'}

【本轮输入】
${String(query.userMessage || '')}

【已明确检索意图】
${String(query.rewrittenQuery || '尚未改写')}

【行动选项解析（与主 API 共用）】
${String(query.actionContext || '自由输入或无可用选项')}

【当前剧情时间（相对日期换算基准）】
${resolveRecallReferenceTime(query)}

【当前状态（仅用于消歧）】
${formatMemoryStateForRecall(query.currentState) || '无'}

【最近一轮对话】
用户：${String(query.recentUser || '')}
AI：${cleanRecentAssistantForRecall(query.recentAssistant || '')}

【本批索引卡】
${JSON.stringify(cards)}`;
  const raw = await sendChat([
    { role: 'system', content: '你是分级历史检索器。只输出合法 JSON，宁缺毋滥，禁止编造 turnId。' },
    { role: 'user', content: prompt }
  ], { api, usageContext: { kind: 'memory', subTask: 'recall', subLabel: '历史记忆召回' } });
  const parsed = parseJson(raw);
  const rows = Array.isArray(parsed) ? parsed : (parsed && (parsed.recall || parsed.recalls)) || [];
  const scope = parsed && !Array.isArray(parsed) && ['none', 'normal', 'specific', 'review'].includes(parsed.scope) ? parsed.scope : 'normal';
  const rewrittenQuery = parsed && !Array.isArray(parsed) ? String(parsed.rewrittenQuery || '').trim().slice(0, 240) : '';
  const needsRerank = Boolean(parsed && !Array.isArray(parsed) && parsed.needsRerank === true);
  const needsDetail = Boolean(parsed && !Array.isArray(parsed) && parsed.needsDetail === true);
  return { rows: Array.isArray(rows) ? rows : [], scope, rewrittenQuery, needsRerank, needsDetail };
}

function recallCandidateCards(cards, rows) {
  const ids = new Set(rows.map((row) => String(row && (row.turnId || row.id) || '')));
  return cards.filter((card) => ids.has(card.turnId));
}

function rowsFromCandidates(rows, candidateCards) {
  const allowed = new Set(candidateCards.map((card) => card.turnId));
  return rows.filter((row) => allowed.has(String(row && (row.turnId || row.id) || '')));
}

/** 查询改写并入粗筛；普通且明确时一次完成，复杂回忆或大量索引才复选。 */
export async function runRecallPipeline(cards, query, request) {
  const batches = chunkRecallCards(cards);
  let scope = 'normal';
  let rows = [];
  let rewrittenQuery = '';
  let reranked = false;
  let needsDetail = queryNeedsHistoricalDetail(query.userMessage);
  if (batches.length === 1) {
    const result = await request(batches[0], query, 'coarse');
    rows = result.rows;
    scope = result.scope;
    rewrittenQuery = result.rewrittenQuery || '';
    needsDetail = needsDetail || result.needsDetail === true;
    const candidateCards = recallCandidateCards(cards, rows);
    const needsRerank = result.needsRerank || (candidateCards.length > 1 && (scope === 'specific' || scope === 'review'));
    if (candidateCards.length && needsRerank) {
      const merged = await request(candidateCards, { ...query, recallScope: scope, rewrittenQuery }, 'final');
      rows = rowsFromCandidates(merged.rows, candidateCards);
      scope = merged.scope;
      rewrittenQuery = merged.rewrittenQuery || rewrittenQuery;
      needsDetail = needsDetail || merged.needsDetail === true;
      reranked = true;
    }
  } else {
    const settled = await Promise.allSettled(batches.map((batch) => request(batch, query, 'coarse')));
    const successful = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!successful.length) throw new Error('所有记忆分批检索均失败');
    const primary = successful.slice().sort((a, b) => recallScopeRank(b.scope) - recallScopeRank(a.scope))[0];
    rows = successful.flatMap((r) => r.rows);
    scope = primary.scope || 'normal';
    rewrittenQuery = primary.rewrittenQuery || successful.find((r) => r.rewrittenQuery)?.rewrittenQuery || '';
    needsDetail = needsDetail || successful.some((r) => r.needsDetail === true);
    const candidateCards = recallCandidateCards(cards, rows);
    if (candidateCards.length) {
      const merged = await request(candidateCards, { ...query, recallScope: scope, rewrittenQuery }, 'final');
      rows = rowsFromCandidates(merged.rows, candidateCards);
      scope = merged.scope;
      rewrittenQuery = merged.rewrittenQuery || rewrittenQuery;
      needsDetail = needsDetail || merged.needsDetail === true;
      reranked = true;
    }
  }
  return { rows, scope, rewrittenQuery, reranked, needsDetail };
}

/** 主回复前：查询改写与粗筛一次完成；仅复杂回忆复选，超过 200 张卡仍分批并行。 */
export async function selectMemoryRecalls(memory, query = {}) {
  ensureMemoryEngine(memory);
  const excluded = new Set(query.excludeTurnIds || []);
  // 搜索前只排详细原文窗口；长期覆盖区是否重复由召回用途在返回后决定。
  const coveredTurnIds = getCoveredMemoryTurnIds(memory);
  const candidates = selectorCards(memory, excluded);
  if (!candidates.length) return { selections: [], recalls: [] };
  const config = await getConfig();
  const api = memoryApiOrThrow(config);
  const cards = candidates.map((entry) => ({
    turnId: entry.turnId,
    round: entry.round,
    ...entry.index,
    ...(coveredTurnIds.has(String(entry.turnId)) ? { covered: true } : {})
  }));
  const latestArchiveEntry = [...memory.archive].reverse().find((e) => e && e.index && String(e.index.sceneTime || '').trim());
  const effectiveQuery = {
    ...query,
    latestArchiveSceneTime: String(latestArchiveEntry && latestArchiveEntry.index && latestArchiveEntry.index.sceneTime || '').trim()
  };
  const result = await runRecallPipeline(cards, effectiveQuery,
    (batch, batchQuery, phase) => requestRecallBatch(api, batch, batchQuery, phase));
  const rows = filterCoveredRecallRows(result.rows, result.scope, coveredTurnIds, result.needsDetail);
  const recalls = finalizeRecallSelections(memory, rows, result.scope, { allowDetail: result.needsDetail });
  const selections = recalls.map((recall) => ({
    turnId: recall.turnId,
    level: recall.level,
    reason: recall.reason,
    includeContext: recall.includeContext
  }));
  memory.recallLog.push({
    createdAt: new Date().toISOString(),
    userText: String(query.userMessage || ''),
    actionContext: String(query.actionContext || ''),
    rewrittenQuery: result.rewrittenQuery,
    reranked: result.reranked,
    scope: result.scope,
    turnIds: selections.map((s) => s.turnId),
    levels: selections.map((s) => s.level),
    reasons: selections.map((s) => s.reason).filter(Boolean)
  });
  if (memory.recallLog.length > MEMORY_RECALL_LOG_LIMIT) memory.recallLog = memory.recallLog.slice(-MEMORY_RECALL_LOG_LIMIT);
  return { selections, recalls };
}

/** 兼容原调用名：现在注入当前短期组全部索引，而不是固定最近 5 张。 */
export function formatRecentMemoryIndexes(memory, options = {}) {
  return formatContinuousMemoryIndexes(memory, options);
}

export function formatRecalledTurns(recalls, messages = []) {
  if (!Array.isArray(recalls) || !recalls.length) return '';
  const byRound = (a, b) => (a.entry?.round || 0) - (b.entry?.round || 0);
  const isDetail = (recall) => recall.detail === true || (recall.detail === undefined && recalls.length <= MEMORY_RECALL_DETAIL_LIMIT);
  const summaries = recalls.filter((recall) => !isDetail(recall)).sort(byRound).map((recall) => {
    const entry = recall.entry;
    const sceneTime = String(entry.index?.sceneTime || '时间未记录').trim();
    return `【历史摘要｜第 ${entry.round ?? '—'} 轮｜${entry.index?.title || '相关对话'}｜时间：${sceneTime}】${entry.index?.summary || ''}`;
  });
  const details = recalls.filter(isDetail).sort(byRound).map((recall) => {
    const entry = recall.entry;
    const raw = entry && readArchivedTurn(messages, entry);
    if (!raw) return '';
    const sceneTime = String(entry.index?.sceneTime || '时间未记录').trim();
    const lines = [`【历史详细原文｜第 ${entry.round ?? '—'} 轮｜${entry.index?.title || '相关对话'}｜时间：${sceneTime}】`];
    if (recall.before) lines.push('前情：' + recall.before);
    lines.push('用户：' + raw.userText, 'AI：' + raw.assistantText);
    if (recall.after) lines.push('后续：' + recall.after);
    return lines.join('\n');
  }).filter(Boolean);
  const blocks = [...summaries, ...details];
  if (!blocks.length) return '';
  return '【召回的历史记忆】（以下只代表过去实际发生的对话；较早命中只给摘要，最近两轮给详细原文；过去的场景、衣着、情绪和数值不得覆盖当前状态）\n\n' + blocks.join('\n\n');
}

/** 从当前全部已入库原文重建状态；用于旧轮编辑后的手动修复。 */
export async function rebuildMemoryState(chat, character, hooks = {}) {
  ensureMemoryEngine(chat.memory);
  const lockedProfiles = clone(chat.memory.profiles || {});
  let state = emptyMemoryState();
  for (const entry of chat.memory.archive) {
    const round = roundFromMessages(chat.messages, entry.turnId);
    if (!round) continue;
    hooks.onStatus?.(`正在重建第 ${entry.round ?? '—'} 轮状态…`, 'info');
    const result = await processRoundForMemory(round, {
      currentState: memoryStateForRound(state, round),
      supplement: chat.memory.supplement || '',
      characterName: character.name || '',
      characterCard: characterCardForMemoryRound(character, state, round),
      lockedProfiles,
      greeting: entry.includeGreeting && chat.messages[0] && chat.messages[0].role === 'assistant' ? chat.messages[0].content : ''
    });
    entry.index = result.entry.index;
    entry.revision = result.entry.revision;
    applyLockedProfiles(result.statePatch, lockedProfiles);
    state = applyMemoryStatePatch(state, result.statePatch, entry.turnId);
    entry.stateAfter = makeMemoryStateSnapshot(state);
    await saveChat(chat).catch(() => {});
  }
  state.stale = false;
  chat.memory.state = state;
  syncMemoryProfiles(chat.memory);
  await saveChat(chat).catch(() => {});
  hooks.onStatus?.('当前状态已按原文重建', 'success');
}
