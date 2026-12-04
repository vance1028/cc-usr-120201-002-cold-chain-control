// 时间与区间工具。领域内部统一使用毫秒时间戳做判断，对外保留 ISO 字符串。

export const MS_PER_MINUTE = 60_000;
export const MS_PER_SECOND = 1_000;

/** 接受 ISO 字符串、毫秒数或 Date；无法解析时返回 null。 */
export function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    // 演练时钟可能传入 "2026-12-04T08:00:00.000Z" 之类 ISO；也容忍纯数字字符串。
    if (/^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

export function requireTime(value, label = "时间") {
  const ms = parseTime(value);
  if (ms === null) throw new Error(`无效的${label}：${JSON.stringify(value)}`);
  return ms;
}

export function toISO(ms) {
  return new Date(ms).toISOString();
}

/** 把统一演练时钟的整数 tick（单位：分钟）映射为 ISO 时间。 */
export function tickISO(baseISO, tick, second = 0) {
  const base = requireTime(baseISO, "演练时钟起点");
  return toISO(base + Math.round(tick * MS_PER_MINUTE) + Math.round(second * MS_PER_SECOND));
}

/** 半开区间 [from, to) 是否包含 t；to 为 null/undefined 表示开放-ended。 */
export function containsHalfOpen(fromMs, toMs, tMs) {
  return fromMs <= tMs && (toMs === null || toMs === undefined || tMs < toMs);
}

/** 两个半开区间是否相交。 */
export function intervalsOverlap(aFrom, aTo, bFrom, bTo) {
  const aEnd = aTo ?? Number.POSITIVE_INFINITY;
  const bEnd = bTo ?? Number.POSITIVE_INFINITY;
  return aFrom < bEnd && bFrom < aEnd;
}

export function formatClock(isoOrMs) {
  const ms = parseTime(isoOrMs);
  if (ms === null) return String(isoOrMs ?? "-");
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`;
}

export function formatRange(fromISO, toISO) {
  return `${formatClock(fromISO)} → ${toISO ? formatClock(toISO) : "至今"}`;
}
