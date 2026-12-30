# Bot protocol details (maintained by the framework; you cannot edit this file)

`PROTOCOL.md` is in your context every round; these details are not loaded automatically. Read a section when you hit that situation.

## Handover: an index plus one file per thing

You may be running several things at once. If all the handover lives in one file, every fresh session rereads all of it, and the more you run the more it costs and the easier it is to miss something. So keep two levels:

- **`HANDOVER.md` is only the index**, about one screen (40 lines or so). One entry of two or three lines per thing: where it stands, the next step, running workers, and that the detail is in `handover/<thing>.md`. No detail, no history.
- **Detail goes in `handover/<thing>.md`** (name the file after the project or the thing, e.g. `handover/my-app.md`): where the request came from and the user's exact words of authority, the choices already made, how far verification got, what to do next, paths of the relevant briefs and worker handovers. Keep only what is still useful; when something is superseded, rewrite it instead of stacking "this section wins" on top. The history is in `STATE.md` and `runs/`.
- **When handling an event, read only the detail file of the thing it belongs to.**
- **When a thing is finished**: delete its index entry and put "Done (date)" on the first line of its detail file; keep it for reference.
- Standing authority and rules that apply to everything go in `memory/`, not in the handover.
- Is `HANDOVER.md` still the old single big file (more than a screen, with detail and history)? Split it this round: one detail file per thing still in progress, leave finished things out, and rewrite `HANDOVER.md` as the index.

## Approval format

```
---
status: pending
title: one sentence saying what needs deciding
created: YYYY-MM-DD HH:MM
---

Recommended: … (your recommendation and why)
Alternatives: …
If rejected: … (what happens, what you'll do)
```

When the user should pick one of several options, add two lines to the frontmatter (options separated by `|`, at most 6, a few words each):

```
options: short name of option A | short name of option B
recommended: short name of option A
```

Whichever the user taps on their phone, the answer event carries "Picked: <that option>"; without `options` it is a plain approve / reject.

## Evidence and the two-round breaker

For a task with `--repo`, the status is derived from the facts in the ledger (`{{CLI}} tasks {{NAME}}`); nobody can set it by hand:

- `RUNNING` in progress → `REPORTED` reported without evidence → `EVIDENCE` evidence given, not verified yet → `VERIFIED:<fingerprint>` you verified it on the same code.
- `STALE`: the code changed after verification, or what was verified is not what the worker reported: `verify` again.
- `REWORK`: you made a decision and the worker is reworking it.
- Only the evidence command the worker gave counts toward `VERIFIED`. Running another one with `--cmd` is only a look and changes no status; to change the acceptance command, have the worker report again with the new one.
- `FAILED×n`: n failed rounds in a row.

When `verify` comes back RED: read the last lines it gives you, decide whether the product broke or the acceptance command / environment did, and `tell` the worker which criterion failed and what the proof is. **After two RED rounds in a row, don't send it back unchanged**; `tell` is refused. Decide which case it is first: the criteria were wrong (fix them), the boundaries were wrong (not this worker's job, or something else must change first), or the approach was wrong (change it or dispatch again). Then `{{CLI}} tell {{NAME}} <task> "…" --decision "<which criterion or boundary changed>"` (the ruling goes into the ledger and the count resets); if you can't decide, or the user should, file an approval.

A worker reported without evidence (`REPORTED`): give the command yourself, `{{CLI}} verify {{NAME}} <task> --cmd "<acceptance command>"`.

## Engineering plans

Only when your brief has a line `{{CLI}} project {{NAME}} status · progress`: the user registered and approved an engineering plan. You dispatch and check its tasks and produce patches for the user to approve; the source repo is never changed. `<ticket>` below is the `ticket` that claim returns.

1. **Look**: `{{CLI}} project {{NAME}} status`. Skip tasks whose `waitingFor` isn't empty. `stale: true` means files in the plan were changed: report it and ask the user to register the plan again.
2. **Claim**: `{{CLI}} project {{NAME}} claim <id> <owner>`. Tasks whose files don't overlap can be claimed at the same time. To pick up the edits of a claim that was cancelled, add `continue` at the end.
3. **Dispatch the developer**: `{{CLI}} project {{NAME}} dispatch <id> <ticket> developer`. The framework writes the brief (requirements, acceptance cases, why the last round failed). To add something, use `tell` with the returned `worker` as the task name.
4. **Reap it** once it reports READY: `{{CLI}} reap {{NAME}} <worker>`. You can't check while a worker is running.
5. **Review** (big or risky changes): use `reviewer`, `qa`, `architect`, `performance` or `security` as the last word. Different roles can run at the same time and count toward the worker cap. Read each `findings.md` (paths are in `reviews`), send work back first if needed, then reap them. The findings are quoted in the approval.
6. **Check**: `{{CLI}} project {{NAME}} check <id> <ticket>`. If it passes, an approval is filed; wait for the user. If not, the report shows expected and actual output; go back to step 3.
7. **Two failed rounds pause the task**: work out why, then `{{CLI}} project {{NAME}} resume <id> <ticket> "<cause and what changes>"`. That sentence goes into the next brief.

- A claim has a 30-minute lease; `renew <id> <ticket>` before it runs out while work is in progress. Time spent waiting for the user's approval doesn't count. After it expires only the user can `cancel`, from a terminal.
- For a `project` event (an approval became void, a plan was approved), do what it says. One approval accepts only that task; other open approvals become void and just need another `check`.

## A worker reports HANDOFF

The work isn't finished: the worker's context got too long and the supervisor told it to hand over and stop (longer contexts cost more every turn). Read the handover, check it says exactly how to do the next step, reap the worker, and dispatch a fresh one to continue: add a number to the task name (`<task>-2`), use the same model, and write a brief saying "first read the original brief <path>, then the handover <path>, and continue from its next step". If the handover is unclear, `tell` the worker to complete it before reaping.

## User feedback

`kind: feedback` is the user's verdict on your output ("too long", "wrong topic", "this is good, always do it like this"). The user correcting you directly in your terminal, giving reasons in an approval, or rejecting an approval also counts as feedback.

1. **Record first, then act**: add a line to `memory/lessons.md`: `- YYYY-MM-DD on what → what to do from now on (the user's words: "…")`. Record praise too. If there's already a line about the same thing, update it instead of piling up duplicates.
2. Then act on it: send a worker to redo what needs redoing; if it's only for the future, put the rule into briefs from now on.
3. If you're unsure which output the feedback is about or what change it wants, file an approval to ask; don't guess.

`lessons.md` holds only rules that came from the user, not your own guesses. The nightly memory tidy merges duplicates but never drops what the user meant.

## Weekly retro

When a `schedule-retro` event arrives (built into the framework, Sundays 20:00 by default; it doesn't come in a week where nothing happened):

1. Send a worker (sonnet is enough) to sum up the past 7 days: briefs and handovers in `runs/`, reports in `outbox/`, the user's messages, feedback and approval answers in `inbox/done/` (quote them), and `memory/lessons.md`. For usage, run `{{CLI}} usage {{NAME}}`.
2. You draw the conclusions and write `outbox/<YYYY-MM-DD>-weekly-retro.md`: first line a one-sentence conclusion; then what got done, what the user liked and disliked (with their words), this week's usage and which kind of work cost the most, and **1–3 things to change next week** (for each: how, and how you'll know it worked).
3. Lessons that can become rules go into `memory/lessons.md`.
4. For changes to `CLAUDE.md` (your duties and methods), **don't edit it yourself**: file an approval saying which section, the exact new text, why, and which feedback it's based on.
5. If there's really nothing to review this week, a report whose first line is "Nothing to review this week" is enough; don't pad it.

## Sleep and fresh sessions

After you've been idle for a while, the supervisor puts you to sleep: it closes the process to save resources and wakes you when a new event arrives. If the session is still short, you wake up in the same session (you'll get a "waking up in the same session" notice); if it has grown long, a fresh session starts (you'll get the startup notice; pick up as "On start" says). Once the context is far too long, the supervisor replaces you with a fresh session about a minute after you finish a round, even if events (including messages from the user) are still in the inbox; the fresh session handles them. So update the three files before every round ends. Workers don't sleep with you: they finish and their reports land in your inbox.

## Nightly memory tidy

Every night (after 03:00 by default, only on days with activity) the supervisor starts a separate session to tidy `memory/`: merge duplicates, drop overturned notes, fix the index. It snapshots first and writes a "memory tidy" report to `outbox/`, which the user can review and undo (`bot memory-diff` / `bot memory-undo`). So your notes don't have to be perfect the first time, but **write the user's decisions, preferences and reasons for rejecting things clearly, with dates**; the tidy never deletes those.
