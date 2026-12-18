// 相对时间文案：首页角色卡显示「最近对话」用，纯函数（now 可注入，便于测试）

/**
 * 把时间戳格式化成「刚刚 / N 分钟前 / N 小时前 / N 天前 / YYYY-MM-DD」。
 * 超过 30 天退回具体日期；非法输入返回空串；未来时间（时钟偏差）按「刚刚」处理。
 * @param {number|string|Date} value 时间戳、ISO 字符串或 Date
 * @param {number} [now] 当前时间戳，默认 Date.now()
 * @returns {string}
 */
export function formatRelativeTime(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return '';
  const ts = typeof value === 'number' ? value : new Date(value).getTime();
  if (!Number.isFinite(ts)) return '';
  const diff = now - ts;
  if (diff < 0) return '刚刚';
  const minute = Math.floor(diff / 60000);
  if (minute < 1) return '刚刚';
  if (minute < 60) return `${minute} 分钟前`;
  const hour = Math.floor(minute / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
