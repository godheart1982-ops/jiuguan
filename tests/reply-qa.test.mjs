import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractExpectedOutputHeadings,
  checkMissingOutputHeadings,
  buildReplyQaMessages,
  parseReplyQaResponse,
  buildQaRevisionHint,
  saveReplyQaReport,
  getReplyQaReport,
  dismissReplyQaReport,
  clearReplyQaReports,
  qaRevisionOf
} from '../src/services/reply-qa.js';
import { PROMPT_PRESET_SEED } from '../src/services/prompt-presets-data.js';

test('extractExpectedOutputHeadings & checkMissingOutputHeadings: 忽略插图与思考块', () => {
  const format = `
>### 正文
内容
>### 状态栏
内容
>### 可行动选项
内容
>### 🖼️插图
内容
  `;
  assert.deepEqual(extractExpectedOutputHeadings(format), ['正文', '状态栏', '可行动选项']);

  const replyWithThinking = `
<思考>
>### 可行动选项
思考里提过但正文漏了
</思考>

>### 正文
对话正文
>### 状态栏
时间地点
  `;
  const missing = checkMissingOutputHeadings(replyWithThinking, format);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].category, 'format');
  assert.match(missing[0].summary, /可行动选项/);

  const completeReply = `>### 正文\nhi\n>### 状态栏\nok\n>### 可行动选项\n1.走`;
  assert.deepEqual(checkMissingOutputHeadings(completeReply, format), []);
});

test('buildReplyQaMessages: 包含知情名单且自动推演轮免误判抢戏', () => {
  const character = {
    mainControl: { name: '陈默' },
    characterModules: ['【苏晴】性格克制，重诺。']
  };
  const state = {
    scene: '厨房',
    characters: [
      { name: '苏晴', presence: '在场', relation: '妻子', boundaries: '保守' },
      { name: '周明', presence: '不在场', relation: '同事' }
    ],
    intel: [{ text: '陈默买了戒指', knownBy: ['陈默'] }],
    promises: [{ text: '周五回家', status: 'open', due: '本周五' }],
    events: [{ text: '项目评审', stage: '发酵' }]
  };

  const msgs = buildReplyQaMessages({
    character,
    state,
    userMessage: '（自动推演）',
    assistantContent: '<思考>内部思考</思考>\n苏晴切着菜，突然提起你买了戒指。',
    previousAssistant: '两人回到厨房。',
    outputFormat: '>### 正文\n内容',
    isAutoAdvance: true
  });
  const userText = msgs[1].content;
  assert.match(userText, /陈默买了戒指/);
  assert.match(userText, /苏晴/);
  assert.doesNotMatch(userText, /周明/);
  assert.doesNotMatch(userText, /内部思考/);
  assert.match(userText, /自动推演回合/);
});

test('parseReplyQaResponse: 丢弃 low、合并本地缺标题并按严重度排序上限 4 条', () => {
  const localIssues = [{
    category: 'format',
    severity: 'medium',
    summary: '缺少输出模块「状态栏」',
    evidence: '',
    fixHint: '补全状态栏'
  }];
  const raw = JSON.stringify({
    passed: false,
    issues: [
      { category: 'ai_slop', severity: 'low', summary: '轻微文风偏好应丢弃' },
      { category: 'ooc', severity: 'medium', summary: '语气略显生硬', fixHint: '贴合原人设' },
      { category: 'knowledge_leak', severity: 'high', summary: '苏晴不该知道戒指的事', evidence: '提起戒指', fixHint: '删去相关台词' },
      { category: 'format', severity: 'medium', summary: '缺少输出模块「状态栏」' },
      { category: 'continuity', severity: 'high', summary: '时间从晚上跳回早上', fixHint: '保持时间连续' },
      { category: 'ai_slop', severity: 'medium', summary: '结尾出现引导反问', fixHint: '演完即止笔' }
    ]
  });

  const report = parseReplyQaResponse(raw, localIssues);
  assert.equal(report.passed, false);
  assert.equal(report.issues.length, 4);
  assert.equal(report.issues[0].severity, 'high');
  assert.equal(report.issues[1].severity, 'high');
  assert.ok(report.issues.every((it) => it.severity === 'high' || it.severity === 'medium'));

  const hint = buildQaRevisionHint(report);
  assert.match(hint, /禁止在正文或对话中提及本提示/);
  assert.match(hint, /信息越界/);
});

test('内存缓存: 支持 swipe 隔离、忽略状态与编辑后自动失效', () => {
  clearReplyQaReports();
  const msg = {
    role: 'assistant',
    timestamp: '2026-12-22T20:00:00.000Z',
    content: '第一稿内容',
    swipes: ['第一稿内容', '第二稿内容'],
    swipeId: 0
  };

  saveReplyQaReport('chat-1', msg.timestamp, 0, {
    passed: false,
    issues: [{ category: 'ooc', severity: 'medium', summary: '第一稿OOC' }],
    revision: qaRevisionOf('第一稿内容')
  });
  saveReplyQaReport('chat-1', msg.timestamp, 1, {
    passed: true,
    issues: [],
    revision: qaRevisionOf('第二稿内容')
  });

  assert.equal(getReplyQaReport('chat-1', msg, 0)?.issues.length, 1);
  assert.equal(getReplyQaReport('chat-1', msg, 1)?.passed, true);

  // 忽略第 0 稿不影响第 1 稿
  assert.equal(dismissReplyQaReport('chat-1', msg.timestamp, 0), true);
  assert.equal(getReplyQaReport('chat-1', msg, 0), null);
  assert.equal(getReplyQaReport('chat-1', msg, 0, { includeDismissed: true })?.dismissed, true);
  assert.equal(getReplyQaReport('chat-1', msg, 1)?.passed, true);

  // 修改正文导致 revision 变化 → 自动失效
  msg.content = '被手动修改后的第一稿';
  msg.swipes[0] = '被手动修改后的第一稿';
  assert.equal(getReplyQaReport('chat-1', msg, 0, { includeDismissed: true }), null);
  clearReplyQaReports();
});

test('真实内置 statusbar 模板: 过滤占位符标题、宽松匹配装饰符、准确检出真缺失', () => {
  const statusbar = PROMPT_PRESET_SEED.find((p) => p.id === 'statusbar').content;
  const expected = extractExpectedOutputHeadings(statusbar);
  assert.deepEqual(expected, ['世界信息', '场景信息', '其他在场NPC', '不在场重要NPC', '行动选项']);

  // 正常回复：使用真实人名、去掉部分破折号和 emoji、无女性在场省略女性状态栏 → 0 误报
  const validReply = `
>### 🌍世界信息
平稳无事
>### 🏙️场景信息
📅日期:2026年12月22日 🕑时间:20:00
🗺️地点:咖啡馆
>### 陈默♂|程序员
📋基础信息:28|178cm|70kg
>### 其他在场NPC
无
>### 不在场重要NPC
·苏晴→公司加班（晚上）

正文内容。

>### 行动选项
1. 喝一口咖啡
  `;
  assert.deepEqual(checkMissingOutputHeadings(validReply, statusbar), []);

  // 真缺「行动选项」和人物状态栏 → 准确检出
  const brokenReply = `
>### 世界信息
无
>### 场景信息
无
>### 其他在场NPC
无
>### 不在场重要NPC
无

只有正文
  `;
  const missing = checkMissingOutputHeadings(brokenReply, statusbar);
  assert.equal(missing.length, 2);
  assert.ok(missing.some((i) => i.summary.includes('行动选项')));
  assert.ok(missing.some((i) => i.summary.includes('人物状态栏')));
});

test('buildReplyQaMessages: 真正提取上一轮尾部正文、展开行动选项、长回复首尾保留', () => {
  const prevAssistant = `
>### — 🌍世界信息 —
${'旧状态栏填充文字。'.repeat(220)}
>### — 🏙️场景信息🌆 —
📅日期:2026年12月22日 🕑时间:19:00
🗺️地点:家里客厅

客厅里安静下来，陈默拿起车钥匙准备明早去公司。

>### 行动选项
1. 坐下喝水
5. ⏳ 时间推进至次日上午抵达公司（约14小时）
  `;
  const longReply = `>### 🌍世界信息\n开头状态栏锚点\n${'长正文段落。'.repeat(2000)}\n>### 行动选项\n1. 结尾行动选项锚点`;

  const msgs = buildReplyQaMessages({
    character: { mainControl: { name: '陈默' } },
    state: { scene: '上上轮旧场景咖啡馆', characters: [], intel: [], promises: [], events: [] },
    userMessage: '5',
    assistantContent: longReply.replace('开头状态栏锚点', '📅日期:2026年12月22日 🕑时间:19:08\n开头状态栏锚点'),
    previousAssistant: prevAssistant,
    outputFormat: PROMPT_PRESET_SEED.find((p) => p.id === 'statusbar').content
  });
  const userText = msgs[1].content;
  // 真正看到上一轮尾部转场正文与地点
  assert.match(userText, /陈默拿起车钥匙准备明早去公司/);
  assert.match(userText, /家里客厅/);
  // 展开了选项 5 的原文
  assert.match(userText, /时间推进至次日上午抵达公司/);
  // 标注账本可能滞后 + 两轮流逝分钟数 + 不在场作息核查
  assert.match(userText, /账本可能滞后/);
  assert.match(userText, /同日仅流逝约 8 分钟/);
  assert.match(userText, /不在场重要NPC.*作息/);
  // 长回复首尾都保留
  assert.match(userText, /开头状态栏锚点/);
  assert.match(userText, /结尾行动选项锚点/);
});
