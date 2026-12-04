import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCharacterContextTokens } from '../src/services/card-token-estimate.js';

test('empty character with narrative disabled has zero resident tokens and counts greeting separately', () => {
  const res = estimateCharacterContextTokens(
    {
      name: '空卡',
      greeting: '你好，这是一段开场白文本。',
      enableRandomNarrative: false,
      thinkingPresetId: '',
      outputFormatPresetId: '',
      worldBook: { enabled: false }
    },
    { config: { api: { enableThinking: false }, promptLibrary: [] }, worldBooks: [] }
  );

  assert.equal(res.totalTokens, 0);
  assert.ok(res.greetingTokens > 0);
  assert.equal(res.roleModuleCount, 0);
  assert.equal(res.narrativeEnabled, false);
  assert.equal(res.worldBookEnabled, false);
  assert.equal(res.breakdown.background, 0);
  assert.equal(res.breakdown.characterModules, 0);
});

test('full character counts resident sections, worldbook constant vs keyword, and thinking toggle', () => {
  const config = {
    api: { enableThinking: false },
    promptLibrary: [
      { id: 't-think', kind: 'thinking', name: '思考模板', content: '先分析心理再写正文。' },
      { id: 't-out', kind: 'outputFormat', name: '输出模板', content: '>### 场景\n描写环境\n>### 正文\n剧情正文' }
    ]
  };
  const worldBooks = [
    {
      id: 'wb-1',
      name: '都市设定集',
      entries: [
        { id: 'e1', enabled: true, constant: true, keys: [], content: '常驻城市法则：夜里十点宵禁。', order: 10 },
        { id: 'e2', enabled: true, constant: false, keys: ['咖啡馆'], content: '街角咖啡馆只在雨天营业。', order: 20 }
      ]
    }
  ];
  const draft = {
    name: '林晚',
    background: '现代架空都市，科技与旧街区并存。',
    characterModules: ['主角林晚，26岁，冷静克制。', '配角苏晴，林晚同事。'],
    offscreenRoles: ['苏晴'],
    mainControl: { name: '陈默', description: '28岁建筑师。' },
    greeting: '窗外正下着小雨。',
    enableRandomNarrative: true,
    thinkingPresetId: 't-think',
    thinkingFormat: '',
    outputFormatPresetId: 't-out',
    outputFormat: '',
    worldBook: {
      enabled: true,
      scanDepth: 4,
      caseSensitive: false,
      maxRecursion: 3,
      ignoreStatusBar: true,
      boundBookIds: ['wb-1'],
      entries: [
        { id: 'c1', enabled: true, constant: false, keys: ['天台'], content: '天台风很大。', order: 50 }
      ]
    }
  };

  const offRes = estimateCharacterContextTokens(draft, { config, worldBooks });
  assert.equal(offRes.roleModuleCount, 2);
  assert.ok(offRes.breakdown.background > 0);
  assert.ok(offRes.breakdown.characterModules > 0);
  assert.ok(offRes.breakdown.mainControl > 0);
  assert.ok(offRes.breakdown.offscreenRoles > 0);
  assert.ok(offRes.breakdown.narrativeRules > 0);
  assert.ok(offRes.breakdown.worldBookConstant > 0);
  assert.ok(offRes.breakdown.outputFormat > 0);
  assert.equal(offRes.worldBookKeywordCount, 2);
  assert.ok(offRes.worldBookKeywordTokens > 0);
  assert.equal(offRes.thinkingActive, false);
  assert.ok(offRes.thinkingConfiguredTokens > 0);
  assert.equal(offRes.breakdown.thinkingFormat, 0);

  // 开启全局思考后，思考格式计入 totalTokens
  const onConfig = {
    ...config,
    api: { enableThinking: true, format: 'openai' }
  };
  const onRes = estimateCharacterContextTokens(draft, { config: onConfig, worldBooks });
  assert.equal(onRes.thinkingActive, true);
  assert.ok(onRes.breakdown.thinkingFormat > 0);
  assert.ok(onRes.totalTokens > offRes.totalTokens);

  // 关闭叙事规则后，narrativeRules 归零且 totalTokens 下降
  const noNarRes = estimateCharacterContextTokens(
    { ...draft, enableRandomNarrative: false },
    { config: onConfig, worldBooks }
  );
  assert.equal(noNarRes.breakdown.narrativeRules, 0);
  assert.ok(noNarRes.totalTokens < onRes.totalTokens);
});
