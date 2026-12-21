// 记忆账本手动自检与清理：单次临时切换副 API 思考等级，对当前状态账本做深度体检。
// 设计原则：
// 1. 代码层硬锁三轴进度（scores）、性经历（sexExp）、稳定 XP（kinks）与内外气质（outerAura/innerAura），AI 无法改写；
// 2. 所有清理/修改/人物合并均以可勾选建议清单返回，由用户在记忆编辑器确认后落入草稿、点底部保存才真正落盘。

import { getConfig } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';

export const LOCKED_AUDIT_CHARACTER_FIELDS = new Set([
  'scores', 'sexExp', 'kinks', 'outerAura', 'innerAura'
]);

export const AUDITABLE_CHARACTER_FIELDS = new Set([
  'core', 'presence', 'offscreen', 'appearance', 'relation', 'stage',
  'mood', 'goal', 'agreement', 'boundaries', 'knowledge', 'plans'
]);

const ALL_CHARACTER_FIELDS = [
  'core', 'presence', 'offscreen', 'appearance', 'kinks', 'sexExp',
  'outerAura', 'innerAura', 'relation', 'stage', 'scores', 'mood',
  'goal', 'agreement', 'boundaries', 'knowledge', 'plans'
];

export const AUDIT_FIELD_LABELS = {
  core: '一句话核心',
  presence: '在场状态',
  offscreen: '最近场外状态',
  appearance: '外貌身材',
  relation: '关系名分',
  stage: '关系阶段',
  mood: '当前情绪',
  goal: '当前目标',
  agreement: '关系约定',
  boundaries: '亲密边界',
  knowledge: '当前知情',
  plans: '个人计划'
};

export const AUDIT_EFFORT_OPTIONS = [
  { value: 'high', label: '高（high，推荐）' },
  { value: 'low', label: '低（low）' },
  { value: 'max', label: '最强（max）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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

function sameKnownBy(a, b) {
  const listA = normKnownBy(a);
  const listB = normKnownBy(b);
  if (listA.length !== listB.length) return false;
  return listA.every((item, idx) => item === listB[idx]);
}

function findChar(state, name) {
  const target = normStr(name);
  if (!target) return null;
  return (Array.isArray(state?.characters) ? state.characters : [])
    .find((c) => normStr(c?.name) === target) || null;
}

function findByText(list, matchText) {
  const target = normStr(matchText);
  if (!target || !Array.isArray(list)) return null;
  return list.find((item) => normStr(item?.text) === target)
    || list.find((item) => normStr(item?.id) === target)
    || null;
}

/** 构造送往副 API 的账本自检提示消息（纯函数，便于单测）。 */
export function buildStateAuditMessages(state, context = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const archive = Array.isArray(context.archive) ? context.archive : [];
  const longTerm = Array.isArray(context.longTerm) ? context.longTerm : [];
  const supplement = normStr(context.supplement);

  const recentIndexes = archive
    .filter((entry) => entry && entry.index)
    .slice(-20)
    .map((entry) => `第 ${entry.round ?? '—'} 轮｜${entry.index.sceneTime || '时间未记录'}｜${entry.index.title || '无标题'}：${entry.index.summary || ''}`);

  const recentLongTerm = longTerm
    .filter((item) => item && item.stale !== true && normStr(item.content))
    .slice(-5)
    .map((item) => {
      const rounds = Array.isArray(item.sourceRounds) && item.sourceRounds.length
        ? `第 ${item.sourceRounds[0]}～${item.sourceRounds.at(-1)} 轮`
        : '阶段回忆';
      return `【${item.title || '阶段回忆'}｜${rounds}】${normStr(item.content)}`;
    });

  const latestSceneTime = [...archive].reverse()
    .map((e) => normStr(e?.index?.sceneTime))
    .find(Boolean) || '';

  const compactState = {
    scene: normStr(st.scene),
    characters: (Array.isArray(st.characters) ? st.characters : []).map((c) => {
      const obj = { name: normStr(c?.name) };
      for (const f of ALL_CHARACTER_FIELDS) {
        const val = normStr(c?.[f]);
        if (val) obj[f] = val;
      }
      return obj;
    }),
    promises: (Array.isArray(st.promises) ? st.promises : []).map((p) => ({
      text: normStr(p?.text),
      status: p?.status === 'done' ? 'done' : 'open',
      due: normStr(p?.due)
    })),
    events: (Array.isArray(st.events) ? st.events : []).map((e) => ({
      text: normStr(e?.text),
      stage: normStr(e?.stage)
    })),
    intel: (Array.isArray(st.intel) ? st.intel : []).map((it) => ({
      text: normStr(it?.text),
      knownBy: normKnownBy(it?.knownBy)
    }))
  };

  const prompt = `请对下面这份角色扮演「当前状态账本」做一次严格体检与清理，只提出有明确依据的整理操作。

只输出一个 JSON 对象，不要任何解释文字或代码围栏：
{
  "actions": [
    // 按需选用以下 9 种操作类型（没有问题就返回空数组 []）：
    // 1. 清空角色过期动态字段：{"type":"clear_character_field","name":"人物全名","field":"goal","reason":"原因"}
    // 2. 修正/精简角色动态字段：{"type":"update_character_field","name":"人物全名","field":"presence","value":"新值","reason":"原因"}
    // 3. 合并重复人物卡（昵称/别名并入全名）：{"type":"merge_characters","sourceName":"待合并删除的重复名","targetName":"保留的全名","reason":"原因"}
    // 4. 更新约定（标已完成/精简文案）：{"type":"update_promise","matchText":"原约定全文","status":"done","text":"可选新文案","due":"可选新期限","reason":"原因"}
    // 5. 删除重复或已失效约定：{"type":"remove_promise","matchText":"原约定全文","reason":"原因"}
    // 6. 更新事件（改阶段或精简文案）：{"type":"update_event","matchText":"原事件全文","stage":"新阶段","text":"可选新文案","reason":"原因"}
    // 7. 删除重复或已完结事件：{"type":"remove_event","matchText":"原事件全文","reason":"原因"}
    // 8. 合并/修正情报与知情人：{"type":"update_intel","matchText":"原情报全文","text":"可选新文案","knownBy":["全名1","全名2"],"reason":"原因"}
    // 9. 删除已公开或非白名单日常琐事情报：{"type":"remove_intel","matchText":"原情报全文","reason":"原因"}
  ],
  "notes": ["可选：发现但需人工确认的提醒，没有则 []"]
}

严格审查纪律：
1. 【硬锁禁止改动】绝不允许修改或清空角色的 scores（三轴进度）、sexExp（性经历）、kinks（稳定XP）、outerAura（外在气质）、innerAura（实际内在气质）。角色动态字段仅允许操作：core / presence / offscreen / appearance / relation / stage / mood / goal / agreement / boundaries / knowledge / plans。
2. 【清理重点】
   - 过期项：对照当前场景、剧情时间与最近索引，找出已完成/已过时/被推翻的 goal、plans、promises（标 done 或删除）、已完结的 events；
   - 重复项：同一件事拆成多条的约定/事件/情报（合并保留一条、删重复条）；同一人物因昵称/全名分裂成两张人物卡（用 merge_characters，将昵称/残缺卡作为 sourceName 并入完整全名 targetName）；
   - 知情与在场校对：已在剧情里公开或拆穿的 intel 应删除；天气/衣着/饮食/普通闲聊等非白名单琐事 intel 应删除；presence 与当前 scene 明显矛盾（例如场景里明确在场却标不在场，或已离场仍标在场）的修正；
   - 字段防膨胀：明显写得过长、像流水账的 goal/plans/offscreen 精简成干练短句。
3. 【保守原则】没有明确依据不要乱改、不要无故删除仍然有效的目标/计划/约定/情报。如果账本已经干净，actions 返回 []。
4. matchText / name / sourceName / targetName 必须与下方当前账本里的原文逐字一致。

当前最新剧情时间：${latestSceneTime || '未记录'}
${supplement ? `\n对话补充设定（权威背景，勿误清）：\n${supplement}\n` : ''}
${recentLongTerm.length ? `\n最近长期记忆摘要（仅作核对依据）：\n${recentLongTerm.join('\n')}\n` : ''}
${recentIndexes.length ? `\n最近对话索引摘要（最新在后，仅作核对依据）：\n${recentIndexes.join('\n')}\n` : ''}
当前完整状态账本：
${JSON.stringify(compactState, null, 2)}`;

  return [
    {
      role: 'system',
      content: '你是角色扮演记忆账本的严谨体检与整理助手。只输出合法 JSON。严禁触碰三轴进度、性经历、稳定XP与内外气质；所有清理建议必须有明确依据，拿不准宁可不改。'
    },
    { role: 'user', content: prompt }
  ];
}

/** 解析并校验副 API 返回的自检结果，代码层强制拦截锁定字段、无效目标与无意义改动。 */
export function parseAuditResponse(raw, currentState) {
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('自检返回无法解析为 JSON，请重试');
  }
  const st = currentState && typeof currentState === 'object' ? currentState : {};
  const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
  const actions = [];
  const dedup = new Set();

  for (const item of rawActions) {
    if (!item || typeof item !== 'object') continue;
    const type = normStr(item.type);
    const reason = normStr(item.reason) || '账本自检建议';

    if (type === 'clear_character_field') {
      const name = normStr(item.name);
      const field = normStr(item.field);
      if (!AUDITABLE_CHARACTER_FIELDS.has(field) || LOCKED_AUDIT_CHARACTER_FIELDS.has(field)) continue;
      const ch = findChar(st, name);
      if (!ch || !normStr(ch[field])) continue;
      const key = `${type}|${name}|${field}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      const label = AUDIT_FIELD_LABELS[field] || field;
      actions.push({
        type,
        name,
        field,
        reason,
        badge: '清空',
        summary: `清空「${name}」的${label}`,
        detail: `原值：${normStr(ch[field])}`
      });
    } else if (type === 'update_character_field') {
      const name = normStr(item.name);
      const field = normStr(item.field);
      const value = normStr(item.value);
      if (!value || !AUDITABLE_CHARACTER_FIELDS.has(field) || LOCKED_AUDIT_CHARACTER_FIELDS.has(field)) continue;
      const ch = findChar(st, name);
      if (!ch) continue;
      const prev = normStr(ch[field]);
      if (prev === value) continue;
      const key = `${type}|${name}|${field}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      const label = AUDIT_FIELD_LABELS[field] || field;
      actions.push({
        type,
        name,
        field,
        value,
        reason,
        badge: '更新',
        summary: `更新「${name}」的${label}`,
        detail: prev ? `${prev} → ${value}` : `设为：${value}`
      });
    } else if (type === 'merge_characters') {
      const sourceName = normStr(item.sourceName);
      const targetName = normStr(item.targetName);
      if (!sourceName || !targetName || sourceName === targetName) continue;
      if (!findChar(st, sourceName) || !findChar(st, targetName)) continue;
      const key = `${type}|${sourceName}|${targetName}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      actions.push({
        type,
        sourceName,
        targetName,
        reason,
        badge: '合并',
        summary: `合并重复人物：「${sourceName}」→「${targetName}」`,
        detail: `保留「${targetName}」已有字段与固定档案，仅用「${sourceName}」补全空缺字段后移除重复卡`
      });
    } else if (type === 'update_promise') {
      const matchText = normStr(item.matchText);
      const existing = findByText(st.promises, matchText);
      if (!existing) continue;
      const nextText = normStr(item.text) || normStr(existing.text);
      const nextStatus = item.status !== undefined
        ? (item.status === 'done' ? 'done' : 'open')
        : (existing.status === 'done' ? 'done' : 'open');
      const nextDue = item.due !== undefined ? normStr(item.due) : normStr(existing.due);
      if (nextText === normStr(existing.text) && nextStatus === (existing.status === 'done' ? 'done' : 'open') && nextDue === normStr(existing.due)) {
        continue;
      }
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      const changes = [];
      if (nextStatus !== (existing.status === 'done' ? 'done' : 'open')) {
        changes.push(`状态：${nextStatus === 'done' ? '已完成' : '进行中'}`);
      }
      if (nextText !== normStr(existing.text)) changes.push(`内容→${nextText}`);
      if (nextDue !== normStr(existing.due)) changes.push(`期限→${nextDue || '（空）'}`);
      actions.push({
        type,
        matchText,
        text: nextText,
        status: nextStatus,
        due: nextDue,
        reason,
        badge: '更新',
        summary: `更新约定：「${matchText}」`,
        detail: changes.join('；')
      });
    } else if (type === 'remove_promise') {
      const matchText = normStr(item.matchText);
      if (!findByText(st.promises, matchText)) continue;
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      actions.push({
        type,
        matchText,
        reason,
        badge: '移除',
        summary: `移除约定：「${matchText}」`,
        detail: ''
      });
    } else if (type === 'update_event') {
      const matchText = normStr(item.matchText);
      const existing = findByText(st.events, matchText);
      if (!existing) continue;
      const nextText = normStr(item.text) || normStr(existing.text);
      const nextStage = item.stage !== undefined ? normStr(item.stage) : normStr(existing.stage);
      if (nextText === normStr(existing.text) && nextStage === normStr(existing.stage)) continue;
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      const changes = [];
      if (nextText !== normStr(existing.text)) changes.push(`事件→${nextText}`);
      if (nextStage !== normStr(existing.stage)) changes.push(`阶段：${normStr(existing.stage) || '空'} → ${nextStage || '空'}`);
      actions.push({
        type,
        matchText,
        text: nextText,
        stage: nextStage,
        reason,
        badge: '更新',
        summary: `更新事件：「${matchText}」`,
        detail: changes.join('；')
      });
    } else if (type === 'remove_event') {
      const matchText = normStr(item.matchText);
      if (!findByText(st.events, matchText)) continue;
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      actions.push({
        type,
        matchText,
        reason,
        badge: '移除',
        summary: `移除事件：「${matchText}」`,
        detail: ''
      });
    } else if (type === 'update_intel') {
      const matchText = normStr(item.matchText);
      const existing = findByText(st.intel, matchText);
      if (!existing) continue;
      const nextText = normStr(item.text) || normStr(existing.text);
      const nextKnownBy = item.knownBy !== undefined ? normKnownBy(item.knownBy) : normKnownBy(existing.knownBy);
      if (nextText === normStr(existing.text) && sameKnownBy(nextKnownBy, existing.knownBy)) continue;
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      const changes = [];
      if (nextText !== normStr(existing.text)) changes.push(`内容→${nextText}`);
      if (!sameKnownBy(nextKnownBy, existing.knownBy)) {
        changes.push(`知情人→${nextKnownBy.join('、') || '（空）'}`);
      }
      actions.push({
        type,
        matchText,
        text: nextText,
        knownBy: nextKnownBy,
        reason,
        badge: '更新',
        summary: `更新情报：「${matchText}」`,
        detail: changes.join('；')
      });
    } else if (type === 'remove_intel') {
      const matchText = normStr(item.matchText);
      if (!findByText(st.intel, matchText)) continue;
      const key = `${type}|${matchText}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      actions.push({
        type,
        matchText,
        reason,
        badge: '移除',
        summary: `移除情报：「${matchText}」`,
        detail: ''
      });
    }
  }

  const notes = Array.isArray(parsed.notes)
    ? parsed.notes.map((n) => normStr(n)).filter(Boolean).slice(0, 10)
    : [];

  return { actions, notes };
}

/** 将用户勾选的自检建议安全应用到账本副本，返回 { nextState, appliedCount }。 */
export function applyAuditActions(stateRaw, selectedActions = []) {
  const nextState = clone(stateRaw && typeof stateRaw === 'object' ? stateRaw : {});
  if (!Array.isArray(nextState.characters)) nextState.characters = [];
  if (!Array.isArray(nextState.promises)) nextState.promises = [];
  if (!Array.isArray(nextState.events)) nextState.events = [];
  if (!Array.isArray(nextState.intel)) nextState.intel = [];

  let appliedCount = 0;

  for (const act of Array.isArray(selectedActions) ? selectedActions : []) {
    if (!act || typeof act !== 'object') continue;
    const type = act.type;

    if (type === 'clear_character_field') {
      if (!AUDITABLE_CHARACTER_FIELDS.has(act.field) || LOCKED_AUDIT_CHARACTER_FIELDS.has(act.field)) continue;
      const ch = findChar(nextState, act.name);
      if (ch && normStr(ch[act.field])) {
        delete ch[act.field];
        appliedCount++;
      }
    } else if (type === 'update_character_field') {
      if (!AUDITABLE_CHARACTER_FIELDS.has(act.field) || LOCKED_AUDIT_CHARACTER_FIELDS.has(act.field)) continue;
      const ch = findChar(nextState, act.name);
      const val = normStr(act.value);
      if (ch && val && normStr(ch[act.field]) !== val) {
        ch[act.field] = val;
        appliedCount++;
      }
    } else if (type === 'merge_characters') {
      const src = findChar(nextState, act.sourceName);
      const dst = findChar(nextState, act.targetName);
      if (!src || !dst || src === dst) continue;
      // 仅用重复卡补全目标卡的空字段，绝不覆盖目标卡已有值（含所有锁定字段）
      for (const f of ALL_CHARACTER_FIELDS) {
        if (!normStr(dst[f]) && normStr(src[f])) {
          dst[f] = normStr(src[f]);
        }
      }
      const srcIdx = nextState.characters.indexOf(src);
      if (srcIdx >= 0) nextState.characters.splice(srcIdx, 1);
      // 同步把 intel.knownBy 里的旧别名替换为目标全名并去重
      for (const it of nextState.intel) {
        if (!Array.isArray(it.knownBy) || !it.knownBy.includes(act.sourceName)) continue;
        it.knownBy = [...new Set(it.knownBy.map((n) => (n === act.sourceName ? act.targetName : n)))];
      }
      appliedCount++;
    } else if (type === 'update_promise') {
      const target = findByText(nextState.promises, act.matchText);
      if (!target) continue;
      if (normStr(act.text)) target.text = normStr(act.text);
      if (act.status !== undefined) target.status = act.status === 'done' ? 'done' : 'open';
      if (act.due !== undefined) target.due = normStr(act.due);
      appliedCount++;
    } else if (type === 'remove_promise') {
      const target = findByText(nextState.promises, act.matchText);
      const idx = target ? nextState.promises.indexOf(target) : -1;
      if (idx >= 0) {
        nextState.promises.splice(idx, 1);
        appliedCount++;
      }
    } else if (type === 'update_event') {
      const target = findByText(nextState.events, act.matchText);
      if (!target) continue;
      if (normStr(act.text)) target.text = normStr(act.text);
      if (act.stage !== undefined) target.stage = normStr(act.stage);
      appliedCount++;
    } else if (type === 'remove_event') {
      const target = findByText(nextState.events, act.matchText);
      const idx = target ? nextState.events.indexOf(target) : -1;
      if (idx >= 0) {
        nextState.events.splice(idx, 1);
        appliedCount++;
      }
    } else if (type === 'update_intel') {
      const target = findByText(nextState.intel, act.matchText);
      if (!target) continue;
      if (normStr(act.text)) target.text = normStr(act.text);
      if (act.knownBy !== undefined) target.knownBy = normKnownBy(act.knownBy);
      appliedCount++;
    } else if (type === 'remove_intel') {
      const target = findByText(nextState.intel, act.matchText);
      const idx = target ? nextState.intel.indexOf(target) : -1;
      if (idx >= 0) {
        nextState.intel.splice(idx, 1);
        appliedCount++;
      }
    }
  }

  return { nextState, appliedCount };
}

/** 调用副 API 执行一次手动账本自检；reasoningEffort 仅对本次调用临时生效，不改动保存的配置。 */
export async function auditMemoryState(state, context = {}) {
  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整，请先在设置中配置 API');
  }

  const override = normStr(context.reasoningEffort);
  const callApi = { ...baseMemApi };
  if (override && override !== 'follow') {
    callApi.reasoningEffort = override;
  }

  const messages = buildStateAuditMessages(state, context);
  const raw = await sendChat(messages, {
    api: callApi,
    usageContext: { kind: 'memory', ...context.usageContext }
  });
  return parseAuditResponse(raw, state);
}
