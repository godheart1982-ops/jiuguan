import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildImmersiveActingRule, IMMERSIVE_ACTING_RULE, CHARACTER_CALIBRATION_RULE } from '../src/services/narrative-rules.js';

test('每轮人设校准：精简并适配角色卡与模拟器状态账本，覆盖人格、关系名分、性设定与对主控认知', () => {
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('角色卡或当前状态账本'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('不得反向覆盖人设'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('炮友/露水关系'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('恋人式吃醋'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('亲密与性设定'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('突然放荡'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('不神化'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('不篡改历史'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('欲望与自主性'));
  assert.ok(CHARACTER_CALIBRATION_RULE.includes('现实顾虑'));
});

// ---------- buildImmersiveActingRule ----------

test('buildImmersiveActingRule: 默认全开——五条全在，不再限制主控动作与对话', () => {
  const rule = buildImmersiveActingRule();
  assert.equal(rule, IMMERSIVE_ACTING_RULE);
  assert.ok(!rule.includes('不写主控'));
  assert.ok(!rule.includes('禁止代写主控'));
  assert.ok(rule.includes('1. 演出来，不解释'));
  assert.ok(rule.includes('2. 拥抱非理性'));
  assert.ok(rule.includes('3. 质感与节奏'));
  assert.ok(rule.includes('4. 内在生活：写出活人'));
  assert.ok(rule.includes('5. 欲望驱动与自主行动'));
});

test('buildImmersiveActingRule: 总开关关闭返回空串', () => {
  assert.equal(buildImmersiveActingRule({ immersiveActing: false }), '');
});

test('buildImmersiveActingRule: 子开关全关返回空串（整段不注入）', () => {
  assert.equal(buildImmersiveActingRule({
    immersiveShowDontTell: false,
    immersiveIrrational: false,
    immersiveTexture: false,
    immersiveInnerLife: false,
    immersiveAgency: false
  }), '');
});

test('buildImmersiveActingRule: 只留部分条目时序号重排不留空号', () => {
  const rule = buildImmersiveActingRule({ immersiveShowDontTell: false, immersiveTexture: false, immersiveAgency: false });
  assert.ok(!rule.includes('演出来，不解释'));
  assert.ok(!rule.includes('质感与节奏'));
  assert.ok(!rule.includes('欲望驱动与自主行动'));
  assert.ok(rule.includes('1. 拥抱非理性'));
  assert.ok(rule.includes('2. 内在生活：写出活人'));
  assert.ok(!rule.includes('3.'));
});

test('buildImmersiveActingRule: 子开关裁剪不影响头部角色声明；单开一条也成立', () => {
  const cut = buildImmersiveActingRule({ immersiveIrrational: false });
  assert.ok(cut.includes('你是一场文字角色扮演的演绎者'));
  assert.ok(!cut.includes('拥抱非理性'));
  const only = buildImmersiveActingRule({
    immersiveShowDontTell: false,
    immersiveTexture: false,
    immersiveInnerLife: false,
    immersiveAgency: false
  });
  assert.ok(only.includes('1. 拥抱非理性'));
  assert.ok(!only.includes('2.'));
});

test('buildImmersiveActingRule: 内在生活与欲望驱动均可单独关闭，其余序号不受影响', () => {
  const rule = buildImmersiveActingRule({ immersiveInnerLife: false });
  assert.ok(!rule.includes('内在生活'));
  assert.ok(!rule.includes('落笔先代入'));
  assert.ok(rule.includes('3. 质感与节奏'));
  assert.ok(rule.includes('4. 欲望驱动与自主行动'));
  assert.ok(!rule.includes('5.'));

  const noAgency = buildImmersiveActingRule({ immersiveAgency: false });
  assert.ok(!noAgency.includes('欲望驱动与自主行动'));
  assert.ok(noAgency.includes('4. 内在生活：写出活人'));
  assert.ok(!noAgency.includes('5.'));
});

test('buildImmersiveActingRule: 内在生活与欲望驱动默认开启，含代入/误判/三态博弈与焦点节制条款', () => {
  const rule = buildImmersiveActingRule();
  assert.ok(rule.includes('落笔先代入'));
  assert.ok(rule.includes('允许误判'));
  assert.ok(rule.includes('情绪惯性'));
  assert.ok(rule.includes('金句不批发'));
  assert.ok(rule.includes('欲望与现实阻力博弈'));
  assert.ok(rule.includes('情感与亲密主动性'));
  assert.ok(rule.includes('三档权重与焦点节制'));
  assert.ok(rule.includes('留白与错峰'));
});
