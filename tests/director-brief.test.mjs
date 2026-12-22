import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTOR_BRIEF_MAX_BULLETS,
  buildDirectorBriefMessages,
  parseDirectorBriefResponse,
  formatDirectorBriefBlock
} from '../src/services/director-brief.js';

test('buildDirectorBriefMessages: 提取尾部正文、展开行动选项、包含知情边界与外部钩子', () => {
  const prevAssistant = `
<思考>内部思考不应注入</思考>
>### 🌍世界信息
${'旧状态栏填充。'.repeat(200)}

苏晴把杯子重重放下，转身进了卧室没理他。

>### 行动选项
1. 敲门道歉
2. 先回客厅坐着
  `;

  const msgs = buildDirectorBriefMessages({
    character: { characterModules: ['【苏晴】嘴硬心软，冷战不会秒消气。'] },
    state: {
      scene: '客厅',
      characters: [
        { name: '苏晴', presence: '在场', mood: '憋气', boundaries: '冷战时不轻易妥协' },
        { name: '周明', presence: '不在场', mood: '焦急' }
      ],
      intel: [{ text: '苏晴偷偷投了简历', knownBy: ['苏晴'] }],
      promises: [{ text: '周六一起去见父母', status: 'open', due: '本周六' }],
      events: [{ text: '裁员评审', stage: '发酵' }]
    },
    userMessage: '1',
    previousAssistant: '📅日期:2026年12月22日 🕑时间:20:15\n' + prevAssistant,
    prevSceneTime: '2026年12月22日 20:05',
    pendingWorldHooks: [{ actor: '周明', kind: 'message', text: '晚上有空聊两句吗？' }]
  });

  const userText = msgs[1].content;
  assert.doesNotMatch(userText, /内部思考不应注入/);
  assert.match(userText, /苏晴把杯子重重放下/);
  assert.match(userText, /敲门道歉/);
  assert.match(userText, /苏晴偷偷投了简历/);
  assert.match(userText, /晚上有空聊两句吗/);
  assert.match(userText, /嘴硬心软/);
  assert.match(userText, /不在场时间锚/);
  assert.match(userText, /距上轮仅 \+10 分钟/);
  assert.match(userText, /不在场 NPC 时间合理性/);
});

test('parseDirectorBriefResponse & formatDirectorBriefBlock: 围栏、去重、上限 5 条与空数组', () => {
  const raw = '```json\n' + JSON.stringify({
    bullets: [
      '1. 苏晴还在冷战，别秒和好',
      '苏晴还在冷战，别秒和好',
      '周明不在场，严禁知晓简历的事',
      '3. 承接周六见父母的约定',
      '控制好节奏不要替主控说话',
      '注意留白不要结尾反问',
      '第六条应被截断丢弃'
    ]
  }) + '\n```';

  const parsed = parseDirectorBriefResponse(raw);
  assert.equal(parsed.bullets.length, DIRECTOR_BRIEF_MAX_BULLETS);
  assert.equal(parsed.bullets[0], '苏晴还在冷战，别秒和好');

  const block = formatDirectorBriefBlock(parsed.bullets);
  assert.match(block, /本轮执行导演简报/);
  assert.match(block, /禁止在正文或对话中提及本简报/);
  assert.match(block, /5\. 注意留白不要结尾反问/);

  assert.equal(formatDirectorBriefBlock([]), '');
  assert.equal(parseDirectorBriefResponse('{"bullets":[]}').bullets.length, 0);
  assert.throws(() => parseDirectorBriefResponse('not json'), /JSON/);
});
