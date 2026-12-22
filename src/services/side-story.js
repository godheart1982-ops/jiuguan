// 主界面悬浮「周边动态 / 番外剧场」（Side Story / Social Feed）
// 全走副 API，独立保存在 chat.sideStories（滚动上限 30 条）：
// 绝不写入 messages、绝不进 memory、绝不注入主 API（0 常驻 token）。
// 严格遵守 knownBy 秘密知情边界。

import { getConfig, saveChat } from './storage.js';
import { sendChat } from './api.js';
import { resolveMemoryApi } from './api-memory.js';
import { splitActionOptionsBlock } from './action-options.js';
import { extractCharacterCardSnippet } from './world-sim.js';

export const SIDE_STORY_MAX_ITEMS = 30;

export const SIDE_STORY_CHANNELS = [
  { value: 'auto', label: '智能匹配（推荐）' },
  { value: 'social', label: '朋友圈 / 小红书' },
  { value: 'diary', label: '私密日记 / 内心番外' },
  { value: 'chat', label: '私聊 / 闺蜜吐槽' },
  { value: 'forum', label: '匿名论坛 / 吃瓜弹幕' }
];

export const SIDE_STORY_CHANNEL_LABELS = {
  social: '朋友圈/小红书',
  diary: '私密日记',
  chat: '私聊吐槽',
  forum: '吃瓜论坛'
};

export const SIDE_STORY_EFFORT_OPTIONS = [
  { value: 'none', label: '关闭思考（none，默认/最快）' },
  { value: 'low', label: '低（low）' },
  { value: 'high', label: '高（high）' },
  { value: 'follow', label: '跟随副 API 设置' }
];

const VALID_CHANNELS = new Set(Object.keys(SIDE_STORY_CHANNEL_LABELS));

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

function cleanRecentReplyForSideStory(content, maxLen = 2800) {
  const stripped = String(content || '')
    .replace(/<思考>[\s\S]*?<\/思考>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^>###\s*🖼️插图[\s\S]*$/m, '')
    .trim();
  const { before } = splitActionOptionsBlock(stripped);
  const body = String(before || stripped).trim();
  if (body.length <= maxLen) return body;
  const head = Math.floor(maxLen * 0.45);
  const tail = maxLen - head;
  return `${body.slice(0, head).trimEnd()}\n…（中略）…\n${body.slice(-tail).trimStart()}`;
}

/** 幂等初始化 chat.sideStories 并按上限裁剪。 */
export function ensureSideStories(chat) {
  if (!chat || typeof chat !== 'object') return [];
  if (!Array.isArray(chat.sideStories)) chat.sideStories = [];
  if (chat.sideStories.length > SIDE_STORY_MAX_ITEMS) {
    chat.sideStories = chat.sideStories.slice(-SIDE_STORY_MAX_ITEMS);
  }
  return chat.sideStories;
}

export function countUnreadSideStories(chat) {
  const list = Array.isArray(chat?.sideStories) ? chat.sideStories : [];
  return list.reduce((acc, item) => acc + (item && item.unread === true ? 1 : 0), 0);
}

export function markAllSideStoriesRead(chat) {
  const list = Array.isArray(chat?.sideStories) ? chat.sideStories : [];
  let changed = false;
  for (const item of list) {
    if (item && item.unread === true) {
      item.unread = false;
      changed = true;
    }
  }
  return changed;
}

/** 收集视角候选角色（在场优先，合并 offscreenRoles 去重）。 */
export function listSideStoryActors(state, character) {
  const chars = Array.isArray(state?.characters) ? state.characters : [];
  const present = [];
  const other = [];
  const seen = new Set();

  for (const c of chars) {
    const name = normStr(c?.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (normStr(c?.presence) === '在场') present.push(name);
    else other.push(name);
  }
  for (const rawName of Array.isArray(character?.offscreenRoles) ? character.offscreenRoles : []) {
    const name = normStr(rawName);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    other.push(name);
  }
  return [...present, ...other];
}

/** 构造送往副 API 的周边动态/番外生成消息（纯函数，严格按 knownBy 隔离秘密）。 */
export function buildSideStoryMessages({
  character,
  state,
  recentReply = '',
  userMessage = '',
  worldSimLogs = [],
  channel = 'auto',
  actor = '',
  customTopic = ''
} = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const cleanedReply = cleanRecentReplyForSideStory(recentReply, 2800);
  const cleanedUser = normStr(userMessage).slice(0, 600);
  const targetActor = normStr(actor);
  const isBystander = targetActor === '__bystander__';
  const reqChannel = VALID_CHANNELS.has(channel) ? channel : 'auto';
  const topic = normStr(customTopic).slice(0, 200);

  const allIntel = Array.isArray(st.intel) ? st.intel : [];
  const intelPayload = allIntel
    .filter((it) => normStr(it?.text))
    .filter((it) => {
      if (!targetActor || isBystander) return isBystander ? normKnownBy(it?.knownBy).includes('公开') : true;
      const kb = normKnownBy(it?.knownBy);
      return kb.includes(targetActor) || kb.includes('公开');
    })
    .slice(0, 15)
    .map((it) => ({ text: normStr(it.text), knownBy: normKnownBy(it.knownBy) }));

  const candidateChars = (Array.isArray(st.characters) ? st.characters : [])
    .filter((c) => {
      const name = normStr(c?.name);
      if (!name) return false;
      if (targetActor && !isBystander) return name === targetActor;
      return normStr(c?.presence) === '在场' || cleanedReply.includes(name);
    })
    .slice(0, 5)
    .map((c) => {
      const name = normStr(c.name);
      const fields = {};
      for (const k of ['core', 'presence', 'offscreen', 'relation', 'stage', 'mood', 'goal', 'plans']) {
        const v = normStr(c?.[k]);
        if (v) fields[k] = v;
      }
      const cardSnippet = extractCharacterCardSnippet(character, name, 360);
      return { name, state: fields, cardSnippet: cardSnippet || undefined };
    });

  const wsSummary = (Array.isArray(worldSimLogs) ? worldSimLogs : [])
    .slice(-3)
    .map((l) => `${normStr(l?.sceneTime) || '近期'}：${normStr(l?.summary)}`)
    .filter((s) => s.length > 4);

  const channelGuide = reqChannel === 'auto'
    ? `请根据本轮剧情氛围自动选择最自然不违和的一种 channel：
- 公共社交/出门/聚会/晒日常/有外部互动 → "social"（朋友圈或小红书图文+评论区）
- 独处/私密戏/心里憋着话/不方便公开的情绪 → "diary"（第一人称私密日记或散场内心番外）
- 有闺蜜/朋友/同事可私下倾诉或吐槽 → "chat"（几句微信私聊对话，每行 "名字：台词"）
- 公共冲突/八卦/直播或围观场景 → "forum"（匿名论坛吃瓜贴或弹幕评论楼）`
    : `必须使用指定 channel："${reqChannel}"（${SIDE_STORY_CHANNEL_LABELS[reqChannel]}）。`;

  const actorGuide = isBystander
    ? '视角角色：路人/围观群众（用自然网名，如"路过咖啡馆的喵"）。'
    : (targetActor ? `视角角色必须为：「${targetActor}」。` : '视角角色：从本轮最值得写的一个 NPC（或路人）中自动挑选，不要用主控第一人称。');

  const prompt = `请根据下面刚结束的这一轮角色扮演剧情，生成一条**活人感十足、贴合当下情绪与人设的周边动态 / 番外彩蛋**。
本内容仅供玩家在悬浮窗里当彩蛋阅读，绝不回流主线剧情，所以可以大胆写性格细节、小心思、闺蜜吐槽和路人吃瓜反应。

只输出一个合法 JSON 对象，不要任何解释文字或代码围栏：
{
  "channel": "social|diary|chat|forum",
  "actor": "发帖/写日记/发起聊天的角色名或网名",
  "title": "标题（forum/diary 可填短标题，social/chat 可留空或写定位）",
  "content": "正文内容（social 像真发朋友圈/小红书，自然口语；diary 第一人称真实心理；chat 按行写 '名字：内容'；forum 像匿名帖楼主口吻）",
  "tags": ["可选标签，最多4个，不带#"],
  "comments": [
    { "author": "评论人/对方/楼层网名", "text": "一句自然互动评论或回复" }
  ],
  "likes": 12
}

硬性纪律：
1. 【严格知情隔离】任何发帖人、写日记角色、私聊对象或评论区路人，都只能知道自己 knownBy 范围内的信息与公开可见的画面；严禁泄露非本人知情的秘密、禁止读心！
2. 【活人质感】拒绝 AI 腔、拒绝鸡汤升华、拒绝书面腔长段总结。要像手机里真实刷到的动态——有停顿、口癖、半截话、嘴硬或暗爽。
3. 【频道规范】
${channelGuide}
4. ${actorGuide}
5. diary 频道的 comments 固定为 []，likes 为 0；chat 频道 comments 可为空 []，正文用多行 "说话人：消息" 呈现；social/forum 建议配 2～5 条有角色辨识度的评论或楼层回复。
${topic ? `6. 玩家指定的额外主题/切入点：${topic}\n` : ''}
当前场景：${normStr(st.scene) || '未记录'}
${wsSummary.length ? `近期场外动向（仅作氛围参考，切勿对不知情者剧透）：\n${wsSummary.join('\n')}\n` : ''}
相关角色人设与状态：
${JSON.stringify(candidateChars, null, 2)}

允许参考的情报与知情名单（严禁越界泄露）：
${JSON.stringify(intelPayload, null, 2)}

本轮用户输入：
${cleanedUser || '（无）'}

本轮最新 AI 回复：
${cleanedReply || '（空）'}`;

  return [
    {
      role: 'system',
      content: '你是角色扮演的「周边动态与番外剧场」写手。你擅长写出极有活人感的朋友圈/小红书、私密日记、微信私聊和匿名吃瓜论坛。严格遵守知情边界，只输出合法 JSON。'
    },
    { role: 'user', content: prompt }
  ];
}

/** 解析并校验副 API 返回的周边动态 JSON。 */
export function parseSideStoryResponse(raw, fallbackChannel = 'social', fallbackActor = '') {
  const parsed = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('周边动态返回无法解析为 JSON，请重试');
  }
  const content = normStr(parsed.content);
  if (!content) {
    throw new Error('周边动态内容为空，请重试');
  }

  const rawCh = normStr(parsed.channel).toLowerCase();
  const safeFallback = VALID_CHANNELS.has(fallbackChannel) ? fallbackChannel : 'social';
  const channel = VALID_CHANNELS.has(rawCh) ? rawCh : safeFallback;
  const actor = normStr(parsed.actor) || normStr(fallbackActor) || (channel === 'forum' ? '匿名网友' : '神秘人');
  const title = normStr(parsed.title).slice(0, 60);

  const tags = Array.isArray(parsed.tags)
    ? [...new Set(parsed.tags.map((t) => normStr(t).replace(/^#+/, '')).filter(Boolean))].slice(0, 4)
    : [];

  const comments = Array.isArray(parsed.comments)
    ? parsed.comments
        .map((c) => {
          if (!c || typeof c !== 'object') return null;
          const author = normStr(c.author);
          const text = normStr(c.text);
          if (!author || !text) return null;
          return { author: author.slice(0, 30), text: text.slice(0, 200) };
        })
        .filter(Boolean)
        .slice(0, 6)
    : [];

  const rawLikes = Number(parsed.likes);
  const likes = channel === 'diary' ? 0 : (Number.isFinite(rawLikes) && rawLikes >= 0 ? Math.min(99999, Math.round(rawLikes)) : 0);

  return {
    channel,
    actor: actor.slice(0, 40),
    title,
    content: content.slice(0, 2000),
    tags,
    comments: channel === 'diary' ? [] : comments,
    likes
  };
}

/** 将新动态追加进 chat.sideStories（滚动保留最近 SIDE_STORY_MAX_ITEMS 条）。 */
export function appendSideStory(chat, parsed, meta = {}) {
  const list = ensureSideStories(chat);
  const entry = {
    id: `ss-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    round: Number.isFinite(meta.round) ? meta.round : null,
    sceneTime: normStr(meta.sceneTime),
    auto: meta.auto === true,
    unread: meta.unread === true,
    ...parsed
  };
  list.push(entry);
  if (list.length > SIDE_STORY_MAX_ITEMS) {
    chat.sideStories = list.slice(-SIDE_STORY_MAX_ITEMS);
  }
  return entry;
}

/** 调用副 API 生成并落盘一条周边动态/番外（reasoningEffort 仅对本次临时生效）。 */
export async function generateSideStory(params = {}) {
  const {
    chat,
    character,
    recentReply = '',
    userMessage = '',
    channel,
    actor = '',
    customTopic = '',
    round = null,
    sceneTime = '',
    auto = false,
    unread = false,
    reasoningEffort,
    usageContext
  } = params;

  const config = await getConfig();
  const baseMemApi = resolveMemoryApi((config && config.api) || {});
  if (!baseMemApi.baseUrl || !baseMemApi.apiKey || !baseMemApi.model) {
    throw new Error('副 API 配置不完整，请先在设置中配置 API');
  }

  const effectiveChannel = channel || config?.behavior?.sideStoryChannel || 'auto';
  const effort = normStr(reasoningEffort || config?.behavior?.sideStoryEffort || 'none');
  const callApi = { ...baseMemApi };
  if (effort && effort !== 'follow') {
    callApi.reasoningEffort = effort;
  }

  const messages = buildSideStoryMessages({
    character,
    state: chat?.memory?.state,
    recentReply,
    userMessage,
    worldSimLogs: chat?.memory?.worldSim?.log || [],
    channel: effectiveChannel,
    actor,
    customTopic
  });

  const raw = await sendChat(messages, {
    api: callApi,
    usageContext: {
      kind: 'memory',
      subTask: 'sideStory',
      subLabel: '周边动态/番外',
      characterId: character?.id,
      characterName: character?.name,
      ...usageContext
    }
  });

  const fallbackChannel = VALID_CHANNELS.has(effectiveChannel) ? effectiveChannel : 'social';
  const fallbackActor = actor === '__bystander__' ? '路人网友' : actor;
  const parsed = parseSideStoryResponse(raw, fallbackChannel, fallbackActor);
  const entry = appendSideStory(chat, parsed, { round, sceneTime, auto, unread });
  if (chat) {
    await saveChat(chat).catch(() => {});
  }
  return entry;
}
