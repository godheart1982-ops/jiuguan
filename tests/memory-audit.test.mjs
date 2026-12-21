import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStateAuditMessages,
  parseAuditResponse,
  applyAuditActions,
  LOCKED_AUDIT_CHARACTER_FIELDS
} from '../src/services/memory-audit.js';

function makeSampleState() {
  return {
    scene: '2026年12月20日 21:00｜重庆江北嘴公寓客厅｜在场：陈默、林静',
    characters: [
      {
        name: '林静',
        core: '律所合伙人，外冷内热',
        presence: '在场',
        scores: '好感72/100｜阶段:暧昧',
        sexExp: '总共1人合计:2次',
        kinks: '轻度控制欲',
        outerAura: '干练冷静',
        innerAura: '护短嘴硬',
        goal: '周五把搬家纸箱拆完（早就搬完了）',
        plans: '下周出差上海'
      },
      {
        name: '小静',
        presence: '不在场',
        offscreen: '在律所加班整理卷宗',
        mood: '疲惫',
        scores: '好感50/100'
      }
    ],
    promises: [
      { id: 'p1', text: '周五一起去拿体检报告', status: 'open', due: '2026-12-15' },
      { id: 'p2', text: '月底去成都出差', status: 'open', due: '2026-12-30' }
    ],
    events: [
      { id: 'e1', text: '律所年底裁员评审', stage: '完结' },
      { id: 'e2', text: '核心客户并购案', stage: '进行中' }
    ],
    intel: [
      { id: 'i1', text: '今天晚饭吃了火锅', knownBy: ['陈默', '林静'] },
      { id: 'i2', text: '苏晴暗中在联系猎头', knownBy: ['苏晴', '小静'] }
    ]
  };
}

test('buildStateAuditMessages: 携带当前账本、最近索引、长期摘要、补充设定与硬锁纪律', () => {
  const msgs = buildStateAuditMessages(makeSampleState(), {
    archive: [{ round: 12, index: { sceneTime: '2026年12月20日 20:30', title: '回公寓', summary: '两人回到公寓。' } }],
    longTerm: [{ title: '搬家风波', sourceRounds: [1, 10], content: '林静已搬完家。' }],
    supplement: '节奏放慢'
  });
  assert.equal(msgs.length, 2);
  assert.ok(msgs[1].content.includes('scores'));
  assert.ok(msgs[1].content.includes('2026年12月20日 20:30'));
  assert.ok(msgs[1].content.includes('林静已搬完家'));
  assert.ok(msgs[1].content.includes('节奏放慢'));
});

test('parseAuditResponse: 代码层硬锁 scores/sexExp/kinks/outerAura/innerAura，且过滤无效/无变化操作', () => {
  const st = makeSampleState();
  const raw = JSON.stringify({
    actions: [
      // 全部锁定字段：必须被硬拦截
      ...[...LOCKED_AUDIT_CHARACTER_FIELDS].map((field) => ({
        type: 'update_character_field', name: '林静', field, value: '被篡改', reason: '测试越权'
      })),
      { type: 'clear_character_field', name: '林静', field: 'scores', reason: '越权清空' },
      // 无变化或目标不存在：应被过滤
      { type: 'update_character_field', name: '林静', field: 'presence', value: '在场', reason: '值未变' },
      { type: 'clear_character_field', name: '不存在的人', field: 'goal', reason: '无此人' },
      { type: 'merge_characters', sourceName: '林静', targetName: '林静', reason: '同名合并' },
      // 合法操作
      { type: 'clear_character_field', name: '林静', field: 'goal', reason: '搬家早就完成' },
      { type: 'merge_characters', sourceName: '小静', targetName: '林静', reason: '昵称与全名重复建卡' },
      { type: 'update_promise', matchText: '周五一起去拿体检报告', status: 'done', reason: '日期已过且已完成' },
      { type: 'remove_event', matchText: '律所年底裁员评审', reason: '已完结' },
      { type: 'remove_intel', matchText: '今天晚饭吃了火锅', reason: '非白名单日常琐事' }
    ],
    notes: ['建议核对林静下周出差日期']
  });

  const parsed = parseAuditResponse(raw, st);
  assert.equal(parsed.actions.length, 5);
  assert.deepEqual(
    parsed.actions.map((a) => a.type),
    ['clear_character_field', 'merge_characters', 'update_promise', 'remove_event', 'remove_intel']
  );
  assert.deepEqual(parsed.notes, ['建议核对林静下周出差日期']);
});

test('applyAuditActions: 合并重复人物只补空缺不覆盖已有锁定字段，并同步改写 intel.knownBy', () => {
  const st = makeSampleState();
  const parsed = parseAuditResponse({
    actions: [
      { type: 'clear_character_field', name: '林静', field: 'goal', reason: '已完成' },
      { type: 'merge_characters', sourceName: '小静', targetName: '林静', reason: '重复人物卡' },
      { type: 'update_promise', matchText: '周五一起去拿体检报告', status: 'done', reason: '已完成' },
      { type: 'remove_event', matchText: '律所年底裁员评审', reason: '已完结' },
      { type: 'remove_intel', matchText: '今天晚饭吃了火锅', reason: '日常琐事' }
    ]
  }, st);

  // 仅勾选前 4 项（故意不勾选 remove_intel），验证部分勾选生效
  const { nextState, appliedCount } = applyAuditActions(st, parsed.actions.slice(0, 4));
  assert.equal(appliedCount, 4);
  assert.equal(nextState.characters.length, 1);

  const lin = nextState.characters[0];
  assert.equal(lin.name, '林静');
  assert.equal(lin.goal, undefined);
  // 保留目标卡原值（包括三轴分数，绝不被重复卡的 50/100 覆盖）
  assert.equal(lin.scores, '好感72/100｜阶段:暧昧');
  assert.equal(lin.presence, '在场');
  // 从重复卡补全原本为空的 offscreen 与 mood
  assert.equal(lin.offscreen, '在律所加班整理卷宗');
  assert.equal(lin.mood, '疲惫');

  // 约定已标 done，已完结事件已移除
  assert.equal(nextState.promises[0].status, 'done');
  assert.equal(nextState.events.length, 1);
  assert.equal(nextState.events[0].text, '核心客户并购案');

  // 未勾选的 remove_intel 保留，且合并人物同步把 knownBy 里的「小静」改写成「林静」
  assert.equal(nextState.intel.length, 2);
  assert.deepEqual(nextState.intel[1].knownBy, ['苏晴', '林静']);
});
