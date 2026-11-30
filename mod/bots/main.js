// Bots：左栏的 bot 列表。只读 ~/bots/*/.bot/state.json 和 hc 的实时状态，
// 所有改动都交给 bot 命令行（exec），插件本身不管进程：关了窗口 bot 照样跑。
// 同一个 mod 三种用法：左栏列表（无 props）、留言对话框（props.compose）、报告查看窗格（props.file）。

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { terminals, run, theme, props, exec, readTextFile, watchFolder, home, openOverlay, closeOverlay, checking } from "herdr";
import * as fs from "fs/promises";

const RANK = { blocked: 5, error: 5, done: 3, working: 2, starting: 1, idle: 1 };
const WORD = { blocked: "在等你", error: "出错了", done: "做完了", working: "在干活", starting: "启动中", idle: "空闲", sleeping: "睡着了", off: "已停用", down: "没在跑" };

function ago(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
}

async function loadCli(root) {
  try {
    return JSON.parse((await readTextFile(`${root}/.cli.json`)) ?? "null")?.cli ?? null;
  } catch {
    return null;
  }
}

// ---------------- 左栏列表 ----------------

export default class Bots extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.root = `${home()}/bots`;
    this.mode = p.compose ? "compose" : p.file ? "viewer" : "list";
    if (this.mode === "compose") return this.initCompose(p, cx);
    if (this.mode === "viewer") return this.initViewer(p, cx);
    this.bots = [];
    this.open = new Set();
    this.busy = null;
    this.error = null;
    if (checking()) {
      // herdr-app check 时用一份展开的样例数据，把详情区（待批、报告、worker、按钮）也渲染一遍
      this.bots = [
        { name: "sample", title: "样例", avatar: "▶", enabled: true, brain: { address: "t0", status: "working" }, space: null, now: "在写周复盘", unread: 1, updatedMs: Date.now(),
          approvals: [{ id: "a1", title: "本周排期" }], outbox: [{ id: "o1", title: "周报", seen: false }, { id: "o2", title: "旧报告", seen: true }],
          workers: [{ name: "sample-review", address: "t1", status: "working" }], alerts: [{ at: Date.now(), title: "卡住了" }] },
        { name: "off", title: "停用的", enabled: false, brain: null, approvals: [], outbox: [], workers: [], alerts: [] },
      ];
      this.open.add("sample");
      this.open.add("off");
      return;
    }
    this.reload(cx);
    // 守护进程每 20 秒写一次 state.json；文件一变就重读。窗口隐藏时也只是一次读文件，代价很小。
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          await fs.mkdir(this.root, { recursive: true }).catch(() => {});
          await watchFolder(this.root);
        } catch {
          await new Promise((r) => cx.timer.after(20000, r));
        }
        await this.reload(cx);
      }
    });
    cx.timer.every(60000, (cx) => cx.notify()); // “几分钟前”走字
  }

  async reload(cx) {
    try {
      const names = await fs.readdir(this.root).catch(() => []);
      const bots = [];
      for (const n of names.sort()) {
        if (n.startsWith(".")) continue;
        const text = await readTextFile(`${this.root}/${n}/.bot/state.json`).catch(() => null);
        if (!text) continue;
        try {
          bots.push(JSON.parse(text));
        } catch {}
      }
      this.bots = bots;
      this.cli ??= await loadCli(this.root);
    } catch (e) {
      this.error = String(e?.message ?? e);
    }
    cx?.notify();
  }

  async act(cx, label, args) {
    const cli = this.cli ?? (await loadCli(this.root));
    if (!cli) {
      this.error = "找不到 bot 命令行（~/bots/.cli.json）。先在终端跑一次 bot install。";
      return cx.notify();
    }
    this.busy = label;
    cx.notify();
    const r = await exec(cli[0], [cli[1], ...args], { timeout: 60000 }).catch((e) => ({ code: 1, stderr: String(e) }));
    this.busy = null;
    this.error = r.code ? (r.stderr || r.stdout).trim().slice(0, 300) : null;
    await this.reload(cx);
  }

  statusOf(b) {
    if (b.enabled === false) return "off";
    if (!b.brain) return b.sleeping ? "sleeping" : "down";
    const live = terminals().find((t) => t.address === b.brain.address && t.state === "live");
    const s = live?.status ?? b.brain.status;
    return s === "error" ? "blocked" : s ?? "idle";
  }

  workerStatus(w) {
    return terminals().find((t) => t.address === w.address)?.status ?? w.status ?? "idle";
  }

  dot(t, s, size = 8) {
    const color = { blocked: t.blocked, done: t.done, working: t.working, idle: t.idle, starting: t.dim, sleeping: t.dim, off: t.dim, down: t.blocked }[s] ?? t.unknown;
    const el = div().w(size).h(size).rounded(size).flex_none();
    if (s === "working") return el.bg(color).loop("opacity", { from: 0.35, to: 1, period: 1200 });
    if (s === "off" || s === "idle" || s === "starting" || s === "sleeping") return el.border(1.5).border_color(color);
    return el.bg(color);
  }

  badge(t, text, color) {
    return div().px(5).h(16).rounded(8).flex_none().bg(color).text_color(t.accent_foreground).text_size(10.5).font_medium().items_center().child(String(text));
  }

  button(t, id, text, onClick, { primary = false } = {}) {
    return div()
      .id(id)
      .px(8)
      .h(22)
      .flex_none()
      .rounded(6)
      .border(1)
      .border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(11.5)
      .cursor_pointer()
      .hover((s) => s.opacity(0.85))
      .on_click((e, cx) => {
        cx.stop_propagation();
        onClick(e, cx);
      })
      .child(text);
  }

  details(t, b) {
    const rows = [];
    const sub = (text) => div().pt(8).pb(3).text_size(10.5).text_color(t.dim).child(text);
    const line = (id, el) => h_flex().id(id).min_h(24).px(6).gap(6).items_center().rounded(6).hover((s) => s.bg(t.hover)).child(el);

    if (b.approvals?.length) {
      rows.push(sub("要你拍板"));
      for (const a of b.approvals) {
        rows.push(
          v_flex()
            .px(6)
            .py(4)
            .gap(4)
            .rounded(6)
            .bg(t.raised)
            .child(div().id(`ap-t-${b.name}-${a.id}`).text_size(12).cursor_pointer().on_click(() => this.openFile(b, `approvals/${a.id}.md`)).child(a.title))
            .child(
              h_flex()
                .gap(6)
                .child(this.button(t, `ap-ok-${b.name}-${a.id}`, "批准", (_e, cx) => this.act(cx, "批准中", ["approve", b.name, a.id]), { primary: true }))
                .child(this.button(t, `ap-no-${b.name}-${a.id}`, "拒绝", (_e, cx) => this.act(cx, "拒绝中", ["reject", b.name, a.id])))
                .child(this.button(t, `ap-read-${b.name}-${a.id}`, "看全文", () => this.openFile(b, `approvals/${a.id}.md`))),
            ),
        );
      }
    }
    if (b.outbox?.length) {
      rows.push(sub("报告"));
      for (const o of b.outbox.slice(0, 5)) {
        rows.push(
          line(
            `ob-${b.name}-${o.id}`,
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.openFile(b, `outbox/${o.id}.md`);
                if (!o.seen) this.act(cx, null, ["seen", b.name, o.id]);
              })
              .child(div().w(6).h(6).rounded(6).flex_none().when(!o.seen, (el) => el.bg(t.accent)))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(o.seen ? t.muted : t.foreground).child(o.title)),
          ),
        );
      }
    }
    if (b.workers?.length) {
      rows.push(sub("worker"));
      for (const w of b.workers) {
        const s = this.workerStatus(w);
        rows.push(
          line(
            `wk-${w.address}`,
            h_flex()
              .flex_1()
              .gap(6)
              .items_center()
              .cursor_pointer()
              .on_click(() => run("terminal.peek", { terminal: w.address }))
              .child(this.dot(t, s, 6))
              .child(div().flex_1().truncate().text_size(12).child(w.name.slice(b.name.length + 1)))
              .child(div().text_size(10.5).text_color(t.dim).child(WORD[s] ?? s)),
          ),
        );
      }
    }
    if (b.alerts?.length) rows.push(div().pt(6).text_size(11).text_color(t.blocked).child(`${ago(b.alerts[0].at)} · ${b.alerts[0].title}`));
    rows.push(
      h_flex()
        .pt(8)
        .gap(6)
        .child(this.button(t, `msg-${b.name}`, "留言", () => openOverlay({ mod: "bots", kind: "dialog", width: 420, height: 230, props: { compose: b.name, title: b.title } })))
        .when(Boolean(b.brain?.address), (el) => el.child(this.button(t, `peek-${b.name}`, "看大脑", () => run("terminal.peek", { terminal: b.brain.address }))))
        .child(
          b.enabled === false
            ? this.button(t, `on-${b.name}`, "启用", (_e, cx) => this.act(cx, "启动中", ["start", b.name]))
            : this.button(t, `off-${b.name}`, "停用", (_e, cx) => this.act(cx, "停用中", ["stop", b.name])),
        ),
    );
    return v_flex().pl(22).pr(4).pb(8).children(rows);
  }

  // 在 bot 自己的空间里开一个标签页看报告，不去拆用户正在用的窗格。
  openFile(b, rel) {
    const props = { file: `${this.root}/${b.name}/${rel}`, title: `${b.title} · ${rel}` };
    const name = rel.split("/").pop().replace(/\.md$/, "").slice(0, 24);
    if (b.space) run("tab.new", { space: b.space, name, mod: "bots", props });
    else run("pane.split", { direction: "right", mod: "bots", props });
  }

  row(t, b) {
    const s = this.statusOf(b);
    const open = this.open.has(b.name);
    const stale = b.updatedMs && Date.now() - b.updatedMs > 3 * 60000;
    const sub = stale ? `守护进程 ${ago(b.updatedMs)} 后没更新` : b.backoffUntil ? "反复退出，暂停中" : b.now || WORD[s];
    return v_flex()
      .child(
        h_flex()
          .id(`bot-${b.name}`)
          .px(8)
          .py(6)
          .gap(9)
          .rounded(8)
          .items_start()
          .cursor_pointer()
          .hover((st) => st.bg(t.hover))
          .on_click((_e, cx) => {
            if (b.space) run("space.select", { id: b.space });
            open ? this.open.delete(b.name) : this.open.add(b.name);
            cx.notify();
          })
          .child(div().w(18).flex_none().text_size(14).text_center().child(b.avatar || "🤖"))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().flex_1().min_w(0).truncate().text_color(s === "off" ? t.muted : t.foreground).child(b.title))
                  .when(b.approvals?.length > 0, (el) => el.child(this.badge(t, b.approvals.length, t.blocked)))
                  .when(b.unread > 0, (el) => el.child(this.badge(t, b.unread, t.accent)))
                  .when(b.workers?.length > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(`⚙${b.workers.length}`)))
                  .child(this.dot(t, s)),
              )
              .child(div().truncate().text_size(11.5).text_color(stale || s === "blocked" ? t.blocked : t.dim).child(sub)),
          ),
      )
      .when(open, (el) => el.child(this.details(t, b)));
  }

  render(cx) {
    const t = theme();
    if (this.mode === "compose") return this.renderCompose(t);
    if (this.mode === "viewer") return this.renderViewer(t);
    const list = [...this.bots].sort((a, b) => (RANK[this.statusOf(b)] ?? 0) - (RANK[this.statusOf(a)] ?? 0) || a.name.localeCompare(b.name));
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .child(
        h_flex()
          .px(16)
          .h(41)
          .pt(14)
          .pb(5)
          .flex_none()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Bots"))
          .when(Boolean(this.busy), (el) => el.child(div().text_size(11).text_color(t.dim).child(this.busy))),
      )
      .when(Boolean(this.error), (el) => el.child(div().id("bots-err").mx(12).mb(6).p(6).rounded(6).bg(t.raised).text_size(11.5).text_color(t.blocked).cursor_pointer().on_click((_e, cx) => { this.error = null; cx.notify(); }).child(this.error)))
      .when(list.length === 0, (el) => el.child(div().px(16).text_size(12).text_color(t.dim).child("还没有 bot。在终端里：bot new <名字>，再 bot start <名字>。")))
      .child(v_flex().id("bots-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(list.map((b) => this.row(t, b))));
  }

  // ---------------- 留言对话框 ----------------

  initCompose(p, cx) {
    this.text = "";
    this.input = InputState.new({ value: "", placeholder: `给 ${p.title ?? p.compose} 留言，回车发送` });
    this.input.on("change", (_e, cx) => {
      this.text = this.input.value();
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.sendMessage(cx));
    this.input.focus();
    cx.timer.after(400, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  async sendMessage(cx) {
    const p = props();
    const text = this.text.trim();
    if (!text) return;
    const cli = await loadCli(this.root);
    if (!cli) {
      this.sendError = "找不到 bot 命令行，先跑 bot install。";
      return cx.notify();
    }
    const r = await exec(cli[0], [cli[1], "send", p.compose, text], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code) {
      this.sendError = (r.stderr || r.stdout).trim();
      return cx.notify();
    }
    closeOverlay(p.overlay);
  }

  renderCompose(t) {
    const p = props() ?? {};
    return v_flex()
      .id("bots-compose")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(div().text_size(13).font_medium().child(`给「${p.title ?? p.compose}」留言`))
      .child(div().text_size(11.5).text_color(t.dim).child("进它的收件箱，它闲下来就会处理（一般 20 秒内）。想当面聊就点“看大脑”直接在终端里打字。"))
      .child(Input.new(this.input).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground))
      .when(Boolean(this.sendError), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.sendError)))
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .child(this.button(t, "c-cancel", "取消", () => closeOverlay(p.overlay)))
          .child(this.button(t, "c-send", "发送", (_e, cx) => this.sendMessage(cx), { primary: true })),
      );
  }

  // ---------------- 报告查看 ----------------

  initViewer(p, cx) {
    this.md = "读取中…";
    if (checking()) return;
    const load = async (cx) => {
      this.md = (await readTextFile(p.file).catch(() => null)) ?? `读不到 ${p.file}`;
      cx.notify();
    };
    cx.spawn(load);
    cx.timer.every(15000, (cx) => cx.spawn(load)); // 待批的状态会变
  }

  renderViewer(t) {
    const p = props() ?? {};
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .child(h_flex().px(14).h(32).flex_none().items_center().border_b(1).border_color(t.border).text_size(11.5).text_color(t.dim).child(div().truncate().child(p.title ?? p.file)))
      .child(div().id("bots-md").flex_1().min_h(0).px(18).py(12).overflow_y_scrollbar().child(TextView.markdown("bots-md-text", this.md).selectable(true)));
  }
}
