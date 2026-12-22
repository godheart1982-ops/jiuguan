// 发送前「执行导演简报」（Pre-Send Director Brief）
// 开启后（默认关闭）与前置历史召回并发调用副 API，针对本轮输入与最新局势生成 0～5 条极短演绎提醒。
// 只拼入本次 API 请求的用户消息，发完即弃；绝不写入 chat.messages 或 memory。

import { getConfig } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';
import { splitActionOptionsBlock, buildActionOptionContext } from './action-options.js';
import { extractCharacterCardSnippet, buildOffscreenTimeAnchor } from './world-sim.js';
import { sceneTimeFromText } from './memory-engine.js';

export const DIRECTOR_BRIEF_MAX_BULLETS = 5;

export const DIRECTOR_BRIEF_EFFORT_OPTIONS = [
  { value: 'none', label: '关闭思考（none，默认/最快）' },
  { value: 'low', label: '低（low）' },
  { value: 'high', label: '高（high）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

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

function extractPrevTail(content, maxLen = 1200) {
  const stripped = String(content || '')
    .replace(/<思考>[\s\S]*?<\/思考>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^>###\s*🖼️插图[\s\S]*$/m, '')
    .trim();
  const { before } = splitActionOptionsBlock(stripped);
  const body = String(before || stripped).trim();
  if (body.length <= maxLen) return body;
  return `…（前略）…\n${body.slice(-maxLen).trimStart()}`;
}

/** 构造送往副 API 的发送前执行导演简报请求（纯函数，便于单测）。 */
export function buildDirectorBriefMessages({
  character,
  state,
  userMessage = '',
  previousAssistant = '',
  prevSceneTime = '',
  lastSimSceneTime = '',
  worldSimLogs = [],
  pendingWorldHooks = []
} = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const prevTail = extractPrevTail(previousAssistant, 1200);
  const currentSceneTime = sceneTimeFromText(previousAssistant);
  const hasOffscreenNpcs = (Array.isArray(st.characters) && st.characters.some((c) => normStr(c?.presence) !== '在场'))
    || (Array.isArray(character?.offscreenRoles) && character.offscreenRoles.length > 0);
  const timeAnchor = currentSceneTime
    ? buildOffscreenTimeAnchor({ currentSceneTime, prevSceneTime, lastSimSceneTime, hasOffscreenNpcs })
    : '';
  const cleanedUser = normStr(userMessage).slice(0, 800);
  const actionOptionContext = buildActionOptionContext(previousAssistant, userMessage);
  const userSection = [cleanedUser || '（空）', actionOptionContext].filter(Boolean).join('\n\n');
  const mentionText = `${userSection}\n${prevTail}`;

  const relChars = (Array.isArray(st.characters) ? st.characters : [])
    .filter((c) => {
      const name = normStr(c?.name);
      if (!name) return false;
      return normStr(c?.presence) === '在场' || mentionText.includes(name);
    })
    .sort((a, b) => ((normStr(b?.presence) === '在场' ? 1 : 0) - (normStr(a?.presence) === '在场' ? 1 : 0)))
    .slice(0, 6)
    .map((c) => {
      const name = normStr(c.name);
      const fields = {};
      for (const k of ['core', 'presence', 'offscreen', 'relation', 'stage', 'mood', 'goal', 'boundaries', 'agreement', 'plans']) {
        const v = normStr(c?.[k]);
        if (v) fields[k] = v;
      }
      const cardSnippet = extractCharacterCardSnippet(character, name, 280);
      return { name, state: fields, cardSnippet: cardSnippet || undefined };
    });

  const openPromises = (Array.isArray(st.promises) ? st.promises : [])
    .filter((p) => normStr(p?.text) && p?.status !== 'done')
    .slice(0, 10)
    .map((p) => ({ text: normStr(p.text), due: normStr(p.due) }));

  const activeEvents = (Array.isArray(st.events) ? st.events : [])
    .filter((e) => normStr(e?.text))
    .slice(0, 10)
    .map((e) => ({ text: normStr(e.text), stage: normStr(e.stage) }));

  const intelList = (Array.isArray(st.intel) ? st.intel : [])
    .filter((it) => normStr(it?.text))
    .slice(0, 15)
    .map((it) => ({ text: normStr(it.text), knownBy: normKnownBy(it.knownBy) }));

  const wsLogs = (Array.isArray(worldSimLogs) ? worldSimLogs : [])
    .slice(-3)
    .map((l) => `${normStr(l?.sceneTime) || '近期'}：${normStr(l?.summary)}`)
    .filter((s) => s.length > 4);

  const hooks = (Array.isArray(pendingWorldHooks) ? pendingWorldHooks : [])
    .filter((h) => h && normStr(h.actor) && normStr(h.text))
    .slice(0, 2)
    .map((h) => `${normStr(h.actor)}（${normStr(h.kind) || 'message'}）：${normStr(h.text)}`);

  const prompt = `你是一名文字角色扮演的「执行导演」，即将在主笔 AI 开写本轮正文前递一张极短的现场提醒纸条。

只输出一个合法 JSON 对象，不要任何解释文字或代码围栏：
{
  "bullets": [
    "一句极短、具体可执行的提醒（不超过45字）"
  ]
}
（普通平稳轮次若无关键防错点，请返回 {"bullets": []}。）

只聚焦以下 4 类真正影响本轮质量的高价值提醒（最多 ${DIRECTOR_BRIEF_MAX_BULLETS} 条，绝不写套话/文风说教）：
1. 情绪惯性与人设阻力（如：某人还在冷战/压着气，本轮别顺滑和好；或明确她的真实欲望与顾虑）
2. 知情边界防读心（点名哪条未公开情报谁不知道，严禁漏嘴）
3. 临期约定、伏笔或本轮外部接触钩子的自然承接
4. 多 NPC 在场时的焦点分配与利益/性格摩擦（谁主导、谁沉默）
5. 不在场 NPC 时间合理性（多轮短时间密集对话或深夜凌晨时，明确提醒别让不在场 NPC 推进耗时事件或违背作息）

当前账本场景（可能滞后 1 轮）：${normStr(st.scene) || '未记录'}
${timeAnchor ? `${timeAnchor}\n` : ''}${hooks.length ? `本轮待触发外部接触钩子：\n${hooks.join('\n')}\n` : ''}
${wsLogs.length ? `近期场外动态（仅作承接参考，禁对不知情者剧透）：\n${wsLogs.join('\n')}\n` : ''}
在场及被提及角色：
${JSON.stringify(relChars, null, 2)}

情报与知情名单：
${JSON.stringify(intelList, null, 2)}

未完成约定：${JSON.stringify(openPromises)}
进行中事件：${JSON.stringify(activeEvents)}

${prevTail ? `上一轮正文末尾：\n${prevTail}\n\n` : ''}本轮用户输入与所选行动选项：
${userSection}`;

  return [
    {
      role: 'system',
      content: '你是角色扮演的发送前执行导演。你只输出 0～5 条极短、精准、防跑偏的现场提醒 JSON，绝不写长篇说教或剧情正文。'
    },
    { role: 'user', content: prompt }
  ];
}

/** 解析并清洗副 API 返回的导演简报 JSON。 */
export function parseDirectorBriefResponse(raw) {
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('导演简报返回无法解析为 JSON');
  }
  const rawList = Array.isArray(parsed.bullets) ? parsed.bullets : [];
  const bullets = [];
  const seen = new Set();
  for (const item of rawList) {
    const text = normStr(item).replace(/^\d+[.、．)]\s*/, '').trim().slice(0, 80);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    bullets.push(text);
    if (bullets.length >= DIRECTOR_BRIEF_MAX_BULLETS) break;
  }
  return { bullets };
}

/** 格式化为临时注入主模型的导演简报块（空数组返回空串）。 */
export function formatDirectorBriefBlock(bullets) {
  const list = (Array.isArray(bullets) ? bullets : [])
    .map((b) => normStr(b))
    .filter(Boolean)
    .slice(0, DIRECTOR_BRIEF_MAX_BULLETS);
  if (!list.length) return '';
  return '【本轮执行导演简报】（仅作本轮演绎参考，发完即弃；禁止在正文或对话中提及本简报）\n'
    + list.map((b, i) => `${i + 1}. ${b}`).join('\n');
}

/** 调用副 API 生成本轮执行导演简报（reasoningEffort 仅单次生效，不改保存的配置）。 */
export async function generateDirectorBrief(params = {}) {
  const startAt = Date.now();
  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整');
  }

  const effort = normStr(params.reasoningEffort || config?.behavior?.directorBriefEffort || 'none');
  const callApi = { ...baseMemApi };
  if (effort && effort !== 'follow') {
    callApi.reasoningEffort = effort;
  }

  const messages = buildDirectorBriefMessages(params);
  const raw = await sendChat(messages, {
    api: callApi,
    usageContext: {
      kind: 'memory',
      subTask: 'directorBrief',
      subLabel: '执行导演简报',
      characterId: params.character?.id,
      characterName: params.character?.name,
      ...params.usageContext
    }
  });
  const { bullets } = parseDirectorBriefResponse(raw);
  return {
    bullets,
    block: formatDirectorBriefBlock(bullets),
    durationMs: Date.now() - startAt
  };
}
