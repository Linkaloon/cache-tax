# Plan: idle handoff in place of idle compaction (2.3.0-jl.2)
_Round 4 revision by Claude, 2026-10-22, after Codex rounds 1 to 4_

## Goal
Jeremy turned Claude Code's idle compaction off (`"idleCompaction": false` in `~/.claude/settings.json`). Idle compaction summarised a 200K+ token conversation left idle about 54 minutes. He wants the mod to do something better at that moment: with **no keepwarm window armed**, after **50 idle minutes** on a **warm** cache, in a conversation whose **live context is at least 200,000 tokens**, run `/handoff keepwarm` once, so a handover file exists before the cache goes cold. The window-end handoff (2.3.0-jl.1) keeps its behaviour. The idle handoff reuses its dispatch, turn tracking, loop suppression and file check, with its own ownership record and eligibility checks.

## Approach (all in hooks/register.ts unless stated)

### 1. Constants and state
- `IDLE_HANDOFF_MS = 50 * MIN`, `IDLE_HANDOFF_TOKENS = 200000`, store key `KEY_IDLE = 'idleHandoff'` (global like `always` and `guard`; absent means on, `false` means off).
- State gains:
  - `idleHandoff: boolean` (default true, loaded at `session.start`), and `idleRev: number`, incremented synchronously by every idle-switch command.
  - `ctxLive: boolean`: true only when `s.ctx` came from `$.session.usage().context.tokens` (the engine's live figure), false when it came from the summed-usage fallback, resume fields, `/clear` or compaction.
  - `turnSeen: boolean`: a main turn has completed in this process since start, `/clear` or compaction. Resume-seeded state never qualifies by itself.
  - `idleDone: boolean`: the current idle stretch already had its handoff.
  - `inTurn: boolean`: a main-loop turn is between `turn.start` and `turn.complete`.
  - `idle: IdleSched | null`, where `IdleSched = { gen, from, windows, offs, idleRev, at }`, immutable once created, and `idleGen: number` (counter). This record owns the idle timer. It is separate from `s.pending`/`handoffAt`, which stay owned by the window and its window-end handoff, so idle changes never touch a window schedule and vice versa.
- `Handoff` gains `kind: 'window' | 'idle'` and, for idle, the `IdleSched` it was dispatched from. It is used by the gate, not just logs.

### 2. Ownership lifecycle
`s.idle` is the single idle owner, `IdleSched = { gen, from, windows, offs, idleRev, at, state, timer }`. `gen/from/windows/offs/idleRev/at` never change. `state` moves only forward:

**scheduled** (timer set) → **preparing** (timer fired, `handoff()` awaiting command list, cwd, listing, clock) → **queued** (`$.command.run` sent; the `Handoff` record exists with `kind: 'idle'` and `idle: sched`) → **admitted** → **running** → **released**.

- **Release.** `s.idle = null` happens only in these places, and only `if (s.idle === sched)`:
  1. the handoff record's `release()` (turn complete, gate refusal, downstream drop, `command.run` rejection);
  2. a failed check in `fireIdle`/`handoff()` before dispatch;
  3. explicit invalidation (below);
  4. `reconcileIdle` replacing a **scheduled** owner.
- **`reconcileIdle` never touches** a `preparing`, `queued`, `admitted` or `running` owner. While one exists, it returns immediately.
- **Explicit invalidation**, triggered by `/keepwarm off`, idle switch off, `/clear`, compaction or a window opening (`startWindow`):
  - a `scheduled` owner has its timer cancelled and is released;
  - a `preparing` owner is released, and `handoff()`'s post-await check fails because `s.idle !== sched`;
  - a `queued` owner has its record marked `cancelled` through `cancelQueued` (gate refuses later, existing behaviour), and `s.idle` stays until that record is released;
  - `admitted` and `running` owners are left alone, as jl.1 does for the window kind.
- **The `queued` start-deadline timer** (3 minutes) behaves as in jl.1 (marks `cancelled`, retains the record, so automatic handoffs of both kinds stop until restart).

### 3. One eligibility function
`idleBlock(s, now, sched?)` returns `null` (eligible) or a short reason string. It is the single source for scheduling, the timer callback, the post-await dispatch check, admission and the `/cache-tax` card. Reasons, in order:

- **Settings and windows:**
  - `off`
  - `always is on`
  - `a keepwarm window is armed`
  - `a window is ending` (`s.ending`, see 4)
  - `a window-end handoff is pending` (`s.handoffAt`)
- **Another handoff holds the slot:**
  - `a handoff is queued|admitted|running`
  - `automatic handoffs are off after a stalled handoff`
  - Both are skipped only when `sched` is supplied, `s.handoff.kind === 'idle'` and `s.handoff.idle === sched`: the owner's own record. A window-kind record, or any record when no `sched` is given, always blocks.
- **Session state:**
  - `waiting for a turn in this session` (`!turnSeen`)
  - `compacted`
  - `a turn is in progress` (`inTurn`, which stays true through completion bookkeeping; see 6)
  - `done this stretch` (`idleDone`)
- **Context:**
  - `context size unknown` (`!ctxLive`)
  - `context under 200k`
- **Too late:** `too close to the cache going cold`, when `now >= s.lastRequestAt + TTL_MS - MIN_PING_MS`. This is the dispatch and admission cutoff: 59 minutes after the last request. It also covers a host that slept past the slot.
- **When `sched` is given:**
  - `superseded` (`s.idle !== sched`)
  - `a request came in` (`s.lastRequestAt !== sched.from`)
  - `a window opened` (`s.windows !== sched.windows`)
  - `keepwarm off` (`s.offs !== sched.offs`)
  - `switch changed` (`s.idleRev !== sched.idleRev`)

### 4. Scheduling: `reconcileIdle($, s)`
**Where it runs.** Called in exactly three places:
- at the end of main `turn.complete`, after all bookkeeping;
- at the end of `session.compact` and of the `/clear` path, both of which only cancel because `turnSeen` is false;
- by the idle switch command after its write.

It is never called from `arm()`, `stop()` or `startWindow`. A window opening releases a scheduled idle owner directly (2). `endWindow` sets `s.ending = true` synchronously before its first await and clears it when it has either set `handoffAt` or decided not to. It then calls `reconcileIdle` only if it decided not to. So nothing idle can be scheduled or dispatched while a window-end decision is in flight.

**Order, with no await between the post-await recheck and the assignment:**
1. Return if `s.idle` exists and is not `scheduled`.
2. Capture `prev = s.idle` and `gen = ++s.idleGen` before reading the clock.
3. Read the clock.
4. Return without changing anything unless all of these still hold:
   - `s.idleGen === gen`, so no later reconciliation started;
   - `s.idle === prev`, so the owner is unchanged;
   - `s.idle` is either null or still `scheduled`, so the timer has not moved it to `preparing`.
5. Evaluate `idleBlock(s, now)`.
6. Release `prev` if it is `scheduled`.
7. If eligible and `at = s.lastRequestAt + IDLE_HANDOFF_MS` is before the cutoff, set `s.idle = { gen, from, windows, offs, idleRev, at, state: 'scheduled', timer: $.clock.after(max(1000, at - now), () => fireIdle($, s, sched)) }`.

### 5. Firing and dispatch
**`fireIdle($, s, sched)`:**
1. Return if `s.idle !== sched` or `sched.state !== 'scheduled'`.
2. Set `state = 'preparing'`. Do not release.
3. Read the clock, then check `idleBlock(s, now, sched)`. On a block, release the owner (`s.idle = null` if still `sched`) and return. The next real turn reschedules it.
4. Otherwise call `handoff($, s, { kind: 'idle', idle: sched })`.

**`handoff()`** is refactored to take its ownership from the caller. For the window kind, the caller is `endWindow`, which passes the values it captured, `from` and its own `offs` and `windows`. Window behaviour is otherwise unchanged; in particular, no `inTurn` check is added for it.

After its awaits, `handoff()` re-checks with no await before dispatch:
- **window kind:** the existing `stillDue` plus `offs`.
- **idle kind:** `idleBlock(s, now, sched) === null` and `sched.state === 'preparing'`.

Then it creates the `Handoff` record (`kind`, `idle: sched`), sets `sched.state = 'queued'`, and runs the command. On any failure before dispatch, it releases the idle owner.

**Admission.** `admit()` keeps all existing checks. For an idle record, it also requires `idleBlock(s, now, h.idle) === null`, then sets `h.idle.state = 'admitted'`. The handoff's own `turn.start` fires after admission (jl.1 smoke test order), so `inTurn` at admission means another main turn is running, and the handoff is refused. `turn.start` claiming the record sets `state = 'running'`.

### 6. Completion, once per stretch, and inTurn
- **Main `turn.start`** (no `agentId`) sets `s.inTurn = true`.
- **Main `turn.complete`** leaves `inTurn` true through all of its existing awaits (clock, store, window cleanup, live usage, preference read). That makes every reconciliation during them a no-op.
- **At the very end of `turn.complete`**, in this order:
  1. Set `s.turnSeen = true`.
  2. Set `idleDone`:
     - `true` for the claimed handoff turn;
     - `false` for any other main turn with `e.usage`, but only if `s.offs` equals the `offs` that turn captured (the existing `s.turnOffs ?? s.offs` at the start of completion, set from the turn's first step). An off during the turn wins, as it already does for windows;
     - unchanged for a turn without usage.
  3. Set `s.inTurn = false`.
  4. Run the existing final `await arm($, s)`.
  5. Call `reconcileIdle`.
- **`/keepwarm off`** sets `s.idleDone = true` and invalidates the idle owner (2). The current stretch gets no idle handoff after an explicit off; the next real turn clears it.
- **`/clear`** resets `inTurn`, `turnSeen`, `idleDone` and `ctxLive`, and invalidates the owner.
- **Compaction** resets `turnSeen` and `ctxLive`, and invalidates the owner.

### 7. Context size
- In `turn.complete`, set `s.ctxLive = Boolean(live && live > 0)` alongside the existing `s.ctx` assignment.
- `seedFromResume` sets `ctxLive = false`.
- The summed fallback never qualifies.

### 8. Switch
- `/keepwarm idle-handoff on|off` (also `idle on|off`) does this synchronously, before any await:
  1. `s.idleRev++`;
  2. sets `s.idleHandoff`;
  3. on off, invalidates the idle owner (2).
- It never touches a window, the window-end handoff, or a window-kind record.
- **One recoverable queue for every preference read and write.** `idleOp(fn)` runs `const p = s.idleQ.then(fn); s.idleQ = p.catch(() => {}); return p`. A failed operation never blocks later ones, and the caller still sees its rejection.
- **The switch.** Its synchronous part (above) runs first. Then it captures `want = s.idleHandoff` and enqueues `() => want ? store.delete(KEY_IDLE) : store.set(KEY_IDLE, false)`. Writes run in enqueue order, so the last command issued is the last value stored. It awaits that write.
  - On failure it replies `idle handoff <on|off> for this session, but saving it failed: <error>` and keeps the local value.
  - Either way it then calls `reconcileIdle`.
- **Main `turn.complete` reads through the same queue** during its bookkeeping: `const rev = s.idleRev; await idleOp(async () => { const v = await store.get(KEY_IDLE); if (s.idleRev === rev) s.idleHandoff = v !== false })`. The revision is captured before enqueueing.
  - Any write enqueued before the read finishes before it.
  - A switch issued at any point after the read was enqueued, whether while it waits in the queue or while it runs, bumps `idleRev`. The read's result is then discarded.
  - A read failure keeps the local value.
  - Another session's switch takes effect here from this session's next turn.

### 9. Status and card
- `statusText` keeps `stopped` first, and its icon logic is unchanged.
- Window-end handoff text is unchanged.
- When `s.idle` is `scheduled`, append ` · idle handoff at HH:MM` to whatever the row says. A retained owner in any other state shows its phase instead: ` · idle handoff preparing|queued|running`, or ` · idle handoff cancelled, waiting for its refusal`. The appointment time is never shown once it has passed. When the row would otherwise be empty (no window), the row text is `idle handoff at HH:MM`.
- The `/cache-tax` card gains one line, from `idleBlock`:
  - `idle handoff  on, due HH:MM`;
  - `on, not due: <reason>`;
  - `off (/keepwarm idle-handoff on)`.
- `/keepwarm` help text and `argumentHint` add `idle-handoff on|off`.
- The dispatch path logs `idle handoff: running /handoff keepwarm (context <n>k, idle 50m)`.
- Gate refusals name the kind: `/handoff keepwarm (idle) refused: <reason>`. The report lines are unchanged.

### 10. Version and docs
- `.claude-plugin/plugin.json` and `marketplace.json` go to `2.3.0-jl.2`.
- README gets an "Idle handoff" paragraph covering:
  - the trigger, the switch and the `/cache-tax` reason line;
  - the settings note: `"idleCompaction": false` is required. With it on, Claude Code compacts at about 54 minutes, and compaction cancels a scheduled, preparing or queued idle handoff, but one already admitted or running at minute 50 continues alongside, as with the jl.1 window kind;
  - cost: one unattended turn per idle stretch, after which the cache goes cold, so a comeback pays a rewrite unless you start fresh from the handover.
- The "Reads/Runs/Persists" disclosure block gets the new store key and the new trigger.
- This plan and its review log stay in `docs/jl/`.

### 11. Tests (tests/register.test.ts, `world` harness, barrier gates where named)
**Fires**
1. Once at 50 minutes after a 200k turn with no window, with `handoff` listed and live context.

**Never fires**
2. Context under 200k.
3. Summed-fallback context of 250k with no live figure.
4. Switch off.
5. `always` on.
6. `handoff` not listed.
7. After compaction.
8. Cold cache (the host slept past the TTL).
9. Resume-seeded state with no turn in the process.
10. While a window is armed: only the window ping path runs.

**Long turn**
11. Fires nothing, the timer callback count stays at most 1, and the turn's completion re-arms.

**Prompts and stretches**
12. A prompt at minute 49 cancels; the new turn re-arms from its own time.
13. The handoff turn's completion schedules nothing, and the next real turn re-enables.

**Switch and store**
14. `/keepwarm idle-handoff off` cancels a pending idle timer and a queued idle handoff, but leaves a pending window-end handoff and its time untouched.
15. Turning it on while a window-end handoff is pending leaves that handoff's slot untouched.
16. A stale store read delivered after a local off does not re-enable it (storeGate barrier).
17. The switch persists across `session.start`.

**Stale timers and dispatch races**
18. A stale idle callback after a newer schedule is a no-op and does not clear the newer `s.idle`.
19. `/keepwarm off` during `handoff()`'s awaits refuses the idle dispatch.
20. The idle switch turned off between dispatch and admission makes the gate refuse.
21. A main turn starting between dispatch and admission makes the gate refuse.
22. Two `reconcileIdle` calls racing across the clock await leave exactly one timer.

**Window paths still work**
23. A window that stops with a reason, followed by a turn, schedules the idle handoff.
24. A window that ends warm still runs the window-end handoff, with its row text unchanged.

**Display**
25. Status row and card text for each `idleBlock` reason that can be reached.

**Lifecycle (Codex round 2)**
26. A successful dispatch: the owner moves scheduled → preparing → queued → admitted → running → released, and a `reconcileIdle` call during each of preparing and queued leaves the owner and its gate passing.
27. `/keepwarm off` after minute 50 with the cache warm schedules nothing in that stretch, and the next real turn re-enables.
28. A window-end handoff blocked on a gated `command.list` leaves no idle schedule or dispatch while `ending`.
29. Completion bookkeeping with a gated `session.usage`: a reconciliation from inside it schedules nothing, and one schedule exists after completion.
30. A delayed off write followed by on: the final persisted value is on (absent key), and the next `session.start` reads on.
31. A callback that wakes after the 59-minute cutoff (host slept) does not dispatch, and a handoff submission arriving after the cutoff is refused.

**Round 3 races**
32. A reconciliation awaiting the clock while the timer moves the owner to `preparing`: the reconciliation changes nothing, and dispatch proceeds.
33. An off write held on a gate while a completion reads the preference: the read runs after the write, and local state stays off. When the write finishes, nothing is scheduled.
34. `/keepwarm off` during a turn's completion bookkeeping, where the turn has usage: `idleDone` stays true and nothing is scheduled.
35. A window-kind record, live or retained cancelled, blocks scheduling, and the card names it.
36. A failed store write, followed by a second switch: the second write runs, and the first command's reply names the failure.

**Round 4 races**
37. An on write held on a gate, then a completion read enqueued behind it, then an idle off: local and persisted state both end off, and nothing is scheduled.
38. The row and card for each owner state: an appointment only while `scheduled`; the phase or cancellation otherwise.

All 165 existing tests stay green.

### 12. Delivery
1. Work in worktree `~/code/cache-tax-next` (branch `jl-next` from `jl`), per the README runbook.
2. Run `claude plugin validate .` and `claude plugin test .`, then commit.
3. In `~/code/cache-tax`, tag `jl-before-2026-10-22`, then `git reset --hard jl-next`.
4. Run `claude plugin marketplace update jl-mods` and `claude plugin update cache-tax@jl-mods`.
5. Confirm the installed copy is the new one: `~/.claude/plugins/cache/jl-mods/cache-tax/2.3.0-jl.2/` exists, and its `hooks/register.ts` matches `jl-next`, checked with `diff`.
6. Run `/reload-plugins` or restart sessions. In a fresh session, `/cache-tax` shows the `idle handoff` line.
7. Only then remove the worktree and branch. If anything breaks, run `git reset --hard jl-before-2026-10-22` and update again.

### 13. Smoke test before relying on it
- In a scratch folder with `CLAUDE_CODE_IDLE...` untouched and `idleCompaction` false, check that `/cache-tax` shows the idle line and its reason.
- The 50-minute and 200k values are constants. For the smoke test only, a temporary local patch (not committed) sets them to 2 minutes and 1k, to confirm one handoff, the "appeared" line and no second handoff. The patch is then reverted and the tests re-run.

## Key decisions & tradeoffs
- **Mod timer, not a hook on idle compaction.** The mod API has `session.compact` after the fact and no pre-compaction veto. Disabling idle compaction in settings and running our own timer is the only clean substitution.
- **50 minutes**, the keepwarm ping slot: the last cheap moment, with 10 minutes of margin before the 1-hour TTL.
- **200k floor on live context only**, matching idle compaction's default. An unknown size never qualifies.
- **A separate idle schedule record**, so idle switching and scheduling can never disturb window timers or the window-end handoff (Codex round 1, points 2 and 7).
- **One eligibility function** for scheduling, firing, dispatch, admission and display (Codex round 1, points 3, 4 and 10).
- **An explicit owner lifecycle** (scheduled → preparing → queued → admitted → running → released), so a dispatched handoff is never invalidated by its own reconciliation (Codex round 2, points 1 and 2).
- **Explicit `/keepwarm off` suppresses the idle handoff for the rest of that stretch** (Codex round 2, point 3).
- **No idle handoff until a turn completes in this process.** This drops the untested resume path (Codex round 1, point 9).
- **Default on, global switch**, guarded against stale reads by a revision counter (Codex round 1, point 6).
- **Once per stretch via `idleDone`**, because the handoff turn itself moves `lastRequestAt`.

## Risks / open questions
- If a host never fires `turn.complete` for a started main turn, `inTurn` stays true and idle handoffs stop until the next completion. This fails safe.
- A background task notification after the handoff counts as a real turn and re-enables a further idle handoff 50 minutes later. Accepted: that stretch has new content.
- The engine API is early access. The jl.1 smoke-tested ordering is assumed to hold on 2.1.309, and step 13 re-checks it.

## Out of scope
- Changes to the window-end handoff's behaviour, the /handoff skill, or upstream PRs.
- Re-enabling or tuning Claude Code's idle compaction.
- Handoffs for sessions under 200k tokens of live context.
