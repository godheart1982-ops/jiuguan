import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WORLD_SIM_MAX_LOG,
  WORLD_SIM_MAX_CHRONICLE,
  WORLD_SIM_MAX_PENDING_HOOKS,
  WORLD_SIM_EFFORT_OPTIONS,
  ensureWorldSimState,
  parseSceneTimeToParts,
  shouldTriggerWorldSim,
  selectOffscreenCharacters,
  extractCharacterCardSnippet,
  buildWorldSimMessages,
  parseWorldSimResponse,
  applyWorldSimResult,
  formatPendingWorldHooksBlock,
  formatRelevantWorldChronicleBlock,
  selectWorldSimLogsForLongTerm,
  buildOffscreenTimeAnchor,
  maybeRunAutoWorldSim
} from '../src/services/world-sim.js';
import { sceneTimeFromText } from '../src/services/memory-engine.js';

test('parseSceneTimeToParts: 解析常见日期时间与中文时段', () => {
  assert.deepEqual(parseSceneTimeToParts('2026年12月22日 21:30'), {
    dateKey: '2026-12-22',
    year: 2026,
    month: 12,
    day: 22,
    dayIndex: null,
    minutes: 21 * 60 + 30
  });
  assert.deepEqual(parseSceneTimeToParts('2026-12-22 08:15'), {
    dateKey: '2026-12-22',
    year: 2026,
    month: 12,
    day: 22,
    dayIndex: null,
    minutes: 8 * 60 + 15
  });
  assert.deepEqual(parseSceneTimeToParts('12月22日 下午'), {
    dateKey: 'm-12-22',
    year: null,
    month: 12,
    day: 22,
    dayIndex: null,
    minutes: 15 * 60
  });
  assert.deepEqual(parseSceneTimeToParts('第3天 深夜'), {
    dateKey: 'day-3',
    year: null,
    month: null,
    day: null,
    dayIndex: 3,
    minutes: 23 * 60 + 30
  });
  assert.equal(parseSceneTimeToParts('天气阴沉，室内'), null);
});

test('shouldTriggerWorldSim: 首次建基线，跨天与同日 ≥3 小时触发', () => {
  assert.deepEqual(shouldTriggerWorldSim('', '2026年12月22日 09:00'), {
    shouldRun: false,
    isBaselineInit: true,
    elapsedLabel: ''
  });
  assert.equal(shouldTriggerWorldSim('2026年12月22日 09:00', '2026年12月22日 11:30').shouldRun, false);
  const sameDay = shouldTriggerWorldSim('2026年12月22日 09:00', '2026年12月22日 12:00');
  assert.equal(sameDay.shouldRun, true);
  assert.equal(sameDay.elapsedLabel, '经过约 3 小时');

  const crossDay = shouldTriggerWorldSim('2026年12月22日 22:00', '2026年12月23日 07:30');
  assert.equal(crossDay.shouldRun, true);
  assert.equal(crossDay.elapsedLabel, '跨天');

  // 倒退不触发
  assert.equal(shouldTriggerWorldSim('2026年12月23日 07:30', '2026年12月22日 22:00').shouldRun, false);
  // 第N天跨天
  assert.equal(shouldTriggerWorldSim('第3天 傍晚', '第4天 清晨').shouldRun, true);
});

test('selectOffscreenCharacters: 排除在场，遵守白名单并按活跃字段排序', () => {
  const state = {
    characters: [
      { name: '苏晴', presence: '在场', goal: '吃饭', plans: '逛街' },
      { name: '林悦', presence: '不在场', relation: '朋友' },
      { name: '周明', presence: '不在场', goal: '跳槽', plans: '面试', offscreen: '整理简历' },
      { name: '路人甲', presence: '不在场', goal: '散步' }
    ]
  };
  const all = selectOffscreenCharacters(state, {}, 4);
  assert.deepEqual(all.map((c) => c.name), ['周明', '路人甲', '林悦']);

  const filtered = selectOffscreenCharacters(state, { offscreenRoles: ['林悦', '苏晴'] }, 4);
  assert.deepEqual(filtered.map((c) => c.name), ['林悦']);
});

test('buildWorldSimMessages: 携带角色卡片段且严格按 knownBy 隔离情报', () => {
  const character = {
    mainControl: { name: '陈默' },
    characterModules: [
      '【苏晴】主控妻子，性格谨慎重承诺。',
      '【周明】前同事，现实利己，最近想跳槽。',
      '【林悦】苏晴闺蜜，开放直接，敢做决定。'
    ]
  };
  const state = {
    scene: '客厅',
    characters: [
      { name: '周明', presence: '不在场', goal: '跳槽' },
      { name: '林悦', presence: '不在场', plans: '去酒吧' }
    ],
    intel: [
      { text: '周明偷偷约了猎头', knownBy: ['周明'] },
      { text: '林悦隐瞒了相亲对象是谁', knownBy: ['林悦'] },
      { text: '公司下周要调薪', knownBy: ['公开'] },
      { text: '陈默藏了私房钱', knownBy: ['陈默'] }
    ],
    events: [{ text: '公司裁员评审', stage: '发酵' }],
    promises: [{ text: '周末吃火锅', status: 'open', due: '本周六' }]
  };

  assert.match(extractCharacterCardSnippet(character, '周明'), /现实利己/);

  const messages = buildWorldSimMessages(state, character, state.characters, {
    prevSceneTime: '2026年12月22日 09:00',
    nextSceneTime: '2026年12月22日 18:00',
    elapsedLabel: '经过约 9 小时'
  });
  const userText = messages[1].content;
  assert.match(userText, /周明偷偷约了猎头/);
  assert.match(userText, /林悦隐瞒了相亲对象是谁/);
  assert.match(userText, /公司下周要调薪/);
  // 主控私密情报不得出现在任何 NPC 视野里
  assert.doesNotMatch(userText, /陈默藏了私房钱/);

  // 解析 JSON 核验单角色视野严格隔离
  const jsonStart = userText.indexOf('需要推演的不在场重要 NPC');
  const payloadText = userText.slice(userText.indexOf('[', jsonStart));
  const payload = JSON.parse(payloadText);
  const zhou = payload.find((p) => p.name === '周明');
  const lin = payload.find((p) => p.name === '林悦');
  assert.deepEqual(zhou.knownIntel, ['周明偷偷约了猎头', '公司下周要调薪']);
  assert.deepEqual(lin.knownIntel, ['林悦隐瞒了相亲对象是谁', '公司下周要调薪']);
});

test('parseWorldSimResponse & applyWorldSimResult: 硬锁字段、隔离主控并限制条数', () => {
  const raw = JSON.stringify({
    summary: '周明去了面试，林悦约了新朋友',
    updates: [
      {
        name: '周明',
        offscreen: '傍晚去科技园面试并拿到口头 offer',
        mood: '兴奋',
        goal: '无',
        relation: '敌人',
        stage: '敌对',
        boundaries: '无底线',
        presence: '在场',
        core: '反派',
        scores: '99/99/99',
        kinks: '改动',
        outerAura: '改动',
        innerAura: '改动',
        sexExp: '改动'
      },
      { name: '未知路人', offscreen: '不应该入库' }
    ],
    eventUpdates: [
      { matchText: '公司裁员评审', text: '公司裁员评审', stage: '升级' },
      { text: '第二个事件应被丢弃', stage: '发酵' }
    ],
    newIntel: [
      { text: '周明已拿到竞品 offer', knownBy: ['周明', '主控', '公开', '陈默'] },
      { text: '第二条情报应被丢弃', knownBy: ['林悦'] }
    ],
    incomingHook: {
      actor: '周明',
      kind: 'message',
      text: '方便出来喝一杯吗？有事跟你说。'
    }
  });

  const parsed = parseWorldSimResponse(raw, ['周明', '林悦'], '陈默');
  assert.equal(parsed.updates.length, 1);
  assert.deepEqual(Object.keys(parsed.updates[0]).sort(), ['goal', 'mood', 'name', 'offscreen']);
  assert.equal(parsed.eventUpdates.length, 1);
  assert.equal(parsed.newIntel.length, 1);
  assert.deepEqual(parsed.newIntel[0].knownBy, ['周明']);
  assert.deepEqual(parsed.incomingHook, {
    actor: '周明',
    kind: 'message',
    text: '方便出来喝一杯吗？有事跟你说。'
  });

  const memory = {
    state: {
      scene: '书房',
      characters: [{
        name: '周明',
        presence: '不在场',
        goal: '找机会跳槽',
        relation: '前同事',
        stage: '普通',
        scores: '10/0/0',
        boundaries: '保守',
        core: '务实'
      }],
      events: [{ id: 'ev-1', text: '公司裁员评审', stage: '发酵' }],
      intel: [],
      promises: []
    },
    worldSim: { lastSceneTime: '2026年12月22日 09:00', pendingHooks: [], log: [] }
  };

  const applied = applyWorldSimResult(memory, parsed, {
    prevSceneTime: '2026年12月22日 09:00',
    nextSceneTime: '2026年12月22日 18:00',
    elapsedLabel: '经过约 9 小时',
    manual: false
  });
  assert.equal(applied.appliedUpdates, 1);
  assert.equal(applied.appliedEvents, 1);
  assert.equal(applied.appliedIntel, 1);
  assert.equal(applied.hookAdded, true);

  const zhou = memory.state.characters[0];
  assert.equal(zhou.offscreen, '傍晚去科技园面试并拿到口头 offer');
  assert.equal(zhou.mood, '兴奋');
  assert.equal('goal' in zhou, false); // 哨兵词「无」清空动态字段
  // 硬锁字段全部原样保留
  assert.equal(zhou.relation, '前同事');
  assert.equal(zhou.stage, '普通');
  assert.equal(zhou.scores, '10/0/0');
  assert.equal(zhou.boundaries, '保守');
  assert.equal(zhou.presence, '不在场');
  assert.equal(zhou.core, '务实');
  assert.equal(memory.state.events[0].stage, '升级');
  assert.deepEqual(memory.state.intel[0].knownBy, ['周明']);
  assert.equal(memory.worldSim.lastSceneTime, '2026年12月22日 18:00');

  const hookBlock = formatPendingWorldHooksBlock(memory.worldSim.pendingHooks);
  assert.match(hookBlock, /场外世界刚发生的外部接触/);
  assert.match(hookBlock, /消息\/私信.*周明.*喝一杯/);

  // 容量上限：pendingHooks ≤ 2, log ≤ 40
  assert.equal(WORLD_SIM_MAX_LOG, 40);
  for (let i = 0; i < 45; i++) {
    applyWorldSimResult(memory, {
      summary: `第${i}次`,
      updates: [],
      eventUpdates: [],
      newIntel: [],
      milestone: null,
      incomingHook: { actor: '周明', kind: 'call', text: `电话${i}` }
    }, { nextSceneTime: `2026年12月23日 ${String(i % 24).padStart(2, '0')}:00` });
  }
  assert.equal(memory.worldSim.pendingHooks.length, WORLD_SIM_MAX_PENDING_HOOKS);
  assert.equal(memory.worldSim.log.length, WORLD_SIM_MAX_LOG);
});

test('milestone 大事记: 知情隔离、去重、上限 50 与按人物动态唤醒', () => {
  const raw = JSON.stringify({
    summary: '林悦偷偷办了离职',
    updates: [{ name: '林悦', offscreen: '提交了辞职信' }],
    eventUpdates: [],
    newIntel: [],
    milestone: {
      actors: ['林悦', '陌生人'],
      text: '林悦提交了辞职信，打算去南方发展',
      knownBy: ['林悦', '主控', '公开', '陈默']
    },
    incomingHook: null
  });
  const parsed = parseWorldSimResponse(raw, ['林悦', '周明'], '陈默');
  assert.deepEqual(parsed.milestone, {
    actors: ['林悦'],
    text: '林悦提交了辞职信，打算去南方发展',
    knownBy: ['林悦']
  });

  const memory = {
    state: {
      characters: [
        { name: '林悦', presence: '不在场' },
        { name: '周明', presence: '在场' }
      ],
      events: [],
      intel: [],
      promises: []
    },
    worldSim: { lastSceneTime: '', pendingHooks: [], log: [], chronicle: [] }
  };

  const r1 = applyWorldSimResult(memory, parsed, { nextSceneTime: '2026年12月23日 10:00', round: 12 });
  assert.equal(r1.milestoneAdded, true);
  assert.equal(memory.worldSim.chronicle.length, 1);
  // 同文本去重
  const r2 = applyWorldSimResult(memory, parsed, { nextSceneTime: '2026年12月23日 12:00', round: 13 });
  assert.equal(r2.milestoneAdded, false);
  assert.equal(memory.worldSim.chronicle.length, 1);

  // 平时林悦不在场且未提及 → 0 token，不注入
  assert.equal(formatRelevantWorldChronicleBlock(memory, memory.state, '今天天气不错'), '');
  // 正文/输入提及林悦 → 自动唤醒并带知情人边界
  const byMention = formatRelevantWorldChronicleBlock(memory, memory.state, '你突然想起林悦很久没联系');
  assert.match(byMention, /场外往事/);
  assert.match(byMention, /林悦提交了辞职信/);
  assert.match(byMention, /仅知情：林悦/);
  // 林悦在场 → 自动唤醒
  memory.state.characters[0].presence = '在场';
  assert.match(formatRelevantWorldChronicleBlock(memory, memory.state, ''), /林悦提交了辞职信/);

  // 上限 50
  for (let i = 0; i < 55; i++) {
    applyWorldSimResult(memory, {
      summary: `事件${i}`,
      updates: [],
      eventUpdates: [],
      newIntel: [],
      milestone: { actors: ['林悦'], text: `大事${i}`, knownBy: ['林悦'] },
      incomingHook: null
    }, { nextSceneTime: '2026年12月24日 09:00', round: 14 + i });
  }
  assert.equal(memory.worldSim.chronicle.length, WORLD_SIM_MAX_CHRONICLE);
});

test('selectWorldSimLogsForLongTerm: 优先按 round 匹配，旧日志按时间兜底', () => {
  const memory = {
    worldSim: {
      log: [
        { round: 5, at: '2026-12-20T10:00:00.000Z', sceneTime: '第1天', summary: '窗口外早期', updates: [] },
        { round: 12, at: '2026-12-21T10:00:00.000Z', sceneTime: '第2天', summary: '按轮次命中', updates: [{ name: '周明', offscreen: '去面试' }] },
        { round: null, at: '2026-12-21T15:00:00.000Z', sceneTime: '第2天傍晚', summary: '无轮次按时间命中', updates: [] },
        { round: 25, at: '2026-12-22T10:00:00.000Z', sceneTime: '第5天', summary: '窗口外后期', updates: [] }
      ]
    }
  };
  const entries = [
    { round: 11, turnTimestamp: '2026-12-21T09:00:00.000Z' },
    { round: 20, turnTimestamp: '2026-12-21T18:00:00.000Z' }
  ];
  const matched = selectWorldSimLogsForLongTerm(memory, entries);
  assert.deepEqual(matched.map((x) => x.summary), ['按轮次命中', '无轮次按时间命中']);
});

test('sceneTimeFromText 容错与老存档首轮回填诊断', async () => {
  assert.equal(WORLD_SIM_EFFORT_OPTIONS[0].value, 'none');
  // 兼容其他时钟 emoji 与无 emoji 状态栏
  assert.equal(sceneTimeFromText('📆日期: 2026年12月22日 ⏰时间: 20:15'), '2026年12月22日 20:15');
  assert.equal(sceneTimeFromText('日期：2026-12-22 时间：08:30'), '2026-12-22 08:30');
  assert.equal(sceneTimeFromText('日期：今天心情不好 时间：好久不见'), '');

  // 老存档 lastSceneTime 为空时，传入 prevSceneTimeFallback（相差 2 天）不再被吞成基线初始化
  const chatNoNpc = {
    memory: {
      state: { characters: [{ name: '苏晴', presence: '在场' }], events: [], intel: [], promises: [] },
      worldSim: ensureWorldSimState({})
    }
  };
  const rNoNpc = await maybeRunAutoWorldSim(chatNoNpc, {}, '2026年12月24日 09:00', {
    prevSceneTimeFallback: '2026年12月22日 20:00'
  });
  assert.equal(rNoNpc.reason, 'no_offscreen_npcs');
  assert.match(chatNoNpc.memory.worldSim.lastCheck, /跨天.*无不在场重要 NPC/);

  // 未解析到时间时记录清晰诊断
  const rNoTime = await maybeRunAutoWorldSim(chatNoNpc, {}, '');
  assert.equal(rNoTime.reason, 'no_next_time');
  assert.match(chatNoNpc.memory.worldSim.lastCheck, /未解析到本轮剧情时间/);
});

test('buildOffscreenTimeAnchor: 短时间密集对话、不足3小时、深夜作息与无不在场NPC', () => {
  // 无不在场 NPC → 空
  assert.equal(buildOffscreenTimeAnchor({
    currentSceneTime: '2026年12月22日 20:15',
    prevSceneTime: '2026年12月22日 20:05',
    hasOffscreenNpcs: false
  }), '');

  // 短时密集对话（+10 分钟）→ 强约束照抄原状态
  const shortAnchor = buildOffscreenTimeAnchor({
    currentSceneTime: '2026年12月22日 20:15',
    prevSceneTime: '2026年12月22日 20:05',
    hasOffscreenNpcs: true
  });
  assert.match(shortAnchor, /距上轮仅 \+10 分钟/);
  assert.match(shortAnchor, /严禁推进长耗时事件/);

  // 距上次场外推演不足 3 小时
  const midAnchor = buildOffscreenTimeAnchor({
    currentSceneTime: '2026年12月22日 16:00',
    prevSceneTime: '2026年12月22日 14:30',
    lastSimSceneTime: '2026年12月22日 14:00',
    hasOffscreenNpcs: true
  });
  assert.match(midAnchor, /距上次场外推演仅 \+120 分钟/);
  assert.match(midAnchor, /不足 3 小时/);

  // 深夜凌晨作息锁
  const nightAnchor = buildOffscreenTimeAnchor({
    currentSceneTime: '2026年12月23日 01:30',
    prevSceneTime: '2026年12月23日 01:15',
    hasOffscreenNpcs: true
  });
  assert.match(nightAnchor, /凌晨/);
  assert.match(nightAnchor, /严禁写白天通勤、开会或逛街/);
});
