// 本机时区的时间戳。纯函数，不引入别的模块。
export const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
/** YYYYMMDD-HHMM：事件文件名、记忆快照 id 的开头。 */
export const fileStamp = (d = new Date()) => stamp(d).replace(/[-: ]/g, "").replace(/^(\d{8})/, "$1-");
/** 本机时区的日期，YYYY-MM-DD。 */
export const localDate = (ms) => stamp(new Date(ms)).slice(0, 10);
