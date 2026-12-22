// 回复后「静默质检哨兵」（Post-Reply Silent QA Sentinel）
// 设计原则：
// 1. 静默原则：每条正常 AI 回复定稿（及续写完成）后异步调用副 API 质检；无明确问题完全不打扰；
// 2. 零落盘污染：质检报告仅存内存 LRU Map（按 chatId::timestamp::swipeIdx 隔离），不写入 chat.json 或备份；
//    正文被手动编辑（revision 变化）后旧报告自动失效；
// 3. 本地 + 语义双重检出：除副 API 检查 5 类问题外，本地确定性检查 outputFormat 缺失的 >### 标题并去重合并；
// 4. 默认速度优先：reasoningEffort 默认 'none'（关闭思考），仅单次临时覆写副 API，不改动已保存配置。

import { getConfig } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';
import { extractCharacterCardSnippet, parseSceneTimeToParts } from './world-sim.js';
import { revisionOf, sceneTimeFromText } from './memory-engine.js';
import { buildActionOptionContext, splitActionOptionsBlock } from './action-options.js';

export const REPLY_QA_MAX_ISSUES = 4;
export const REPLY_QA_CACHE_LIMIT = 80;

export const REPLY_QA_EFFORT_OPTIONS = [
  { value: 'none', label: '关闭思考（none，默认）' },
  { value: 'low', label: '低（low）' },
  { value: 'high', label: '高（high）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

export const QA_CATEGORY_LABELS = {
  ooc: '人设/边界',
  knowledge_leak: '信息越界',
  continuity: '连贯性冲突',
  ai_slop: 'AI腔/抢戏',
  format: '格式缺失'
};

export const QA_SEVERITY_LABELS = {
  high: '严重',
  medium: '注意'
};

const VALID_CATEGORIES = new Set(Object.keys(QA_CATEGORY_LABELS));
const VALID_SEVERITIES = new Set(['high', 'medium']);
const qaCache = new Map();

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

function stripThinkingAndIllustration(text) {
  return String(text || '')
    .replace(/<思考>[\s\S]*?<\/思考>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^>###\s*🖼️插图[\s\S]*$/m, '')
    .trim();
}

function truncateHeadTail(text, maxLen, headRatio = 0.65) {
  const raw = String(text || '').trim();
  if (raw.length <= maxLen) return raw;
  const headLen = Math.floor(maxLen * headRatio);
  const tailLen = maxLen - headLen;
  return `${raw.slice(0, headLen).trimEnd()}\n…（中略）…\n${raw.slice(-tailLen).trimStart()}`;
}

function extractPreviousReplyContext(previousAssistant, maxTailLen = 1500) {
  const cleaned = stripThinkingAndIllustration(previousAssistant);
  if (!cleaned) return '';
  const sceneTime = sceneTimeFromText(cleaned);
  const locMatch = /🗺️地点[:：]\s*([^\n]+)/u.exec(cleaned);
  const headerParts = [];
  if (sceneTime) headerParts.push(`时间：${sceneTime}`);
  if (locMatch && locMatch[1].trim()) headerParts.push(`地点：${locMatch[1].trim()}`);

  const { before } = splitActionOptionsBlock(cleaned);
  const body = String(before || cleaned).trim();
  const tail = body.length <= maxTailLen
    ? body
    : `…（前略）…\n${body.slice(-maxTailLen).trimStart()}`;

  return [headerParts.length ? `【上一轮结尾参考】${headerParts.join('｜')}` : '', tail]
    .filter(Boolean)
    .join('\n');
}

function isDynamicPlaceholderHeading(title) {
  const s = String(title || '');
  return /\[[^\]]*\]|\{[^}]*\}|<[^>]*>/.test(s);
}

function cleanHeadingDisplay(title) {
  return String(title || '')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .replace(/（[\s\S]*$/, '')
    .replace(/[-—–_]+/g, ' ')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeadingCore(title) {
  return cleanHeadingDisplay(title).replace(/\s+/g, '').toLowerCase();
}

function readSwipeText(msg, swipeIdx) {
  if (!msg) return '';
  const hasSwipes = Array.isArray(msg.swipes) && msg.swipes.length >= 2;
  if (!hasSwipes) return String(msg.content ?? '');
  const rawSwipeId = Number(msg.swipeId);
  const active = Number.isInteger(rawSwipeId) && rawSwipeId >= 0 && rawSwipeId < msg.swipes.length ? rawSwipeId : 0;
  const id = swipeIdx == null ? active : swipeIdx;
  if (id === active) return String(msg.content ?? '');
  if (!Number.isInteger(id) || id < 0 || id >= msg.swipes.length) return '';
  return String(msg.swipes[id] ?? '');
}

function cacheKeyOf(chatId, msgTimestamp, swipeIdx = 0) {
  const idx = Number.isInteger(swipeIdx) && swipeIdx >= 0 ? swipeIdx : 0;
  return `${String(chatId || '')}::${String(msgTimestamp || '')}::${idx}`;
}

export function qaRevisionOf(content) {
  return revisionOf('', String(content ?? ''));
}

export function saveReplyQaReport(chatId, msgTimestamp, swipeIdx, report) {
  if (!chatId || !msgTimestamp || !report || typeof report !== 'object') return;
  const key = cacheKeyOf(chatId, msgTimestamp, swipeIdx);
  if (qaCache.has(key)) qaCache.delete(key);
  qaCache.set(key, {
    ...report,
    dismissed: report.dismissed === true
  });
  while (qaCache.size > REPLY_QA_CACHE_LIMIT) {
    const oldest = qaCache.keys().next().value;
    qaCache.delete(oldest);
  }
}

export function getReplyQaReport(chatId, msg, swipeIdx, options = {}) {
  if (!chatId || !msg || !msg.timestamp) return null;
  const key = cacheKeyOf(chatId, msg.timestamp, swipeIdx);
  const entry = qaCache.get(key);
  if (!entry) return null;
  const currentRev = qaRevisionOf(readSwipeText(msg, swipeIdx));
  if (entry.revision && entry.revision !== currentRev) {
    qaCache.delete(key);
    return null;
  }
  if (entry.dismissed && options.includeDismissed !== true) return null;
  return entry;
}

export function dismissReplyQaReport(chatId, msgTimestamp, swipeIdx) {
  if (!chatId || !msgTimestamp) return false;
  const key = cacheKeyOf(chatId, msgTimestamp, swipeIdx);
  const entry = qaCache.get(key);
  if (!entry) return false;
  entry.dismissed = true;
  return true;
}

export function clearReplyQaReports() {
  qaCache.clear();
}

/** 提取 outputFormat 中应输出的固定模块名（忽略插图与 [主控名字]/[...] 等动态占位符标题）。 */
export function extractExpectedOutputHeadings(outputFormat) {
  const raw = String(outputFormat || '');
  if (!raw.trim()) return [];
  const headings = [];
  const seenCores = new Set();
  const regex = /^>###\s*(.+)$/gm;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    const rawTitle = match[1].trim();
    if (!rawTitle) continue;
    if (/插图/.test(rawTitle)) continue;
    if (isDynamicPlaceholderHeading(rawTitle)) continue;
    const display = cleanHeadingDisplay(rawTitle);
    const core = normalizeHeadingCore(rawTitle);
    if (!display || !core || seenCores.has(core)) continue;
    seenCores.add(core);
    headings.push(display);
  }
  return headings;
}

/** 本地确定性检查：先剥离思考块，按核心名宽松核对固定模块；含主控占位符时只检查是否存在角色状态块。 */
export function checkMissingOutputHeadings(assistantContent, outputFormat) {
  const rawFormat = String(outputFormat || '');
  const expected = extractExpectedOutputHeadings(rawFormat);
  const expectsCharacterBlock = /\[主控名字/.test(rawFormat);
  if (!expected.length && !expectsCharacterBlock) return [];

  const body = String(assistantContent || '')
    .replace(/<思考>[\s\S]*?<\/思考>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');

  const actualCores = new Set();
  let hasGenderHeading = false;
  const headingRegex = /^(?:>\s*)?#{1,4}\s*(.+)$/gm;
  let m;
  while ((m = headingRegex.exec(body)) !== null) {
    const lineTitle = m[1].trim();
    if (!lineTitle) continue;
    if (/[♂♀]/.test(lineTitle)) hasGenderHeading = true;
    const core = normalizeHeadingCore(lineTitle);
    if (core) actualCores.add(core);
  }

  const issues = [];
  for (const heading of expected) {
    const expectedCore = normalizeHeadingCore(heading);
    if (actualCores.has(expectedCore)) continue;
    issues.push({
      category: 'format',
      severity: 'medium',
      summary: `缺少输出模块「${heading}」`,
      evidence: '',
      fixHint: `补全并按原格式输出「>### ${heading}」模块`
    });
  }

  if (expectsCharacterBlock && !hasGenderHeading && !body.includes('📋基础信息')) {
    issues.push({
      category: 'format',
      severity: 'medium',
      summary: '缺少人物状态栏模块',
      evidence: '',
      fixHint: '按格式补全主控（及在场女性角色）的状态栏模块'
    });
  }

  return issues;
}

function selectRelevantCharacters(state, mentionText, maxCount = 6) {
  const chars = Array.isArray(state?.characters) ? state.characters : [];
  const text = String(mentionText || '');
  const active = chars.filter((c) => {
    const name = normStr(c?.name);
    if (!name) return false;
    return normStr(c?.presence) === '在场' || text.includes(name);
  });
  return active
    .sort((a, b) => {
      const aPresent = normStr(a?.presence) === '在场' ? 1 : 0;
      const bPresent = normStr(b?.presence) === '在场' ? 1 : 0;
      return bPresent - aPresent;
    })
    .slice(0, Math.max(1, maxCount));
}

/** 构造送往副 API 的静默质检消息（纯函数，便于单测）。 */
export function buildReplyQaMessages({
  character,
  state,
  userMessage,
  assistantContent,
  previousAssistant,
  outputFormat,
  isAutoAdvance = false
} = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const cleanedReply = truncateHeadTail(stripThinkingAndIllustration(assistantContent), 9000, 0.65);
  const prevContext = extractPreviousReplyContext(previousAssistant, 1500);
  const cleanedUser = truncateHeadTail(String(userMessage || ''), 800, 0.7);
  const actionOptionContext = buildActionOptionContext(previousAssistant, userMessage);
  const userSection = [cleanedUser || '（空）', actionOptionContext].filter(Boolean).join('\n\n');
  const mentionText = `${userSection}\n${cleanedReply}`;

  const relChars = selectRelevantCharacters(st, mentionText, 6).map((c) => {
    const name = normStr(c?.name);
    const fields = {};
    for (const k of ['core', 'presence', 'relation', 'stage', 'mood', 'boundaries', 'sexExp', 'kinks', 'outerAura', 'innerAura', 'agreement', 'knowledge']) {
      const v = normStr(c?.[k]);
      if (v) fields[k] = v;
    }
    const snippet = extractCharacterCardSnippet(character, name, 400);
    return { name, state: fields, cardSnippet: snippet || undefined };
  });

  const openPromises = (Array.isArray(st.promises) ? st.promises : [])
    .filter((p) => normStr(p?.text) && p?.status !== 'done')
    .slice(0, 12)
    .map((p) => ({ text: normStr(p.text), due: normStr(p.due) }));

  const activeEvents = (Array.isArray(st.events) ? st.events : [])
    .filter((e) => normStr(e?.text))
    .slice(0, 12)
    .map((e) => ({ text: normStr(e.text), stage: normStr(e.stage) }));

  const intelList = (Array.isArray(st.intel) ? st.intel : [])
    .filter((it) => normStr(it?.text))
    .slice(0, 20)
    .map((it) => ({ text: normStr(it.text), knownBy: normKnownBy(it.knownBy) }));

  const expectedHeadings = extractExpectedOutputHeadings(outputFormat);
  const mainControlName = normStr(character?.mainControl?.name);
  const prevTimeText = sceneTimeFromText(previousAssistant);
  const currTimeText = sceneTimeFromText(assistantContent);
  let timeElapsedNote = '';
  if (prevTimeText && currTimeText) {
    const pParts = parseSceneTimeToParts(prevTimeText);
    const cParts = parseSceneTimeToParts(currTimeText);
    if (pParts && cParts && pParts.dateKey === cParts.dateKey && Number.isFinite(pParts.minutes) && Number.isFinite(cParts.minutes)) {
      const diff = cParts.minutes - pParts.minutes;
      if (diff >= 0 && diff < 180) {
        timeElapsedNote = `${prevTimeText} → ${currTimeText}（同日仅流逝约 ${diff} 分钟）`;
      } else {
        timeElapsedNote = `${prevTimeText} → ${currTimeText}`;
      }
    } else {
      timeElapsedNote = `${prevTimeText} → ${currTimeText}`;
    }
  } else if (currTimeText) {
    timeElapsedNote = currTimeText;
  }

  const prompt = `请对下面这条最新 AI 角色扮演回复做一次快速、克制的静默质检。

只输出一个合法 JSON 对象，不要任何解释文字或代码围栏：
{
  "passed": true,
  "issues": [
    {
      "category": "ooc|knowledge_leak|continuity|ai_slop|format",
      "severity": "high|medium",
      "summary": "一句直白说明具体问题（不超过36字）",
      "evidence": "问题对应的一小段原文（可选）",
      "fixHint": "重写时该如何改正（一句具体可执行建议）"
    }
  ]
}
（没有明确问题时必须返回 {"passed": true, "issues": []}。）

审查分类（只报这 5 类）：
1. ooc（人设/边界）：核心性格骤变、关系名分与言行严重不符、亲密边界/性经验突然失守。
2. knowledge_leak（信息越界）：某 NPC 表现得像是知道了自己不在 knownBy 名单里的秘密或主控私下心理/未公开事实。
3. continuity（连贯性冲突）：与上一轮正文尾部或本轮用户输入/所选行动选项存在明确物理或事实矛盾，或同轮内状态栏与正文自相矛盾；同时核查「不在场重要NPC」动态是否严重违背当前时刻作息或两轮间实际流逝时长（例如十几分钟内办完数小时跨地点大事、或深夜凌晨写普通作息 NPC 白天上班开会/逛街）。允许符合上一轮铺垫、用户输入或所选行动选项（如时间推进/剧情推进）的自然转场与人物入场/离场，不要把正常转场误判为“场景突然切换”。
4. ai_slop（AI腔/抢戏）：明显客服式过渡/总结抒情点题/结尾引导性反问（如“你打算怎么做？”），或在非自动推演回合替主控${mainControlName ? `（${mainControlName}）` : ''}擅自做出重大决定/说大段台词。
5. format（格式缺失）：明显漏掉要求的关键固定模块。注：模板中的人物状态栏占位符（如 [主控名字♂|职业]）实际会替换为真实人名与职业，且无女性角色在场时可省略女性状态栏，严禁因此误报缺模块。

反吹毛求疵纪律【必须遵守】：
- 宁缺毋滥！文风略平、轻微措辞偏好、合理剧情发挥、情绪自然波动、符合铺垫的正常转场一律放行，不要挑刺。
- 只允许输出 severity 为 high（明显硬伤）或 medium（清晰可感知问题）；轻微瑕疵直接忽略不要输出。
- 最多输出 ${REPLY_QA_MAX_ISSUES} 条。
${isAutoAdvance ? '- 【重要例外】本轮是用户空发送的「自动推演回合」，允许 AI 合理推进主控的行动与对话，严禁把“替主控行动”误判为抢戏！\n' : ''}
历史状态账本场景（注：账本可能滞后 1～2 轮，场景与时间衔接请以上一轮正文与本轮用户输入/所选选项为准）：${normStr(st.scene) || '未记录'}
${timeElapsedNote ? `两轮剧情时间变化：${timeElapsedNote}\n` : ''}${expectedHeadings.length ? `要求固定模块（标题装饰符号/emoji 可略）：${expectedHeadings.join('、')}\n` : ''}
相关角色设定与状态：
${JSON.stringify(relChars, null, 2)}

情报与知情名单（核查 knowledge_leak 专用）：
${JSON.stringify(intelList, null, 2)}

未完成约定：${JSON.stringify(openPromises)}
进行中事件：${JSON.stringify(activeEvents)}

${prevContext ? `${prevContext}\n\n` : ''}本轮用户输入与所选行动选项：
${userSection}

待质检的最新 AI 回复：
${cleanedReply}`;

  return [
    {
      role: 'system',
      content: '你是角色扮演回复的静默质检哨兵。你只拦截明确的硬伤与清晰问题，绝不吹毛求疵。只输出合法 JSON。'
    },
    { role: 'user', content: prompt }
  ];
}

/** 解析并校验副 API 返回的质检结果，合并本地缺标题检查并去重。 */
export function parseReplyQaResponse(raw, localIssues = []) {
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  const merged = [];
  const dedup = new Set();

  const pushIssue = (item) => {
    if (!item || typeof item !== 'object') return;
    const category = normStr(item.category);
    const severity = normStr(item.severity).toLowerCase();
    const summary = normStr(item.summary);
    if (!VALID_CATEGORIES.has(category) || !VALID_SEVERITIES.has(severity) || !summary) return;
    const key = `${category}|${summary}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    merged.push({
      category,
      severity,
      summary: summary.slice(0, 80),
      evidence: normStr(item.evidence).slice(0, 120),
      fixHint: normStr(item.fixHint).slice(0, 120)
    });
  };

  for (const li of Array.isArray(localIssues) ? localIssues : []) {
    pushIssue(li);
  }

  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.issues)) {
    for (const item of parsed.issues) {
      pushIssue(item);
    }
  } else if (!Array.isArray(localIssues) || !localIssues.length) {
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('质检返回无法解析为 JSON');
    }
  }

  // high 排在 medium 前，最多保留 REPLY_QA_MAX_ISSUES 条
  merged.sort((a, b) => (a.severity === b.severity ? 0 : (a.severity === 'high' ? -1 : 1)));
  const issues = merged.slice(0, REPLY_QA_MAX_ISSUES);

  return {
    passed: issues.length === 0,
    issues,
    checkedAt: new Date().toISOString()
  };
}

/** 构造「带修正提示重刷」注入的临时修正指令（仅本轮请求使用，不写历史）。 */
export function buildQaRevisionHint(report) {
  const issues = Array.isArray(report?.issues) ? report.issues : [];
  if (!issues.length) return '';
  const lines = issues.map((it, idx) => {
    const label = QA_CATEGORY_LABELS[it.category] || it.category;
    const fix = normStr(it.fixHint);
    return `${idx + 1}. 【${label}】${normStr(it.summary)}${fix ? ` → 修正：${fix}` : ''}`;
  });
  return '【本轮重写修正提示】（仅针对上一稿检出的问题做修正；禁止在正文或对话中提及本提示或“已修正”等元说明）\n' + lines.join('\n');
}

/** 调用副 API + 本地格式检查执行一次质检。reasoningEffort 仅对本次调用临时生效。 */
export async function runReplyQa(params = {}) {
  const startAt = Date.now();
  const {
    character,
    state,
    userMessage,
    assistantContent,
    previousAssistant,
    outputFormat,
    isAutoAdvance = false,
    reasoningEffort,
    usageContext
  } = params;

  const localIssues = checkMissingOutputHeadings(assistantContent, outputFormat);
  const revision = qaRevisionOf(assistantContent);

  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整，请先在设置中配置 API');
  }

  const effort = normStr(reasoningEffort || config?.behavior?.replyQaEffort || 'none');
  const callApi = { ...baseMemApi };
  if (effort && effort !== 'follow') {
    callApi.reasoningEffort = effort;
  }

  const messages = buildReplyQaMessages({
    character,
    state,
    userMessage,
    assistantContent,
    previousAssistant,
    outputFormat,
    isAutoAdvance
  });

  const raw = await sendChat(messages, {
    api: callApi,
    usageContext: {
      kind: 'memory',
      subTask: 'replyQa',
      subLabel: '静默质检哨兵',
      characterId: character?.id,
      characterName: character?.name,
      ...usageContext
    }
  });

  const parsed = parseReplyQaResponse(raw, localIssues);
  return {
    ...parsed,
    revision,
    durationMs: Date.now() - startAt
  };
}
