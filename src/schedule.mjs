// 日程：bot.json 里的 schedule 项，写法三种（本机时区）：
//   "daily 10:00"        每天 10:00
//   "weekly mon 09:30"   每周一 09:30（mon tue wed thu fri sat sun）
//   "every 6h" / "every 30m"
// 规则：第一次见到某一项只记基线不触发（免得一装上就补发上周的）；
// 电脑睡过了点，醒来补发一次（错过几次也只补一次）。

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function parseWhen(when) {
  const s = String(when).trim().toLowerCase();
  let m = s.match(/^daily (\d{1,2}):(\d{2})$/);
  if (m) return { kind: "daily", h: +m[1], min: +m[2] };
  m = s.match(/^weekly (sun|mon|tue|wed|thu|fri|sat) (\d{1,2}):(\d{2})$/);
  if (m) return { kind: "weekly", dow: DAYS.indexOf(m[1]), h: +m[2], min: +m[3] };
  m = s.match(/^every (\d+)(m|h)$/);
  if (m) return { kind: "every", ms: +m[1] * (m[2] === "h" ? 3600000 : 60000) };
  throw new Error(`看不懂的日程写法：${when}（支持 "daily 10:00"、"weekly mon 09:30"、"every 6h"）`);
}

/** 不晚于 now 的最近一次应触发时间（ms）。every 类返回 null。 */
export function lastOccurrence(spec, now) {
  if (spec.kind === "every") return null;
  const d = new Date(now);
  d.setHours(spec.h, spec.min, 0, 0);
  if (spec.kind === "daily") {
    if (d.getTime() > now) d.setDate(d.getDate() - 1);
    return d.getTime();
  }
  let back = (d.getDay() - spec.dow + 7) % 7;
  d.setDate(d.getDate() - back);
  if (d.getTime() > now) d.setDate(d.getDate() - 7);
  return d.getTime();
}

/**
 * 算出这一刻该触发哪些日程。返回 { due: [item], fired: {id: ms} }，fired 是更新后的“上次触发”表。
 * 纯函数：不碰文件、不碰时钟。
 */
export function dueEvents(schedule = [], lastFired = {}, now) {
  const fired = { ...lastFired };
  const due = [];
  const invalid = [];
  for (const item of schedule) {
    if (item.enabled === false) continue;
    let spec;
    try {
      spec = parseWhen(item.when);
    } catch (e) {
      invalid.push({ id: item.id, when: item.when, error: e.message }); // 一项写错不该让整个 bot 停摆
      continue;
    }
    const prev = lastFired[item.id];
    if (prev == null) {
      fired[item.id] = now; // 基线
      continue;
    }
    const hit = spec.kind === "every" ? now - prev >= spec.ms : lastOccurrence(spec, now) > prev;
    if (hit) {
      due.push(item);
      fired[item.id] = now;
    }
  }
  return { due, fired, invalid };
}
