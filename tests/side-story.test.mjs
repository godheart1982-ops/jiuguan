import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDE_STORY_MAX_ITEMS,
  ensureSideStories,
  countUnreadSideStories,
  markAllSideStoriesRead,
  listSideStoryActors,
  buildSideStoryMessages,
  parseSideStoryResponse,
  appendSideStory
} from '../src/services/side-story.js';

test('ensureSideStories / appendSideStory / 未读计数与已读', () => {
  const chat = {};
  assert.deepEqual(ensureSideStories(chat), []);
  assert.equal(countUnreadSideStories(chat), 0);

  appendSideStory(chat, {
    channel: 'social',
    actor: '苏晴',
    title: '',
    content: '加班喝冰美式',
    tags: ['加班'],
    comments: [],
    likes: 3
  }, { round: 5, sceneTime: '2026年12月22日 21:00', auto: true, unread: true });
  assert.equal(countUnreadSideStories(chat), 1);
  assert.equal(markAllSideStoriesRead(chat), true);
  assert.equal(countUnreadSideStories(chat), 0);
  assert.equal(markAllSideStoriesRead(chat), false);

  for (let i = 0; i < 35; i++) {
    appendSideStory(chat, {
      channel: 'diary',
      actor: '林悦',
      title: '',
      content: `第${i}条日记`,
      tags: [],
      comments: [],
      likes: 0
    }, { round: i + 1, auto: true, unread: true });
  }
  assert.equal(chat.sideStories.length, SIDE_STORY_MAX_ITEMS);
  assert.equal(chat.sideStories[0].content, '第5条日记');
});

test('buildSideStoryMessages: 剥离思考/插图/选单并严格按 knownBy 隔离', () => {
  const character = {
    offscreenRoles: ['周明', '苏晴'],
    characterModules: ['【苏晴】表面克制，实际嘴硬。']
  };
  const state = {
    scene: '家里客厅',
    characters: [
      { name: '苏晴', presence: '在场', mood: '憋闷' },
      { name: '林悦', presence: '不在场', mood: '兴奋' }
    ],
    intel: [
      { text: '苏晴偷偷查了离职流程', knownBy: ['苏晴'] },
      { text: '林悦昨晚去相亲了', knownBy: ['林悦'] },
      { text: '公司下月调薪', knownBy: ['公开'] }
    ]
  };
  assert.deepEqual(listSideStoryActors(state, character), ['苏晴', '林悦', '周明']);

  const msgs = buildSideStoryMessages({
    character,
    state,
    recentReply: '<思考>绝密思考</思考>\n苏晴放下杯子。\n>### 行动选项\n1. 睡觉\n>### 🖼️插图\n![苏晴](seedream://)',
    userMessage: '我先回房了',
    channel: 'diary',
    actor: '苏晴',
    customTopic: '嘴硬心里慌'
  });
  const userText = msgs[1].content;
  assert.doesNotMatch(userText, /绝密思考/);
  assert.doesNotMatch(userText, /行动选项/);
  assert.doesNotMatch(userText, /seedream:\/\//);
  assert.match(userText, /苏晴偷偷查了离职流程/);
  assert.match(userText, /公司下月调薪/);
  // 不得把林悦的私密情报塞进苏晴视角
  assert.doesNotMatch(userText, /林悦昨晚去相亲了/);
  assert.match(userText, /嘴硬心里慌/);
});

test('parseSideStoryResponse: 围栏解析、非法频道回退、tags/comments 上限与空正文报错', () => {
  const raw = '```json\n' + JSON.stringify({
    channel: 'unknown_channel',
    actor: '林悦',
    title: '吐槽帖',
    content: '姐妹们今天遇到离谱事',
    tags: ['#八卦', '日常', '吐槽', '职场', '多余第五个'],
    comments: [
      { author: 'A', text: '1' },
      { author: 'B', text: '2' },
      { author: 'C', text: '3' },
      { author: 'D', text: '4' },
      { author: 'E', text: '5' },
      { author: 'F', text: '6' },
      { author: 'G', text: '7' }
    ],
    likes: 18
  }) + '\n```';

  const parsed = parseSideStoryResponse(raw, 'forum', '备用名');
  assert.equal(parsed.channel, 'forum');
  assert.equal(parsed.actor, '林悦');
  assert.deepEqual(parsed.tags, ['八卦', '日常', '吐槽', '职场']);
  assert.equal(parsed.comments.length, 6);
  assert.equal(parsed.likes, 18);

  const diaryParsed = parseSideStoryResponse({
    channel: 'diary',
    content: '其实挺在意他刚才那句话',
    comments: [{ author: '谁', text: '不该出现' }],
    likes: 99
  });
  assert.deepEqual(diaryParsed.comments, []);
  assert.equal(diaryParsed.likes, 0);

  assert.throws(() => parseSideStoryResponse({ channel: 'social', content: '   ' }), /内容为空/);
  assert.throws(() => parseSideStoryResponse('not json'), /JSON/);
});
