// 会话输入草稿的 localStorage 落盘层。
// chat.js 另有内存 Map（切换页面不丢），这里只负责「重启 App 也不丢」。
// 所有函数都接受注入的 storage，便于单测；storage 不可用时静默降级。

const PREFIX = 'jiuguan_chat_draft_v1:';

export function draftStorageKey(characterId, chatId) {
  return `${PREFIX}${characterId || ''}:${chatId || ''}`;
}

export function readDraft(storage, key) {
  if (!storage || !key) return '';
  try {
    const value = storage.getItem(key);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/** 写入草稿；空字符串等价于清除。返回是否成功（配额满等异常时返回 false）。 */
export function writeDraft(storage, key, text) {
  if (!storage || !key) return false;
  try {
    if (text) storage.setItem(key, text);
    else storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(storage, key) {
  return writeDraft(storage, key, '');
}
