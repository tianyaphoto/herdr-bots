// 外来文字（worker 回报、验收命令、别的 bot 的消息）进大脑的提示词和终端之前要过的两道。
// 框架自己的标记只能由框架来写：正文里出现的一律改写掉。
const INVISIBLE = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]+/g; // 控制字符、零宽字符、改变文字方向的字符
const MARKS = ["【用户】", "【数据】", "[user]", "[data]", "[bot-supervisor]"];

/** 压成一行，去掉看不见的字符（它们会被打进大脑的终端：ESC、Ctrl-C 不能原样过去）。 */
export const oneLine = (s) => String(s).replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();

/** 一行，而且里面没有框架的标记（【用户】、通知头……换成圆括号）。 */
export function plain(s) {
  let out = oneLine(s);
  for (const mark of MARKS) out = out.replaceAll(mark, `(${mark.slice(1, -1)})`);
  return out;
}

export const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
