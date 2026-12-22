import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROMOTE_DEFAULT_THRESHOLD,
  ensurePromoteIgnored,
  splitCanonicalAndAliases,
  scanPromoteCandidates,
  gatherEntityEvidence,
  buildEntityPromoteMessages,
  parsePromoteDraftResponse,
  applyPromotedDraftToTarget
} from '../src/services/entity-promote.js';
import { migrateChat } from '../src/services/migrations.js';
import { mergeMemoryEditorSnapshots } from '../src/services/memory-editor-merge.js';

test('splitCanonicalAndAliases splits parenthetical aliases and strips labels', () => {
  assert.deepEqual(splitCanonicalAndAliases('林小雨（对外自称小雨）'), {
    name: '林小雨',
    aliases: ['小雨']
  });
  assert.deepEqual(splitCanonicalAndAliases('「周铭」(老周/铭哥)'), {
    name: '周铭',
    aliases: ['老周', '铭哥']
  });
  assert.deepEqual(splitCanonicalAndAliases('星河清吧'), {
    name: '星河清吧',
    aliases: []
  });
});

test('scanPromoteCandidates counts archive rounds, applies threshold/sorting, and filters registered/generic/ignored', () => {
  const archive = [
    { turnId: 't1', round: 1, index: { characters: ['陈远', '林小雨（对外自称小雨）', '苏晴', '服务员'], location: '星河清吧' } },
    { turnId: 't2', round: 2, index: { characters: ['林小雨', '周凯', '路人'], location: '星河清吧' } },
    { turnId: 't3', round: 3, index: { characters: ['林小雨', '周凯', '赵敏'], location: '星河清吧' } },
    { turnId: 't4', round: 4, index: { characters: ['林小雨', '周凯', '赵敏'], location: '客厅' } },
    { turnId: 't5', round: 5, index: { characters: ['赵敏', '被忽略的阿强'], location: '老槐巷面馆' } },
    { turnId: 't6', round: 6, index: { characters: ['被忽略的阿强'], location: '老槐巷面馆' } },
    { turnId: 't7', round: 7, index: { characters: ['被忽略的阿强'], location: '老槐巷面馆' } },
    { turnId: 't8', round: 8, index: { characters: ['已登记配角'], location: '云端咖啡' } },
    { turnId: 't9', round: 9, index: { characters: ['已登记配角', '只出现两次的阿琳'], location: '云端咖啡' } },
    { turnId: 't10', round: 10, index: { characters: ['已登记配角', '只出现两次的阿琳'], location: '云端咖啡' } }
  ];
  const character = {
    mainControl: { name: '陈远' },
    characterModules: ['【配角·苏晴】\n完整全名：苏晴\n神似明星：高圆圆']
  };
  const worldBookEntries = [
    { name: '已登记配角', keys: ['登记哥'] },
    { name: '云端咖啡馆', keys: ['云端咖啡'] }
  ];
  const state = {
    characters: [
      { name: '林小雨', core: '星河清吧驻唱兼调酒师' }
    ]
  };
  const ignored = {
    characters: ['被忽略的阿强'],
    locations: []
  };

  const result = scanPromoteCandidates({
    archive,
    state,
    character,
    worldBookEntries,
    ignored,
    threshold: PROMOTE_DEFAULT_THRESHOLD
  });

  assert.deepEqual(result.characters.map((c) => c.name), ['林小雨', '赵敏', '周凯']);
  assert.equal(result.characters[0].count, 4);
  assert.equal(result.characters[0].inState, true);
  assert.equal(result.characters[0].core, '星河清吧驻唱兼调酒师');
  assert.deepEqual(result.characters[0].aliases, ['小雨']);
  // 周凯 and 赵敏 both have 3 rounds; 赵敏 has lastRound 5 > 4
  assert.equal(result.characters[1].name, '赵敏');
  assert.equal(result.characters[1].lastRound, 5);
  assert.equal(result.characters[2].name, '周凯');
  assert.equal(result.characters[2].lastRound, 4);
  assert.deepEqual(result.locations.map((l) => l.name), ['老槐巷面馆', '星河清吧']);
  assert.equal(result.totalCount, 5);

  const lowerThreshold = scanPromoteCandidates({
    archive,
    state,
    character,
    worldBookEntries,
    ignored,
    threshold: 2
  });
  assert.equal(lowerThreshold.totalCount, 6);
  assert.ok(lowerThreshold.characters.some((c) => c.name === '只出现两次的阿琳'));
});

test('gatherEntityEvidence strips status bars and gathers state, anchor, and chronicle for NPC vs location', () => {
  const messages = [
    { turnId: 'u1', role: 'user', content: '我去星河清吧找小雨聊天。' },
    {
      id: 'a1',
      role: 'assistant',
      content: [
        '推门进去，星河清吧里放着低沉的爵士乐，木质吧台擦得发亮。',
        '林小雨正低头擦着玻璃杯，抬眼冲陈远笑了笑：“今天来得挺早啊。”',
        '```',
        '>### [林小雨 ♀ | 调酒师]',
        '状态栏废话不应进入切片',
        '```'
      ].join('\n')
    }
  ];
  const archive = [
    {
      turnId: 'u1',
      round: 1,
      index: {
        title: '清吧夜聊',
        summary: '陈远在星河清吧与林小雨闲聊。',
        characters: ['陈远', '林小雨'],
        location: '星河清吧',
        sceneTime: '2026年12月20日 22:00'
      }
    }
  ];
  const state = {
    characters: [
      { name: '林小雨', core: '星河清吧调酒师', mood: '放松' }
    ],
    events: [{ text: '清吧月底要换驻唱', stage: '进行中' }],
    intel: [{ text: '林小雨其实认识苏晴', knownBy: ['林小雨'] }]
  };
  const worldSim = {
    chronicle: [
      { sceneTime: '2026年12月21日', actors: ['林小雨'], text: '林小雨和供应商谈妥了新酒单' }
    ]
  };
  const character = {
    mainControl: { name: '陈远' },
    characterModules: ['【配角·苏晴】\n神似明星：高圆圆']
  };

  const npcEv = gatherEntityEvidence({
    kind: 'character',
    name: '林小雨',
    aliases: ['小雨'],
    archive,
    messages,
    state,
    appearanceAnchors: { 林小雨: { text: '一位25岁女性，短发利落', img: '' } },
    worldSim,
    character
  });
  assert.equal(npcEv.indexCount, 1);
  assert.equal(npcEv.excerptCount, 1);
  assert.ok(!npcEv.excerpts[0].text.includes('状态栏废话不应进入切片'));
  assert.ok(npcEv.excerpts[0].text.includes('今天来得挺早啊'));
  assert.equal(npcEv.stateCharacter['一句话核心'], '星河清吧调酒师');
  assert.equal(npcEv.appearanceAnchor, '一位25岁女性，短发利落');
  assert.equal(npcEv.chronicleLines.length, 1);
  assert.deepEqual(npcEv.existingLookalikes, ['高圆圆']);

  const npcMessages = buildEntityPromoteMessages({ kind: 'character', name: '林小雨', aliases: ['小雨'], evidence: npcEv });
  assert.ok(npcMessages[1].content.includes('配角卡模板 v2.1'));
  assert.ok(npcMessages[1].content.includes('严禁为了有戏硬编暗线'));
  assert.ok(npcMessages[1].content.includes('高圆圆'));

  const locEv = gatherEntityEvidence({
    kind: 'location',
    name: '星河清吧',
    archive,
    messages,
    state,
    character
  });
  assert.ok(locEv.coCharacters.some((s) => s.startsWith('林小雨')));
  const locMessages = buildEntityPromoteMessages({ kind: 'location', name: '星河清吧', evidence: locEv });
  assert.ok(locMessages[1].content.includes('世界书地点条目'));
  assert.ok(locMessages[1].content.includes('【环境与标志细节】'));
});

test('parsePromoteDraftResponse parses JSON, fenced JSON, markdown fallback, and rejects empty', () => {
  const fromJson = parsePromoteDraftResponse(
    JSON.stringify({
      title: '林小雨',
      keys: ['小雨', '林调酒'],
      summary: '清吧调酒师',
      content: '1. 【配角·林小雨】：测试正文'
    }),
    'character',
    '林小雨'
  );
  assert.equal(fromJson.title, '林小雨');
  assert.deepEqual(fromJson.keys, ['林小雨', '小雨', '林调酒']);
  assert.equal(fromJson.summary, '清吧调酒师');

  const fromFence = parsePromoteDraftResponse(
    '```json\n{"title":"星河清吧","keys":["清吧"],"content":"【地点·星河清吧】爵士清吧"}\n```',
    'location',
    '星河清吧'
  );
  assert.equal(fromFence.title, '星河清吧');
  assert.deepEqual(fromFence.keys, ['星河清吧', '清吧']);

  const fromPlain = parsePromoteDraftResponse('【地点·老街口】老街转角', 'location', '老街口');
  assert.equal(fromPlain.title, '老街口');
  assert.deepEqual(fromPlain.keys, ['老街口']);
  assert.equal(fromPlain.content, '【地点·老街口】老街转角');

  assert.throws(() => parsePromoteDraftResponse('   ', 'character', '林小雨'));
});

test('applyPromotedDraftToTarget writes worldBook (excludeRecursion), characterModule (+offscreenRoles seeding), and supplement', () => {
  const charWb = { worldBook: { enabled: true, entries: [] } };
  const draft = {
    kind: 'character',
    title: '林小雨',
    keys: ['林小雨', '小雨'],
    content: '1. 【配角·林小雨】：星河清吧调酒师'
  };

  const wbRes = applyPromotedDraftToTarget({
    target: 'worldBook',
    draft,
    character: charWb,
    createId: () => 'wb-1'
  });
  assert.equal(wbRes.mutatedCharacter, true);
  assert.equal(wbRes.updated, false);
  assert.equal(charWb.worldBook.entries.length, 1);
  assert.equal(charWb.worldBook.entries[0].id, 'wb-1');
  assert.equal(charWb.worldBook.entries[0].constant, false);
  assert.equal(charWb.worldBook.entries[0].excludeRecursion, true);

  // 同名更新不新增重复条目，保留原有 id 与旧 key
  const wbUpdate = applyPromotedDraftToTarget({
    target: 'worldBook',
    draft: { ...draft, keys: ['林小雨', '阿雨'], content: '更新后正文' },
    character: charWb,
    createId: () => 'wb-2'
  });
  assert.equal(wbUpdate.updated, true);
  assert.equal(charWb.worldBook.entries.length, 1);
  assert.equal(charWb.worldBook.entries[0].id, 'wb-1');
  assert.deepEqual(charWb.worldBook.entries[0].keys, ['林小雨', '小雨', '阿雨']);
  assert.equal(charWb.worldBook.entries[0].content, '更新后正文');

  // 升格为配角模块并勾选加入 offscreenRoles：原名单为空时自动保留已有模块角色
  const charMod = {
    characterModules: ['【配角·苏晴】\n完整全名：苏晴'],
    offscreenRoles: []
  };
  const modRes = applyPromotedDraftToTarget({
    target: 'characterModule',
    draft,
    character: charMod,
    addToOffscreenRoles: true
  });
  assert.equal(modRes.mutatedCharacter, true);
  assert.equal(modRes.addedOffscreen, true);
  assert.equal(charMod.characterModules.length, 2);
  assert.deepEqual(charMod.offscreenRoles, ['苏晴', '林小雨']);

  // 追加到本对话补充设定：不修改 character
  const untouchedChar = { characterModules: [] };
  const suppRes = applyPromotedDraftToTarget({
    target: 'supplement',
    draft,
    character: untouchedChar,
    supplementText: '现有补充设定'
  });
  assert.equal(suppRes.mutatedCharacter, false);
  assert.equal(suppRes.mutatedSupplement, true);
  assert.ok(suppRes.nextSupplement.startsWith('现有补充设定\n\n【补充收录·配角：林小雨】'));
  assert.equal(untouchedChar.characterModules.length, 0);
});

test('migrateChat and mergeMemoryEditorSnapshots preserve promoteIgnored', () => {
  const chat = { messages: [], memory: {} };
  migrateChat(chat);
  assert.deepEqual(chat.memory.promoteIgnored, { characters: [], locations: [] });

  const normalized = ensurePromoteIgnored({ promoteIgnored: { characters: ['张三', '张三', ''], locations: ['老巷'] } });
  assert.deepEqual(normalized, { characters: ['张三'], locations: ['老巷'] });

  const mergedLatest = mergeMemoryEditorSnapshots(
    { promoteIgnored: { characters: [], locations: [] } },
    { promoteIgnored: { characters: [], locations: [] } },
    { promoteIgnored: { characters: ['后台忽略'], locations: [] } }
  );
  assert.deepEqual(mergedLatest.promoteIgnored, { characters: ['后台忽略'], locations: [] });

  const mergedLocal = mergeMemoryEditorSnapshots(
    { promoteIgnored: { characters: [], locations: [] } },
    { promoteIgnored: { characters: ['本地忽略'], locations: [] } },
    { promoteIgnored: { characters: ['后台忽略'], locations: [] } }
  );
  assert.deepEqual(mergedLocal.promoteIgnored, { characters: ['本地忽略'], locations: [] });
});
