// 跨时段「后台活世界模拟」（Off-screen Living World Engine）
// 当剧情时间跨天或同日推进 ≥ 3 小时，在后台记忆队列异步调用副 API 推演不在场重要 NPC 的独立生活。
// 设计原则：
// 1. 尺度完全服从 NPC 人设与当下关系状态，不做“全员守身/不准有大事”的一刀切禁止；
// 2. 信息严格隔离：每个目标 NPC 仅看到自己知情或公开的情报；新增秘密绝不把主控或「公开」写入 knownBy；
// 3. 代码层硬锁：只允许更新 offscreen / mood / goal / plans；不得改动主控场景、scores、固定人设字段、relation/stage/boundaries/presence/core；
// 4. 场外日志仅上帝视角留存供编辑器查看，不常驻注入主模型；仅 0～1 条自然外部接触钩子挂入 pendingHooks，下次发送后自动消费。

import { getConfig, saveChat } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';
import { getCharacterModules } from './card-modules.js';

export const WORLD_SIM_MIN_HOURS = 3;
export const WORLD_SIM_MAX_NPCS = 4;
export const WORLD_SIM_MAX_PENDING_HOOKS = 2;
export const WORLD_SIM_MAX_LOG = 40;
export const WORLD_SIM_MAX_CHRONICLE = 50;
export const WORLD_SIM_CHRONICLE_INJECT_LIMIT = 8;

export const WORLD_SIM_EFFORT_OPTIONS = [
  { value: 'none', label: '关闭思考（none，默认/最快）' },
  { value: 'low', label: '低（low）' },
  { value: 'high', label: '高（high）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

const ALLOWED_UPDATE_FIELDS = ['offscreen', 'mood', 'goal', 'plans'];
const ALLOWED_HOOK_KINDS = new Set(['message', 'call', 'moment', 'visit']);
const HOOK_KIND_LABELS = {
  message: '消息/私信',
  call: '来电',
  moment: '动态/朋友圈',
  visit: '上门/到访'
};
const CLEAR_SENTINEL_RE = /^(?:无|暂无|没有|已结束|已完成|已取消|已解除|none|null|-|—)$/i;
const FINISHED_EVENT_STAGE_RE = /^(?:完结|已完结|结束|已结束|解决|已解决|取消|已取消|尘埃落定)$/;

function normStr(value) {
  return String(value ?? '').trim();
}

function normKnownBy(arr) {
  if (Array.isArray(arr)) {
    return [...new Set(arr.map((s) => normStr(s)).filter(Boolean))].slice(0, 30);
  }
  if (typeof arr === 'string' && arr.trim()) {
    return [...new Set(arr.split(/[,，;；、]/).map((s) => s.trim()).filter(Boolean))].slice(0, 30);
  }
  return [];
}

function parseJsonLoose(raw) {
  const text = String(raw || '').trim();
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

function simpleHash(text) {
  const s = String(text || '');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = ((hash * 31) + s.charCodeAt(i)) >>> 0;
  return `${s.length}-${hash.toString(36)}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toDayNumber(year, month, day) {
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

/** 幂等初始化 memory.worldSim 并裁剪数组上限。 */
export function ensureWorldSimState(memory) {
  if (!memory || typeof memory !== 'object') {
    return { lastSceneTime: '', lastCheck: '', pendingHooks: [], log: [], chronicle: [] };
  }
  if (!memory.worldSim || typeof memory.worldSim !== 'object' || Array.isArray(memory.worldSim)) {
    memory.worldSim = { lastSceneTime: '', lastCheck: '', pendingHooks: [], log: [], chronicle: [] };
  }
  const ws = memory.worldSim;
  if (typeof ws.lastSceneTime !== 'string') ws.lastSceneTime = '';
  if (typeof ws.lastCheck !== 'string') ws.lastCheck = '';
  if (!Array.isArray(ws.pendingHooks)) ws.pendingHooks = [];
  if (!Array.isArray(ws.log)) ws.log = [];
  if (!Array.isArray(ws.chronicle)) ws.chronicle = [];
  if (ws.pendingHooks.length > WORLD_SIM_MAX_PENDING_HOOKS) {
    ws.pendingHooks = ws.pendingHooks.slice(-WORLD_SIM_MAX_PENDING_HOOKS);
  }
  if (ws.log.length > WORLD_SIM_MAX_LOG) {
    ws.log = ws.log.slice(-WORLD_SIM_MAX_LOG);
  }
  if (ws.chronicle.length > WORLD_SIM_MAX_CHRONICLE) {
    ws.chronicle = ws.chronicle.slice(-WORLD_SIM_MAX_CHRONICLE);
  }
  return ws;
}

/**
 * 解析状态栏里的剧情时间字符串，支持：
 * - 2026年12月22日 21:30 / 2026-12-22 08:15 / 2026/12/22 08:15
 * - 12月22日 下午 / 12月22号 21:30
 * - 第3天 深夜
 */
export function parseSceneTimeToParts(text) {
  const raw = normStr(text);
  if (!raw) return null;

  let year = null;
  let month = null;
  let day = null;
  let dayIndex = null;
  let dateKey = '';

  let m = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(raw)
    || /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw);
  if (m) {
    year = Number(m[1]);
    month = Number(m[2]);
    day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  } else if ((m = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(raw))) {
    month = Number(m[1]);
    day = Number(m[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    dateKey = `m-${pad2(month)}-${pad2(day)}`;
  } else if ((m = /第\s*(\d+)\s*[天日]/.exec(raw))) {
    dayIndex = Number(m[1]);
    if (!Number.isFinite(dayIndex) || dayIndex < 0) return null;
    dateKey = `day-${dayIndex}`;
  }

  let minutes = null;
  const periodMatch = /(凌晨|清晨|早上|早晨|上午|中午|正午|下午|傍晚|黄昏|晚上|夜间|夜里|夜晚|深夜|午夜|半夜)/.exec(raw);
  const period = periodMatch ? periodMatch[1] : '';
  const timeMatch = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(raw);
  if (timeMatch) {
    let hour = Number(timeMatch[1]);
    const min = Number(timeMatch[2]);
    if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
      if (hour >= 1 && hour <= 11 && /(下午|傍晚|黄昏|晚上|夜间|夜里|夜晚|深夜)/.test(period)) {
        hour += 12;
      }
      minutes = hour * 60 + min;
    }
  } else if (period) {
    if (period === '凌晨') minutes = 2 * 60;
    else if (period === '清晨' || period === '早上' || period === '早晨') minutes = 7 * 60 + 30;
    else if (period === '上午') minutes = 10 * 60;
    else if (period === '中午' || period === '正午') minutes = 12 * 60 + 30;
    else if (period === '下午') minutes = 15 * 60;
    else if (period === '傍晚' || period === '黄昏') minutes = 18 * 60;
    else if (period === '晚上' || period === '夜间' || period === '夜里' || period === '夜晚') minutes = 20 * 60 + 30;
    else if (period === '深夜' || period === '午夜' || period === '半夜') minutes = 23 * 60 + 30;
  }

  if (!dateKey && minutes === null) return null;
  return { dateKey, year, month, day, dayIndex, minutes };
}

/**
 * 判断剧情时间变化是否应当触发后台活世界模拟。
 * 首次记录（prev 为空）只建立基线，不触发模拟。
 */
export function shouldTriggerWorldSim(prevSceneTime, nextSceneTime, minHours = WORLD_SIM_MIN_HOURS) {
  const nextRaw = normStr(nextSceneTime);
  const prevRaw = normStr(prevSceneTime);
  if (!nextRaw) return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
  if (!prevRaw) return { shouldRun: false, isBaselineInit: true, elapsedLabel: '' };
  if (prevRaw === nextRaw) return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };

  const prev = parseSceneTimeToParts(prevRaw);
  const next = parseSceneTimeToParts(nextRaw);
  if (!prev || !next) return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };

  // 日期比较（跨天正向推进）
  if (prev.dateKey && next.dateKey && prev.dateKey !== next.dateKey) {
    if (prev.year !== null && next.year !== null) {
      const prevDay = toDayNumber(prev.year, prev.month, prev.day);
      const nextDay = toDayNumber(next.year, next.month, next.day);
      if (nextDay > prevDay) return { shouldRun: true, isBaselineInit: false, elapsedLabel: '跨天' };
      return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
    }
    if (prev.month !== null && next.month !== null && prev.year === null && next.year === null) {
      const prevMd = prev.month * 100 + prev.day;
      const nextMd = next.month * 100 + next.day;
      const yearWrap = prev.month >= 11 && next.month <= 2;
      if (nextMd > prevMd || yearWrap) return { shouldRun: true, isBaselineInit: false, elapsedLabel: '跨天' };
      return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
    }
    if (prev.dayIndex !== null && next.dayIndex !== null) {
      if (next.dayIndex > prev.dayIndex) return { shouldRun: true, isBaselineInit: false, elapsedLabel: '跨天' };
      return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
    }
    return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
  }

  // 同日（或无日期但有时间）推进 ≥ minHours
  if (prev.minutes !== null && next.minutes !== null) {
    const threshold = Math.max(1, Number(minHours) || WORLD_SIM_MIN_HOURS) * 60;
    const diff = next.minutes - prev.minutes;
    if (diff >= threshold) {
      const hours = Math.round((diff / 60) * 10) / 10;
      return { shouldRun: true, isBaselineInit: false, elapsedLabel: `经过约 ${hours} 小时` };
    }
  }
  return { shouldRun: false, isBaselineInit: false, elapsedLabel: '' };
}

function periodLabelOfMinutes(minutes) {
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 6 * 60) return '凌晨';
  if (minutes < 9 * 60) return '清晨';
  if (minutes < 12 * 60) return '上午';
  if (minutes < 14 * 60) return '中午';
  if (minutes < 18 * 60) return '下午';
  if (minutes < 23 * 60) return '晚上';
  return '深夜';
}

function sameDayMinutesDiff(prevParts, currParts) {
  if (!prevParts || !currParts) return null;
  if (!Number.isFinite(prevParts.minutes) || !Number.isFinite(currParts.minutes)) return null;
  if (prevParts.dateKey && currParts.dateKey && prevParts.dateKey !== currParts.dateKey) return null;
  const diff = currParts.minutes - prevParts.minutes;
  return diff >= 0 ? diff : null;
}

/**
 * 底层零延迟时间锚：计算当前时段与同日实际流逝分钟数，防止主模型因“轮数错觉”让不在场 NPC 做超长/违背作息的事。
 */
export function buildOffscreenTimeAnchor({
  currentSceneTime = '',
  prevSceneTime = '',
  lastSimSceneTime = '',
  hasOffscreenNpcs = false
} = {}) {
  const currRaw = normStr(currentSceneTime);
  if (!currRaw || !hasOffscreenNpcs) return '';

  const curr = parseSceneTimeToParts(currRaw);
  const prev = parseSceneTimeToParts(prevSceneTime);
  const lastSim = parseSceneTimeToParts(lastSimSceneTime);

  const period = curr ? periodLabelOfMinutes(curr.minutes) : '';
  const prevDiff = sameDayMinutesDiff(prev, curr);
  const lastSimDiff = sameDayMinutesDiff(lastSim, curr);
  const isLateNight = Boolean(curr && Number.isFinite(curr.minutes) && (curr.minutes < 6 * 60 || curr.minutes >= 23 * 60));

  const tags = [];
  if (period) tags.push(period);
  if (prevDiff !== null) {
    tags.push(prevDiff < 60 ? `距上轮仅 +${prevDiff} 分钟` : `距上轮 +${prevDiff} 分钟`);
  }
  if (lastSimDiff !== null && lastSimDiff < 180 && lastSimDiff !== prevDiff) {
    tags.push(`距上次场外推演仅 +${lastSimDiff} 分钟`);
  }
  const tagStr = tags.length ? `（${tags.join('，')}）` : '';

  const rules = [];
  if (prevDiff !== null && prevDiff < 60) {
    rules.push('当前未跨时段、流逝时间极短，不在场重要 NPC 严禁推进长耗时事件或跨时段生活，无新信息直接照抄原状态');
  } else if (lastSimDiff !== null && lastSimDiff < 180) {
    rules.push('不在场重要 NPC 行动严守实际流逝时长（不足 3 小时），禁止塞入超长耗时事件');
  } else {
    rules.push('不在场重要 NPC 行动须严格匹配当前时刻与实际流逝时长，禁止按“轮数错觉”快进');
  }
  if (isLateNight) {
    rules.push('当前为深夜/凌晨，普通作息非夜班不在场 NPC 应处于休息/居家状态，严禁写白天通勤、开会或逛街');
  }

  return `【不在场时间锚】当前 ${currRaw}${tagStr}：${rules.join('；')}。`;
}

/** 选出本轮要参与场外推演的不在场重要 NPC（遵守卡级 offscreenRoles 白名单）。 */
export function selectOffscreenCharacters(state, character, maxCount = WORLD_SIM_MAX_NPCS) {
  const list = Array.isArray(state?.characters) ? state.characters : [];
  const whitelist = Array.isArray(character?.offscreenRoles)
    ? new Set(character.offscreenRoles.map((n) => normStr(n)).filter(Boolean))
    : new Set();

  const candidates = list.filter((c) => {
    const name = normStr(c?.name);
    if (!name) return false;
    if (normStr(c?.presence) === '在场') return false;
    if (whitelist.size > 0 && !whitelist.has(name)) return false;
    return true;
  });

  const scoreOf = (c) => {
    let score = 0;
    if (normStr(c?.goal)) score += 3;
    if (normStr(c?.plans)) score += 3;
    if (normStr(c?.offscreen)) score += 2;
    if (normStr(c?.relation)) score += 1;
    if (normStr(c?.mood)) score += 1;
    return score;
  };

  return candidates
    .map((c, idx) => ({ c, idx, score: scoreOf(c) }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
    .slice(0, Math.max(1, maxCount))
    .map((x) => x.c);
}

/** 从角色卡模块中提取目标 NPC 的人设片段（最多 maxLen 字）。 */
export function extractCharacterCardSnippet(character, name, maxLen = 600) {
  const target = normStr(name);
  if (!target) return '';
  const modules = getCharacterModules(character);
  if (!modules.length) return '';

  // 优先找开头/标题段包含角色名的模块，其次任意包含角色名的模块
  const headHit = modules.find((m) => m.slice(0, 120).includes(target));
  const picked = headHit || modules.find((m) => m.includes(target)) || '';
  if (!picked) return '';
  const trimmed = picked.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen).trim() + '…';
}

function buildTargetNpcPayload(ch, character, allIntel) {
  const name = normStr(ch?.name);
  const fields = {};
  for (const key of ['core', 'presence', 'offscreen', 'relation', 'stage', 'mood', 'goal', 'agreement', 'boundaries', 'knowledge', 'plans']) {
    const val = normStr(ch?.[key]);
    if (val) fields[key] = val;
  }
  const knownIntel = allIntel
    .filter((it) => {
      const kb = normKnownBy(it?.knownBy);
      return kb.includes(name) || kb.includes('公开');
    })
    .map((it) => normStr(it?.text))
    .filter(Boolean);

  const snippet = extractCharacterCardSnippet(character, name, 600);
  return {
    name,
    state: fields,
    cardSnippet: snippet || undefined,
    knownIntel
  };
}

/** 构造送往副 API 的后台活世界推演消息（严格按 knownBy 隔离每个 NPC 的情报视野）。 */
export function buildWorldSimMessages(state, character, targets, context = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const allIntel = Array.isArray(st.intel) ? st.intel : [];
  const mainControlName = normStr(character?.mainControl?.name);
  const prevSceneTime = normStr(context.prevSceneTime);
  const nextSceneTime = normStr(context.nextSceneTime);
  const elapsedLabel = normStr(context.elapsedLabel) || '时段推进';

  const activeEvents = (Array.isArray(st.events) ? st.events : [])
    .filter((e) => normStr(e?.text) && !FINISHED_EVENT_STAGE_RE.test(normStr(e?.stage)))
    .map((e) => ({ text: normStr(e.text), stage: normStr(e.stage) }));
  const openPromises = (Array.isArray(st.promises) ? st.promises : [])
    .filter((p) => normStr(p?.text) && p?.status !== 'done')
    .map((p) => ({ text: normStr(p.text), due: normStr(p.due) }));

  const targetPayloads = (Array.isArray(targets) ? targets : [])
    .map((ch) => buildTargetNpcPayload(ch, character, allIntel));

  const prompt = `剧情时间从「${prevSceneTime || '上一时段'}」推进到「${nextSceneTime || '当前时段'}」（${elapsedLabel}）。
请为以下不在场的重要 NPC 推演这段时间里各自真实发生的场外生活与自主行动。

只输出一个合法 JSON 对象，不要任何解释文字或代码围栏：
{
  "summary": "一句话概括本时段场外世界整体变化",
  "updates": [
    { "name": "NPC全名", "offscreen": "本时段发生了什么（1～2句具体行动）", "mood": "可选新情绪", "goal": "可选新目标", "plans": "可选新计划" }
  ],
  "eventUpdates": [
    { "matchText": "若是推进已有事件填原事件全文，新增则省略", "text": "事件内容", "stage": "发酵/推进/转折等" }
  ],
  "newIntel": [
    { "text": "场外新产生的、涉事NPC以外不知情的秘密或重要变动", "knownBy": ["涉事NPC全名"] }
  ],
  "milestone": { "actors": ["涉事NPC全名"], "text": "仅重大人生/关系转折才写（如辞职/搬家/相亲/决裂/越界），日常琐事填 null", "knownBy": ["涉事NPC全名"] },
  "incomingHook": { "actor": "NPC全名", "kind": "message|call|moment|visit", "text": "主动发给主控或主控能看到的动态/来电/登门内容" }
}
（没有事件变动则 eventUpdates 为 []；没有新秘密则 newIntel 为 []；没有重大转折则 milestone 为 null；没有自然外部接触则 incomingHook 为 null。）

核心推演原则：
1. 【人设驱动尺度】不要做"全员守身/不准有大事"的一刀切限制。严格根据每位 NPC 的人设片段（cardSnippet）、当前关系与约定来决定行为尺度：
   - 保守、重承诺、深情投入的角色，应在自身性格边界内行动；
   - 开放、务实、冲动、单身或已与主控疏远/有裂痕的角色，完全可以做出真正有后果的自主选择（如换工作、相亲/约会、私下赴约、NPC 之间结盟、背叛或越界），不必围着主控原地待机。
2. 【信息绝对隔离】每位 NPC 只能基于自己名下的 knownIntel、cardSnippet 与当前 state 行动，禁止读心或使用他未知的情报。新产生的秘密（newIntel）的 knownBy 只能填写实际参与/知情的 NPC，严禁包含主控${mainControlName ? `（${mainControlName}）` : ''}、「主控」或「公开」。
3. 【字段与安全边界】
   - updates 仅允许填写目标名单中的角色，且仅输出 offscreen（必填）、mood/goal/plans（有变化时填）；严禁试图修改 relation、stage、boundaries、presence、core、scores 等锁定字段；
   - 严禁在场外直接杀死或永久抹除重要 NPC；
   - 严禁替主控做决定或改写主控当前场景（${normStr(st.scene) || '未知'}）；
   - eventUpdates 最多 1 条，newIntel 最多 1 条；
   - milestone 仅当发生不可逆或影响长线人物走向的大事时填写（日常加班、吃饭、散步等填 null），knownBy 同样严禁包含主控${mainControlName ? `（${mainControlName}）` : ''}、「主控」或「公开」；
   - incomingHook 最多 1 条且必须自然合理（多数普通时段可为 null），kind 只能是 message / call / moment / visit。
4. 【克制真实】像真实世界里各自过日子的人一样推进，有日常摩擦、有推进、也有没做成的小事，避免戏剧化硬凑巧合。

当前进行中的世界事件：
${activeEvents.length ? JSON.stringify(activeEvents, null, 2) : '[]'}

当前未完成的约定：
${openPromises.length ? JSON.stringify(openPromises, null, 2) : '[]'}

需要推演的不在场重要 NPC（每人仅可见自己的 knownIntel）：
${JSON.stringify(targetPayloads, null, 2)}`;

  return [
    {
      role: 'system',
      content: '你是角色扮演「后台活世界模拟引擎」。你负责在跨时段推进不在场重要 NPC 的独立生活。严格遵守每位 NPC 的人设与知情隔离，只输出合法 JSON。'
    },
    { role: 'user', content: prompt }
  ];
}

/** 解析并校验副 API 返回的活世界推演结果，代码层强制硬锁与知情隔离。 */
export function parseWorldSimResponse(raw, validNames, mainControlName = '') {
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('活世界模拟返回无法解析为 JSON，请重试');
  }

  const validSet = new Set((Array.isArray(validNames) ? validNames : []).map(normStr).filter(Boolean));
  const forbiddenKnown = new Set(['主控', '公开']);
  const mc = normStr(mainControlName);
  if (mc) forbiddenKnown.add(mc);

  const updates = [];
  const seenNames = new Set();
  for (const item of Array.isArray(parsed.updates) ? parsed.updates : []) {
    if (!item || typeof item !== 'object') continue;
    const name = normStr(item.name);
    if (!name || !validSet.has(name) || seenNames.has(name)) continue;
    const clean = { name };
    let hasField = false;
    for (const field of ALLOWED_UPDATE_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(item, field)) continue;
      const val = normStr(item[field]);
      if (val) {
        clean[field] = val;
        hasField = true;
      }
    }
    if (hasField) {
      seenNames.add(name);
      updates.push(clean);
    }
  }

  const eventUpdates = [];
  for (const item of Array.isArray(parsed.eventUpdates) ? parsed.eventUpdates : []) {
    if (eventUpdates.length >= 1) break;
    if (!item || typeof item !== 'object') continue;
    const text = normStr(item.text);
    if (!text) continue;
    eventUpdates.push({
      matchText: normStr(item.matchText),
      text,
      stage: normStr(item.stage)
    });
  }

  const newIntel = [];
  for (const item of Array.isArray(parsed.newIntel) ? parsed.newIntel : []) {
    if (newIntel.length >= 1) break;
    if (!item || typeof item !== 'object') continue;
    const text = normStr(item.text);
    if (!text) continue;
    const knownBy = normKnownBy(item.knownBy).filter((n) => !forbiddenKnown.has(n));
    if (!knownBy.length) continue;
    newIntel.push({ text, knownBy });
  }

  let milestone = null;
  if (parsed.milestone && typeof parsed.milestone === 'object') {
    const text = normStr(parsed.milestone.text);
    const knownBy = normKnownBy(parsed.milestone.knownBy).filter((n) => !forbiddenKnown.has(n));
    const actors = normKnownBy(parsed.milestone.actors).filter((n) => validSet.has(n));
    if (text && knownBy.length) {
      milestone = {
        actors: actors.length ? actors : knownBy.slice(0, 6),
        text,
        knownBy
      };
    }
  }

  let incomingHook = null;
  if (parsed.incomingHook && typeof parsed.incomingHook === 'object') {
    const actor = normStr(parsed.incomingHook.actor);
    const rawKind = normStr(parsed.incomingHook.kind).toLowerCase();
    const kind = ALLOWED_HOOK_KINDS.has(rawKind) ? rawKind : 'message';
    const text = normStr(parsed.incomingHook.text);
    if (actor && validSet.has(actor) && text) {
      incomingHook = { actor, kind, text };
    }
  }

  const summary = normStr(parsed.summary)
    || (updates[0]?.offscreen ? `${updates[0].name}：${updates[0].offscreen}` : '场外世界平稳推进');

  return { summary, updates, eventUpdates, newIntel, milestone, incomingHook };
}

/** 将校验后的活世界推演结果应用到 memory（保留硬锁与容量上限）。 */
export function applyWorldSimResult(memory, parsed, meta = {}) {
  const ws = ensureWorldSimState(memory);
  if (!memory.state || typeof memory.state !== 'object') {
    memory.state = { scene: '', characters: [], promises: [], events: [], intel: [], asOfTurn: '', stale: false };
  }
  const state = memory.state;
  for (const key of ['characters', 'promises', 'events', 'intel']) {
    if (!Array.isArray(state[key])) state[key] = [];
  }

  let appliedUpdates = 0;
  for (const upd of Array.isArray(parsed?.updates) ? parsed.updates : []) {
    const target = state.characters.find((c) => normStr(c?.name) === normStr(upd?.name));
    if (!target) continue;
    let touched = false;
    for (const field of ALLOWED_UPDATE_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(upd, field)) continue;
      const val = normStr(upd[field]);
      if (!val) continue;
      if (CLEAR_SENTINEL_RE.test(val)) {
        if (target[field] !== undefined) {
          delete target[field];
          touched = true;
        }
      } else {
        target[field] = val;
        touched = true;
      }
    }
    if (touched) appliedUpdates++;
  }

  let appliedEvents = 0;
  for (const ev of Array.isArray(parsed?.eventUpdates) ? parsed.eventUpdates : []) {
    const text = normStr(ev?.text);
    if (!text) continue;
    const matchText = normStr(ev?.matchText);
    const existing = state.events.find((e) =>
      (matchText && normStr(e?.text) === matchText) || normStr(e?.text) === text
    );
    if (existing) {
      existing.text = text;
      if (ev.stage !== undefined && normStr(ev.stage)) existing.stage = normStr(ev.stage);
      existing.sourceTurn = 'world-sim';
    } else {
      state.events.push({
        id: `event-ws-${simpleHash(text)}`,
        text,
        stage: normStr(ev?.stage) || '发酵',
        sourceTurn: 'world-sim'
      });
    }
    appliedEvents++;
  }

  let appliedIntel = 0;
  for (const it of Array.isArray(parsed?.newIntel) ? parsed.newIntel : []) {
    const text = normStr(it?.text);
    const knownBy = normKnownBy(it?.knownBy);
    if (!text || !knownBy.length) continue;
    const dup = state.intel.find((x) => normStr(x?.text) === text);
    if (dup) {
      dup.knownBy = [...new Set([...normKnownBy(dup.knownBy), ...knownBy])].slice(0, 30);
    } else {
      state.intel.push({
        id: `intel-ws-${simpleHash(text)}`,
        text,
        knownBy,
        sourceTurn: 'world-sim'
      });
      appliedIntel++;
    }
  }

  let milestoneAdded = false;
  const roundNum = Number.isFinite(meta.round) ? meta.round : null;
  const nowIso = new Date().toISOString();
  if (parsed?.milestone && normStr(parsed.milestone.text)) {
    const mText = normStr(parsed.milestone.text);
    const mKnown = normKnownBy(parsed.milestone.knownBy);
    const mActors = normKnownBy(parsed.milestone.actors);
    if (mKnown.length) {
      const dup = ws.chronicle.find((c) => normStr(c?.text) === mText);
      if (dup) {
        dup.actors = [...new Set([...normKnownBy(dup.actors), ...(mActors.length ? mActors : mKnown)])].slice(0, 12);
        dup.knownBy = [...new Set([...normKnownBy(dup.knownBy), ...mKnown])].slice(0, 30);
      } else {
        ws.chronicle.push({
          id: `chr-ws-${simpleHash(mText)}`,
          at: nowIso,
          round: roundNum,
          sceneTime: normStr(meta.nextSceneTime),
          actors: mActors.length ? mActors : mKnown.slice(0, 6),
          text: mText,
          knownBy: mKnown
        });
        if (ws.chronicle.length > WORLD_SIM_MAX_CHRONICLE) {
          ws.chronicle = ws.chronicle.slice(-WORLD_SIM_MAX_CHRONICLE);
        }
        milestoneAdded = true;
      }
    }
  }

  let hookAdded = false;
  if (parsed?.incomingHook && normStr(parsed.incomingHook.actor) && normStr(parsed.incomingHook.text)) {
    const hook = {
      id: `hook-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      actor: normStr(parsed.incomingHook.actor),
      kind: ALLOWED_HOOK_KINDS.has(normStr(parsed.incomingHook.kind)) ? normStr(parsed.incomingHook.kind) : 'message',
      text: normStr(parsed.incomingHook.text),
      sceneTime: normStr(meta.nextSceneTime),
      createdAt: nowIso
    };
    ws.pendingHooks.push(hook);
    if (ws.pendingHooks.length > WORLD_SIM_MAX_PENDING_HOOKS) {
      ws.pendingHooks = ws.pendingHooks.slice(-WORLD_SIM_MAX_PENDING_HOOKS);
    }
    hookAdded = true;
  }

  const logEntry = {
    id: `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: nowIso,
    round: roundNum,
    prevSceneTime: normStr(meta.prevSceneTime),
    sceneTime: normStr(meta.nextSceneTime),
    elapsedLabel: normStr(meta.elapsedLabel),
    manual: meta.manual === true,
    actors: (parsed?.updates || []).map((u) => u.name),
    summary: normStr(parsed?.summary),
    updates: parsed?.updates || [],
    eventUpdates: parsed?.eventUpdates || [],
    newIntel: parsed?.newIntel || [],
    milestone: parsed?.milestone || null,
    incomingHook: parsed?.incomingHook || null
  };
  ws.log.push(logEntry);
  if (ws.log.length > WORLD_SIM_MAX_LOG) {
    ws.log = ws.log.slice(-WORLD_SIM_MAX_LOG);
  }

  if (normStr(meta.nextSceneTime)) {
    ws.lastSceneTime = normStr(meta.nextSceneTime);
  }

  return { appliedUpdates, appliedEvents, appliedIntel, milestoneAdded, hookAdded, logEntry };
}

/** 按人物动态唤醒场外大事记（平时 0 常驻 token，仅在涉事 NPC 在场或被提及时注入）。 */
export function formatRelevantWorldChronicleBlock(memory, state, mentionText, maxItems = WORLD_SIM_CHRONICLE_INJECT_LIMIT) {
  const chronicle = Array.isArray(memory?.worldSim?.chronicle) ? memory.worldSim.chronicle : [];
  if (!chronicle.length) return '';

  const presentNames = new Set(
    (Array.isArray(state?.characters) ? state.characters : [])
      .filter((c) => normStr(c?.presence) === '在场')
      .map((c) => normStr(c?.name))
      .filter(Boolean)
  );
  const mention = String(mentionText || '');

  const matched = chronicle.filter((item) => {
    if (!item || !normStr(item.text)) return false;
    const names = new Set([...normKnownBy(item.actors), ...normKnownBy(item.knownBy)]);
    for (const name of names) {
      if (presentNames.has(name) || (mention && mention.includes(name))) return true;
    }
    return false;
  });

  if (!matched.length) return '';
  const picked = matched.slice(-Math.max(1, maxItems));
  const lines = picked.map((item) => {
    const timeLabel = normStr(item.sceneTime) || '时间未记录';
    const kb = normKnownBy(item.knownBy);
    return `- [${timeLabel}] ${normStr(item.text)}（仅知情：${kb.join('、') || '暂无'}）`;
  });
  return '【场外往事（不在场期间发生的重要经历；严格遵守括号内知情人边界，主控不知情不得读心）】\n' + lines.join('\n');
}

/** 筛选落入某 10 轮压缩组期间的场外推演日志，供长期记忆压缩做二次兜底。 */
export function selectWorldSimLogsForLongTerm(memory, entries) {
  const logs = Array.isArray(memory?.worldSim?.log) ? memory.worldSim.log : [];
  if (!logs.length || !Array.isArray(entries) || !entries.length) return [];

  const rounds = entries.map((e) => e?.round).filter(Number.isFinite);
  const minRound = rounds.length ? Math.min(...rounds) : null;
  const maxRound = rounds.length ? Math.max(...rounds) : null;

  const timestamps = entries
    .map((e) => Date.parse(e?.turnTimestamp || ''))
    .filter(Number.isFinite);
  const minTs = timestamps.length ? Math.min(...timestamps) : null;
  const maxTs = timestamps.length ? Math.max(...timestamps) : null;

  return logs.filter((log) => {
    if (!log || typeof log !== 'object') return false;
    if (Number.isFinite(log.round) && minRound !== null && maxRound !== null) {
      return log.round >= minRound && log.round <= maxRound;
    }
    const logTs = Date.parse(log.at || '');
    if (Number.isFinite(logTs) && minTs !== null && maxTs !== null) {
      return logTs >= minTs && logTs <= maxTs;
    }
    return false;
  }).map((log) => ({
    round: Number.isFinite(log.round) ? log.round : null,
    sceneTime: normStr(log.sceneTime),
    summary: normStr(log.summary),
    updates: (Array.isArray(log.updates) ? log.updates : []).map((u) => ({
      name: normStr(u?.name),
      offscreen: normStr(u?.offscreen)
    })).filter((u) => u.name && u.offscreen),
    newIntel: (Array.isArray(log.newIntel) ? log.newIntel : []).map((it) => ({
      text: normStr(it?.text),
      knownBy: normKnownBy(it?.knownBy)
    })).filter((it) => it.text),
    milestone: log.milestone && normStr(log.milestone.text)
      ? {
          text: normStr(log.milestone.text),
          knownBy: normKnownBy(log.milestone.knownBy)
        }
      : null
  }));
}

/** 格式化待注入主模型的外部接触钩子动态块。 */
export function formatPendingWorldHooksBlock(hooks) {
  const list = (Array.isArray(hooks) ? hooks : [])
    .filter((h) => h && normStr(h.actor) && normStr(h.text))
    .slice(0, WORLD_SIM_MAX_PENDING_HOOKS);
  if (!list.length) return '';
  const lines = list.map((h) => {
    const kindLabel = HOOK_KIND_LABELS[h.kind] || '外部接触';
    return `- 【${kindLabel}】${normStr(h.actor)}：${normStr(h.text)}`;
  });
  return '【场外世界刚发生的外部接触】（请自然作为外部触发带入本轮剧情；若与主控当下行动冲突，可顺势延后到合适时机，不必硬塞满全篇）\n' + lines.join('\n');
}

/**
 * 调用副 API 执行一次活世界推演。
 * reasoningEffort 仅对本次调用临时生效，不改动保存的配置。
 */
export async function runWorldSimulation(memory, character, options = {}) {
  const targets = selectOffscreenCharacters(memory?.state, character, WORLD_SIM_MAX_NPCS);
  if (!targets.length) {
    return { ran: false, reason: 'no_offscreen_npcs', targets: [] };
  }

  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整，请先在设置中配置 API');
  }

  const effort = normStr(options.reasoningEffort || config?.behavior?.worldSimEffort || 'none');
  const callApi = { ...baseMemApi };
  if (effort && effort !== 'follow') {
    callApi.reasoningEffort = effort;
  }

  const ws = ensureWorldSimState(memory);
  const prevSceneTime = normStr(options.prevSceneTime !== undefined ? options.prevSceneTime : ws.lastSceneTime);
  const nextSceneTime = normStr(options.nextSceneTime);
  const elapsedLabel = normStr(options.elapsedLabel) || (options.manual ? '手动推演' : '时段推进');

  const messages = buildWorldSimMessages(memory.state, character, targets, {
    prevSceneTime,
    nextSceneTime,
    elapsedLabel
  });
  const raw = await sendChat(messages, {
    api: callApi,
    usageContext: {
      kind: 'memory',
      subTask: 'worldSim',
      subLabel: '后台活世界模拟',
      characterId: character?.id,
      characterName: character?.name,
      ...options.usageContext
    }
  });

  const mainControlName = normStr(character?.mainControl?.name);
  const parsed = parseWorldSimResponse(raw, targets.map((c) => c.name), mainControlName);
  let applied = null;
  if (options.applyToMemory !== false) {
    applied = applyWorldSimResult(memory, parsed, {
      prevSceneTime,
      nextSceneTime,
      elapsedLabel,
      round: Number.isFinite(options.round) ? options.round : null,
      manual: options.manual === true
    });
  }
  return { ran: true, targets: targets.map((c) => c.name), parsed, applied };
}

/** 自动触发入口：在记忆 catch-up 后检查剧情时间是否跨天或推进 ≥3 小时。 */
export async function maybeRunAutoWorldSim(chat, character, nextSceneTime, options = {}) {
  if (!chat || !chat.memory) return { ran: false, reason: 'no_chat' };
  const ws = ensureWorldSimState(chat.memory);
  const nextRaw = normStr(nextSceneTime);
  if (!nextRaw) {
    ws.lastCheck = '未解析到本轮剧情时间（已跳过）';
    await saveChat(chat).catch(() => {});
    return { ran: false, reason: 'no_next_time' };
  }

  // 老存档首轮 lastSceneTime 为空时，自动借用上一轮 AI 回复提取到的时间作基准，避免吞掉首次跨天/跨时段
  const fallbackPrev = normStr(options.prevSceneTimeFallback);
  const effectivePrev = normStr(ws.lastSceneTime) || fallbackPrev;
  const check = shouldTriggerWorldSim(effectivePrev, nextRaw, options.minHours);

  if (check.isBaselineInit) {
    ws.lastSceneTime = nextRaw;
    ws.lastCheck = `${nextRaw}（首次建立基准时间，下轮跨天或推进 ≥${options.minHours || WORLD_SIM_MIN_HOURS} 小时触发）`;
    await saveChat(chat).catch(() => {});
    return { ran: false, isBaselineInit: true };
  }
  if (!check.shouldRun) {
    ws.lastCheck = `${effectivePrev} → ${nextRaw}（未达跨天或 ≥${options.minHours || WORLD_SIM_MIN_HOURS} 小时门槛）`;
    await saveChat(chat).catch(() => {});
    return { ran: false, reason: 'threshold_not_met' };
  }

  const targets = selectOffscreenCharacters(chat.memory.state, character, WORLD_SIM_MAX_NPCS);
  if (!targets.length) {
    ws.lastSceneTime = nextRaw;
    ws.lastCheck = `${effectivePrev} → ${nextRaw}（${check.elapsedLabel}，但无不在场重要 NPC）`;
    await saveChat(chat).catch(() => {});
    return { ran: false, reason: 'no_offscreen_npcs' };
  }

  if (typeof options.onStatus === 'function') {
    options.onStatus(`后台正在推演场外世界（${check.elapsedLabel}）…`, 'info');
  }
  try {
    const result = await runWorldSimulation(chat.memory, character, {
      ...options,
      prevSceneTime: effectivePrev,
      nextSceneTime: nextRaw,
      elapsedLabel: check.elapsedLabel,
      manual: false,
      applyToMemory: true
    });
    ws.lastCheck = `${effectivePrev} → ${nextRaw}（${check.elapsedLabel} · 已触发，更新 ${result.applied?.appliedUpdates || 0} 位）`;
    await saveChat(chat).catch(() => {});
    if (result.ran && typeof options.onStatus === 'function') {
      options.onStatus(
        result.applied?.hookAdded
          ? '场外世界已推进（已生成 1 条待触发外部接触）'
          : '场外世界已推进（详见记忆编辑器「场外」）',
        'success',
        { duration: 3000 }
      );
    }
    return result;
  } catch (err) {
    const msg = err?.message || String(err);
    ws.lastCheck = `${effectivePrev} → ${nextRaw}（触发失败：${msg.slice(0, 60)}）`;
    await saveChat(chat).catch(() => {});
    if (typeof options.onStatus === 'function') {
      options.onStatus('后台活世界模拟失败：' + msg.slice(0, 40), 'warning', { duration: 4000 });
    }
    throw err;
  }
}
