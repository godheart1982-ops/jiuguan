// chat-draft.js 单测：草稿落盘层的键名与容错
import test from 'node:test';
import assert from 'node:assert/strict';
import { draftStorageKey, readDraft, writeDraft, clearDraft } from '../src/utils/chat-draft.js';

function createFakeStorage({ throwOnWrite = false } = {}) {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (throwOnWrite) throw new Error('QuotaExceededError');
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    _map: map
  };
}

test('draftStorageKey: 角色与会话共同决定键名，互不覆盖', () => {
  const a = draftStorageKey('char-1', 'chat-1');
  const b = draftStorageKey('char-1', 'chat-2');
  const c = draftStorageKey('char-2', 'chat-1');
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith('jiuguan_chat_draft_v1:'));
  assert.equal(draftStorageKey('', ''), 'jiuguan_chat_draft_v1::');
});

test('写入 / 读取 / 清空草稿', () => {
  const storage = createFakeStorage();
  const key = draftStorageKey('char-1', 'chat-1');

  assert.equal(readDraft(storage, key), '');
  assert.equal(writeDraft(storage, key, '还没发出去的一句话'), true);
  assert.equal(readDraft(storage, key), '还没发出去的一句话');

  // 空字符串等价于清除
  assert.equal(writeDraft(storage, key, ''), true);
  assert.equal(readDraft(storage, key), '');

  writeDraft(storage, key, '第二版');
  assert.equal(clearDraft(storage, key), true);
  assert.equal(readDraft(storage, key), '');
});

test('storage 不可用或抛错时静默降级，不影响聊天', () => {
  assert.equal(readDraft(null, 'k'), '');
  assert.equal(writeDraft(null, 'k', 'x'), false);
  assert.equal(clearDraft(undefined, 'k'), false);
  assert.equal(readDraft(createFakeStorage(), ''), '');

  const failing = createFakeStorage({ throwOnWrite: true });
  assert.equal(writeDraft(failing, 'k', 'x'), false);
  assert.equal(readDraft(failing, 'k'), '');

  const broken = {
    getItem() { throw new Error('SecurityError'); },
    setItem() {},
    removeItem() {}
  };
  assert.equal(readDraft(broken, 'k'), '');
});
