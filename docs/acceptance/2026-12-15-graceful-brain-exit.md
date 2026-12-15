# Acceptance: end the brain gracefully so Remote Control does not leave ghost sessions (2026-12-15)

Source: the user saw two entries for the same bot in the Claude app; one works, the other says it cannot reach the computer. The stale one never goes away, and it only happens on some rotations.

Cause (from the code): when a brain is rotated, put to sleep or restarted, the supervisor runs `hc kill` (hang-up, then escalate) and `hc rm` straight away. Claude Code may not finish de-registering its Remote Control session before it is killed, so the app keeps a session that can never reconnect. Whether it finishes is a race, which is why it looks random.

Fix: ask the brain to quit first (`/exit`), wait a short while for the terminal to finish, and only then kill and remove it.

| ID | Scenario | What happens | Must see |
|---|---|---|---|
| A1 | The user's report: a bot rotates to a fresh session | Rotation (context too big / ran too long) on a bot with `brain.remote: true` | The old session disappears from the Claude app's list; only the new one is there |
| A2 | A bot goes to sleep and later wakes | Idle sleep, then a new event wakes it | No stale entry left in the app after the sleep |
| A3 | `bot restart <bot>` while idle | Manual restart | Same as A1 |
| A4 | Unexpected path: the brain does not quit in time (hung, or `/exit` not accepted) | Brain ignores `/exit` | Supervisor still kills and removes it within the timeout; the new brain starts as before; other bots' ticks are not held up by more than the timeout |
| A5 | Unexpected path: the brain is already gone when we try to stop it | Terminal finished or removed between ls and stop | No error, no crash back-off, state log unchanged in meaning |
| A6 | Bots without Remote Control | Same rotation / sleep on a bot with `remote` off | Behaviour the same as before (it also exits cleanly) |

Platform: macOS, Herdr + hc, Claude Code (nvm build). A1-A3 need a person to look at the Claude app on the phone.

Out of scope: sessions that crash on their own (no chance to de-register), entries already left in the app (delete them by hand), the machine sleeping or losing network at the moment of exit.
