// 命令行的报错：打一句话、按退出码退出。抛出来而不是直接 process.exit，这样 finally 里的锁照样会放。
export class Fail extends Error {
  /** code：退出码（2 = 用法不对）；help：后面要不要跟一份命令说明 */
  constructor(message, code = 1, help = false) {
    super(message);
    this.code = code;
    this.help = help;
  }
}
export const fail = (msg, code = 1) => {
  throw new Fail(msg, code);
};
/** 必填参数：没给就报“缺少 xx”，带命令说明。 */
export const need = (v, what) => {
  if (!v) throw new Fail(`缺少 ${what}。`, 2, true);
  return v;
};
