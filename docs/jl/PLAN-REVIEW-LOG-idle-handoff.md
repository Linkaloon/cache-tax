# Plan Review Log: idle handoff (2.3.0-jl.2)
Started 2026-10-22. MAX_ROUNDS=5. Reviewer: Codex (model gpt-6.1-sol from ~/.codex/config.toml), read-only.

## Round 1 - Codex

The plan has material problems at timer ownership, admission, and window interaction boundaries. No files were modified.

1. **A long turn creates a one-second polling loop.** Step 4 calls `arm()` when `inTurn` is true, but `scheduleIdle()` does not exclude `inTurn`. Once the 50-minute slot passes, it repeatedly schedules `max(1000, overdue)` until completion or cache expiry.
   **Fix:** Exclude active turns from idle scheduling and let `turn.complete` re-arm.

2. **Toggling idle handoff cancels the existing window-end handoff.** Step 8 unconditionally calls `arm()`. [Current `arm()`](/Users/jlink/code/cache-tax-next/hooks/register.ts:291) first disarms the pending handoff, then sees `deadline === 0`. With idle off, the window handoff disappears; with idle on, its custom ping slot can become a 50-minute idle slot.
   **Fix:** Make idle preference changes reconcile only idle-owned schedules, preserving pending window handoffs.

3. **The execution-time gate lacks the new safety checks.** Step 4 adds `inTurn`, `idleHandoff`, and `always` checks before dispatch, but leaves [`admit()`](/Users/jlink/code/cache-tax-next/hooks/register.ts:476) unchanged. Between dispatch and admission, another main turn can start without a request, or a shared preference refresh can disable idle handoff. Existing admission checks still pass.
   **Fix:** Store functional `kind` metadata and recheck idle eligibility, including `!inTurn`, at admission before setting `admitted`.

4. **The idle timer has no cancellation ownership.** Capturing `windows` protects against window creation, but not `/keepwarm off`, preference changes, or replacement timers. An already-delivered callback can clear a newer `pending`; if it enters `handoff()` after an off, [`handoff()` captures the new `offs`](/Users/jlink/code/cache-tax-next/hooks/register.ts:424) and treats that cancellation as its baseline.
   **Fix:** Capture a schedule generation and `offs` when scheduling, reject stale callbacks before clearing state, and carry ownership through dispatch awaits.

5. **Scheduling introduces an unspecified await race.** `scheduleIdle()` needs `now`, but the current no-window branch usually performs no clock read. If eligibility is checked before awaiting `clock.now()`, a window or off can intervene and the resumed scheduler can overwrite its timer.
   **Fix:** Read the clock first, then revalidate generation and all eligibility conditions immediately before assigning the timer.

6. **A stale store read can undo a local off.** Step 8 adds a shared preference read at completion. The [test harness explicitly permits stale reads](/Users/jlink/code/cache-tax-next/tests/register.test.ts:43): capture “on”, suspend delivery, execute local `idle-handoff off`, then deliver “on”. Without an ownership check, completion restores the preference and schedules again.
   **Fix:** Guard preference reads with a local revision incremented synchronously by each idle preference command, and add a barrier test.

7. **The new guard changes window-end behaviour despite the stated scope.** Adding `!inTurn` to shared `handoff()` makes a window handoff disappear when its slot occurs during a long turn. Its timer and status have already been cleared, and no window-specific retry remains.
   **Fix:** Scope the active-turn change to idle handoffs, or explicitly design and test deferred window handoffs.

8. **The 200k threshold is not necessarily live context.** [`turn.complete`](/Users/jlink/code/cache-tax-next/hooks/register.ts:851) falls back to summed turn usage when live context is unavailable. Ten requests over a 25k context can therefore qualify as 250k, contradicting “no handoff under 200k”.
   **Fix:** Track whether context size is authoritative and require an authoritative value for automatic idle handoff.

9. **Resume safety rests on an untested engine assumption.** The earlier smoke test established dispatch ordering in an existing conversation, not unattended execution immediately after resume. Also, [`seedFromResume()`](/Users/jlink/code/cache-tax-next/hooks/register.ts:220) does not make `prompt_cache_likely_expired: true` disqualify scheduling when the timestamp still appears warm.
   **Fix:** Require a resume smoke test before enabling that path and honour the explicit expiry signal until a real request refreshes the cache state.

10. **The proposed status hides why automation is unavailable.** A retained cancelled record blocks all future automatic handoffs, yet the card’s listed explanations omit that state. It also omits queued/running, active turn, compaction, and an armed window. Checking handoff text before `stopped` can hide a ping failure while rendering still selects the stopped icon.
    **Fix:** Derive eligibility and display from one reason function, exposing blocked, queued, running, and failure states consistently.

The existing tests manually drive dispatch, submission, and turn events separately, so keeping them green will not establish these new invariants. Add barrier tests for findings 2–6 and count timer callbacks during a long turn.

A simpler design would give the single pending schedule an immutable `{ kind, generation, from, windows, offs }` record and use one eligibility function at scheduling, dispatch, and admission. That reduces duplicated checks and makes cancellation ownership explicit.

VERDICT: REVISE

### Claude response
Accepted all ten points. Changes: separate immutable idle schedule record with its own generation, never touching window timers or the window-end handoff (2, 4, 7); clock read first then synchronous eligibility and assignment (5); one idleBlock() function used at scheduling, firing, dispatch, admission and card (3, 10); inTurn excluded at scheduling, idle-kind only (1, 7); idleRev revision counter guards stale store reads (6); ctxLive flag, summed fallback never qualifies (8); no idle handoff until a main turn completes in this process, dropping the resume path (9). Status keeps stopped first and appends the idle line (10). Added barrier tests for each race and a smoke test step.

## Round 2 - Codex

The revision addresses several earlier issues, but its schedule lifecycle still prevents successful dispatch and can defeat cancellation. No files were modified.

1. **`fireIdle()` invalidates its own schedule before checking it.** Step 4 clears `s.idle`, then calls `idleBlock(s, now, sched)`, whose `s.idle !== sched` check necessarily returns `superseded`. Reconciliation schedules another overdue callback one second later, repeating until the cache expires.
   **Fix:** Keep schedule ownership valid through dispatch and admission, clearing only the timer handle when it fires.

2. **Reconciliation can invalidate a legitimate queued handoff.** Even after fixing point 1, `idleBlock` treats any handoff record as blocked, so reconciliation cancels its schedule and increments `idleGen`. Admission ignores the record holding its own slot, but still rejects its now-invalid schedule.
   **Fix:** Define separate scheduled and dispatched ownership states, and preserve the dispatched token until admission, explicit invalidation, or release.

3. **`/keepwarm off` can immediately schedule another idle handoff.** Step 3 explicitly reconciles after `stop()`. That function clears the window and increments `offs`, but leaves idle eligibility intact. Reconciliation creates a fresh schedule using the new `offs`, potentially firing one second later if already overdue. The counter only invalidates old schedules.
   **Fix:** Add suppression for the current idle stretch upon explicit `/keepwarm off`, cleared by the next qualifying real turn.

4. **Reconciling inside `stop()` creates a gap before window-end ownership exists.** [`endWindow()`](/Users/jlink/code/cache-tax-next/hooks/register.ts:395) awaits `stop()` and then command discovery before setting `handoffAt`. During those awaits, reconciliation sees neither a window nor a pending window handoff and can arm or dispatch idle work. With a custom ping interval, that can replace the intended window handoff timing.
   **Fix:** Reserve window-end ownership before awaiting cleanup, or reconcile only after `endWindow()` has finished deciding its schedule.

5. **Completion exposes partially updated state to timers.** Step 6 clears `inTurn` at the top, but existing completion handling subsequently awaits clock, store, window cleanup, and live usage. Reconciliation inside those operations can schedule against the previous context and stretch state before completion bookkeeping finishes.
   **Fix:** Keep idle scheduling blocked throughout completion bookkeeping, and reconcile once after context, preferences, and `idleDone` are final.

6. **The revision guard protects reads, but concurrent preference writes can finish backwards.** An off command can stall before storing `false`; a later on command deletes the key; the earlier off then completes its write. The next completion reads `false` and undoes the newer command.
   **Fix:** Serialize local idle preference writes and reconciliation, and test delayed off followed by on with the final persisted value asserted.

7. **The deadline guard is ambiguous and does not protect delayed callbacks.** Step 3.5 compares `at - now` with a duration described as “from `from`”. Eligibility otherwise permits dispatch until the full TTL, including a callback waking with only seconds remaining.
   **Fix:** State an explicit dispatch/admission cutoff such as `now < sched.from + TTL_MS - MIN_PING_MS`, and test sleep past that cutoff.

8. **The compaction documentation overpromises cancellation.** “Compacts at about 54 minutes … nothing further runs” is incompatible with a handoff admitted at minute 50. Existing cancellation deliberately leaves admitted and running work alone.
   **Fix:** Say compaction cancels pending or queued work, while admitted work may continue, and retain disabling idle compaction as the operating requirement.

The simplest repair is to specify the ownership transitions first: **scheduled → preparing → queued → admitted → running → released**, with explicit cancellation rules for each. Then test successful admission, reconciliation while queued, explicit off after minute 50, and a blocked window-end command-list lookup.

VERDICT: REVISE

### Claude response
Accepted all eight. Explicit owner lifecycle scheduled > preparing > queued > admitted > running > released, with release rules and explicit invalidation per state; reconcileIdle never touches a non-scheduled owner (1, 2). /keepwarm off sets idleDone for the stretch (3). reconcileIdle removed from arm/stop/startWindow; endWindow sets s.ending synchronously and reconciles only if it schedules no window handoff (4). inTurn stays true through completion bookkeeping, reconcile once at the end (5). Serialized preference writes that store the current value when they run (6). Explicit 59-minute dispatch and admission cutoff (7). Compaction wording corrected (8). Tests 26 to 31 added.

## Round 3 - Codex

The ownership lifecycle fixes the earlier self-cancellation problem, but several material races remain. No files were modified.

1. **`reconcileIdle()` checks ownership before its await, then can overwrite a preparing owner.** A reconciliation passes step 1 and waits for the clock. Meanwhile, the timer changes the existing owner to `preparing` and starts command discovery. Reconciliation resumes, finds no `Handoff` record yet, and assigns a replacement schedule. The original preparation is now superseded despite the lifecycle rule protecting it. Assigning `gen` after the await makes the proposed generation check ineffective.
   **Fix:** Recheck owner identity and state immediately after the clock await, before replacing anything.

2. **A completion read can undo a switch whose write is pending.** Start with the key absent. Execute idle off, setting local state to false, but block its store write. A completion then captures the *new* revision, reads the still-absent key, and restores true. When the off write finishes, the command reconciles with local state true and can schedule a handoff. Serializing writes does not serialize reads against them.
   **Fix:** Make completion preference reads wait for pending local writes, with a revision check spanning both the wait and read.

3. **An in-progress turn can erase explicit off suppression.** `/keepwarm off` sets `idleDone = true`, but that turn’s later completion unconditionally resets it to false when usage exists. It then schedules another handoff. Existing window creation already uses the captured `offs` counter to ensure an off during a turn wins.
   **Fix:** Clear `idleDone` only for a qualifying turn whose captured off counter still matches, preferably captured at `turn.start`.

4. **The own-record exception also matches an unrelated window handoff.** With no `sched` argument, `s.handoff?.idle === sched` compares `undefined === undefined` for a window-kind record. Scheduling and card checks therefore skip the single-flight blocker for that record, including a retained cancelled window handoff.
   **Fix:** Apply the exception only when `sched` is supplied and the existing record is explicitly idle-kind with that exact owner.

5. **One failed preference write permanently breaks subsequent writes.** The proposed `s.idleWrite = s.idleWrite.then(...)` chain remains rejected after a store failure. Every later switch skips its persistence callback and reconciliation, while synchronous local state changes still occur.
   **Fix:** Recover the serialization chain after each failure while reporting that command’s persistence failure explicitly.

6. **Delivery still omits the installed-plugin update.** The current [README runbook](/Users/jlink/code/cache-tax-next/README.md:173) requires marketplace and plugin updates after resetting the source checkout. The plan goes directly to reload or restart, which does not establish that the installed copy contains the revision.
   **Fix:** Restore both update commands and verify the loaded plugin version before removing the worktree.

Add barrier tests for reconciliation overlapping `scheduled → preparing`, completion reading during a pending switch write, and explicit off during completion bookkeeping. The existing “two reconciliations leave one timer” test does not cover the first race.

A simpler implementation would serialize preference reads and writes through one recoverable queue, and replace the ineffective generation check with an owner-identity check after every scheduling await.

VERDICT: REVISE

### Claude response
Accepted all six. reconcileIdle captures owner and generation before the clock await and rechecks both, plus scheduled state, after it (1). One recoverable queue serializes preference reads and writes, with the revision check inside the read (2, 5). idleDone is cleared only when the turn captured offs still match (3). Own-record exception requires a supplied sched and an idle-kind record (4). Delivery restored the marketplace and plugin update commands and verifies the installed version before removing the worktree (6). Tests 32 to 36 added.

## Round 4 - Codex

One material preference race remains. The timer ownership changes address the previous scheduling race. No files were modified.

1. **A queued preference read can erase a newer off command, then persist the wrong value.** Section 8 captures `idleRev` when the queued read *executes*, rather than when it is *enqueued*. This sequence breaks it:

   1. An idle-on write is blocked in the store.
   2. Completion enqueues a preference read behind it.
   3. Idle off synchronously sets local state to false, increments the revision, and enqueues its write.
   4. The first write finishes.
   5. The read starts, captures the off command’s revision, reads the older persisted “on”, and restores local state to true.
   6. The off write evaluates the now-true local state and persists “on”.

   The off command is lost both locally and persistently. Test 33 covers a write *before* the read, but misses a newer switch *behind* an already-enqueued read.

   **Fix:** Capture the revision before enqueuing each read, and capture each switch’s intended value for its queued write; add a blocked-write → queued-read → newer-off barrier test.

2. **The status row reports a past appointment throughout execution and cancellation.** Section 9 shows `idle handoff at HH:MM` whenever `s.idle` exists. The lifecycle now retains that owner while preparing, queued, running, and cancelled awaiting refusal. A stalled invocation can therefore display its old appointment indefinitely.

   **Fix:** Show the appointment only for `scheduled`, then display the current phase or cancellation reason for retained owners.

The first issue still permits unattended work after an explicit off, so it blocks approval. The second is an observability correction, not an independent safety blocker.

VERDICT: REVISE

### Claude response
Accepted both. Revision captured before enqueueing a read; each switch write stores the value captured at command time, in enqueue order (1). Row shows the appointment only while scheduled, the phase or cancellation otherwise (2). Tests 37 and 38 added.

## Round 5 - Codex

No remaining material blockers. The revised queue captures revisions before enqueueing reads and captures each command’s intended write value. Test 37 covers the previously failing sequence.

The ownership checks, admission gate, explicit-off suppression, and separate window scheduling are now sound enough to implement. Approval is for the plan; the barrier tests and live smoke test still need to pass.

No files were modified.

VERDICT: APPROVED

Converged: APPROVED in round 5 of 5. Build by Claude, approved in advance by Jeremy ("build it as proposed after getting codex to approve").

## Build review - Codex round 1 (diff 8e2bea7)

1. **[P1] Idle off takes effect after an await.** `hooks/register.ts:890` awaits the clock before incrementing `idleRev` or disabling idle handoff. While that await is held, a due handoff can dispatch and pass admission despite the off command already entering the handler. Concurrent switch commands can also enqueue writes out of invocation order, contrary to plan §8.  
   **Fix:** Process idle switch state, revision and write enqueueing before the first await.

2. **[P1] `/clear` leaves idle handoffs eligible during cleanup.** `hooks/register.ts:867` awaits `stop()` before `resetForClear()` cancels the idle owner. During its store awaits, an idle timer can dispatch and be admitted against the old conversation. `outdate()` does not protect idle ownership.  
   **Fix:** Cancel queued handoffs and invalidate idle ownership synchronously before awaiting clear cleanup.

3. **[P1] A stale window callback adopts current ownership.** `hooks/register.ts:468` unconditionally clears `pending` and `handoffAt`, then captures current `offs` and `windows`. A cancelled callback delivered after off or a replacement window can erase the replacement schedule and validate itself against the newer counters. Plan §5 requires captured ownership.  
   **Fix:** Capture ownership when scheduling and reject stale callbacks before clearing any state.

4. **[P2] Idle handoff can displace a window handoff during preparation.** `hooks/register.ts:469` clears the window’s pending marker before `handoff()` awaits the clock, command list and directory listing. During those awaits, an idle-on command can schedule an overdue idle handoff. If it dispatches first, the window handoff fails the shared-slot check, changing the promised window-end behaviour.  
   **Fix:** Retain a window preparation owner that blocks idle eligibility until dispatch or abandonment.

5. **[P2] Preparation failures can strand idle ownership permanently.** `hooks/register.ts:579` through `584` execute outside the dispatch `try`. A rejected clock, command-list or cwd operation leaves `s.idle.state === 'preparing'`; subsequent reconciliations immediately return, disabling idle handoffs until explicit invalidation. This violates plan §5’s release-on-failure requirement.  
   **Fix:** Catch preparation failures and release the matching idle owner before returning.

6. **[P2] Required ownership barrier tests are missing.** `tests/register.test.ts:2297` lacks the approved tests for stale callbacks, concurrent reconciliations across the clock await, reconciliation overlapping `scheduled → preparing`, reconciliation during queued ownership, and window-end decision/completion bookkeeping barriers. The delayed-timer test at line 2524 also does not test admission after the 59-minute cutoff.  
   **Fix:** Add the barrier tests specified in plan §11, particularly tests 18, 22, 26, 28, 29, 31 and 32.

VERDICT: REVISE

### Claude response
Accepted all six. Switch and off now act before the first await, writes enqueued in command order, and a repeated value no longer bumps the revision (1). /clear cancels and invalidates synchronously (2). Window callback checks its tick and uses ownership captured at scheduling (3). windowPreparing blocks the idle handoff until the window handoff is sent or abandoned (4). Preparation errors release the idle owner and are logged (5). Barrier tests added for stale callbacks and concurrent reconciliation, reconciliation while preparing and queued, the 59-minute cutoff at admission, completion bookkeeping, and window preparation (6). 190 tests pass.

## Build review - Codex round 2

1. **[P1] Repeating off lets a stale read re-enable idle handoff.** `hooks/register.ts:920` skips the revision bump when the requested value matches local state, contrary to plan §8. With local state off, hold a completion read returning “on”, issue off again, then release the read. Reproduced result: local state on, persisted state off, idle timer scheduled.  
   **Fix:** Increment `idleRev` for every switch command and invalidate on every off, while preserving owners for repeated on.

2. **[P2] The timer’s first clock failure still strands ownership.** `hooks/register.ts:550` awaits the clock after setting `preparing`, outside the new exception handler. A rejected clock leaves the owner retained indefinitely, so subsequent reconciliations return immediately. Reproduced in memory.  
   **Fix:** Catch failures across the entire `fireIdle()` preparation path and release the matching owner.

3. **[P2] An older window preparation clears a newer preparation’s protection.** `hooks/register.ts:591` unconditionally resets the shared `windowPreparing` boolean. If an old preparation is held across a replacement window’s expiry, its eventual exit clears the newer preparation’s marker. Reproduced result: `idleBlock()` returns eligible while the newer window handoff still awaits cwd, allowing idle dispatch to displace it.  
   **Fix:** Replace the boolean with an owner token and clear it only when the exiting invocation still owns it.

4. **[P2] The added reconciliation test does not exercise the required clock barriers.** `tests/register.test.ts:2541` invokes concurrent commands without holding `clock.now`, and never forces reconciliation to overlap `scheduled → preparing`. It therefore leaves plan §11 tests 22 and 32 uncovered.  
   **Fix:** Add gated-clock tests that explicitly control reconciliation ordering and the timer’s transition to `preparing`.

VERDICT: REVISE

### Claude response
Accepted all four. Every switch command bumps idleRev and every off invalidates; owners no longer carry the revision (they check the switch itself), so a repeated on leaves one standing (1). fireIdle releases its owner if the clock read fails (2). windowPreparing is an invocation token cleared only by its owner (3). Gated-clock tests for a parked reconciliation against a later one and against the timer moving to preparing, plus a repeated off against a stale read (4). 193 tests pass.

## Build review - Codex round 3

1. **[P2] Abandoning a window preparation leaves the next idle stretch unscheduled.** `hooks/register.ts:602` clears `windowPreparing` without reconciling idle scheduling. Hold the window handoff’s directory listing, complete a real turn, then release the listing. Completion’s reconciliation is blocked by `windowPreparing`; the obsolete window handoff subsequently fails `stillDue()` and clears that blocker, but nothing schedules the eligible idle handoff. Reproduced in memory: eligibility returns `null`, with no owner or timer remaining.  
   **Fix:** When abandoning preparation, clear the matching token and reconcile idle scheduling; add a barrier test covering a real turn completing during window preparation.

VERDICT: REVISE

### Claude response
Accepted. An abandoned window preparation that still held its token now reconciles the idle schedule; barrier test added for a turn completing during window preparation. 194 tests pass.

## Build review - Codex round 4

1. **[P2] A superseded idle handoff still prevents the next stretch from being scheduled.** `hooks/register.ts:623` and `hooks/register.ts:687` release obsolete owners without reconciling. Queue an idle handoff, complete a real turn before its submission arrives, then submit the old handoff. Completion cannot schedule while the queued owner exists; admission subsequently refuses and releases it, leaving the new stretch without a timer. The same failure occurs when the old idle handoff is preparing during completion. Both sequences reproduced in memory: eligible state, no owner, no new timer. The latest fix covers window preparation only.  
   **Fix:** After releasing an obsolete owner, reconcile when a newer real turn has completed, and add preparing/queued regression tests while preserving stalled-handoff suppression.

VERDICT: REVISE

### Claude response
Accepted. Every path that releases an idle owner without running it (timer block, clock failure, preparation failure or drop, command.run rejection, gate refusal, downstream drop) now reconciles, so a turn that completed meanwhile gets its own idle handoff. A stalled cancelled record still blocks until its refusal, as in jl.1. Tests for a turn during queued and during preparing. Idle refusal wording no longer mentions a window. 196 tests pass.

## Build review - Codex round 5

1. **[P2] Abandonment now retries the same idle stretch every second.** `hooks/register.ts:516` reconciles unconditionally. With `/handoff` absent, dispatch releases the owner and immediately schedules another overdue timer. Reproduced: three command-list calls across three firings, each leaving a new one-second timer. Command rejection and downstream refusal also re-arm without a newer turn.  
   **Fix:** Re-arm after abandonment only when a newer real turn has completed, and test that same-stretch failures create no retry timer.

2. **[P1] A late refusal re-enables automation after a stalled handoff.** `hooks/register.ts:697` reconciles after releasing a record cancelled by the three-minute start deadline. Reproduced: let the deadline expire, then deliver its submission at minute 53. The gate refuses it but schedules another handoff one second later, contradicting the promised suppression until restart.  
   **Fix:** Preserve a session-level stalled-handoff block independently of the retained record, and test late submission after timeout.

3. **[P2] Releasing a queued window handoff still loses the newer idle stretch.** `hooks/register.ts:697` reconciles only for idle-kind records. If a real turn completes while a window handoff is queued, completion cannot schedule past that record. Its subsequent refusal releases the slot without scheduling the eligible idle handoff. Reproduced: eligibility returns `null`, with no owner remaining.  
   **Fix:** Apply newer-stretch reconciliation after releasing either handoff kind, and add the queued-window regression test.

VERDICT: REVISE

### Claude response
Accepted all three. Re-arming after a release happens only when a request came in since the released handoff's stretch began, for both kinds, so a missing command or a refusal in the same stretch never retries (1, 3). A stall sets a session-level block that outlives the record and its late refusal (2). Tests: no retry without /handoff, stall then late refusal, a turn during a queued window handoff. 198 tests pass.

## Build review - Codex round 6

1. **[P1] Stalled-handoff suppression still allows window-end handoffs.** `hooks/register.ts:636` checks `s.stalled` only through the idle-kind eligibility path. After a stalled record’s late refusal releases it, a subsequent warm keepwarm window can dispatch and admit another window-end handoff. Reproduced in memory: `stalled === true`, one window dispatch, admission accepted. Plan §2 requires suppression of both kinds until restart.  
   **Fix:** Check `s.stalled` in shared dispatch and admission checks, and add a regression test covering a window-end handoff after a stalled record is released.

VERDICT: REVISE

### Claude response
Accepted. The stall block now also stops window-end scheduling, dispatch and admission; regression test extended to a later warm window.

## Build review - Codex round 7

1. **[P2] Overlapping window-end decisions clear each other’s idle blocker.** `hooks/register.ts:453` unconditionally sets the shared `ending` boolean to false. Hold one window-end decision’s command-list read, open and expire a replacement window, then hold its decision too. Releasing the older decision clears `ending` and schedules an overdue idle handoff while the newer decision remains in flight. Reproduced in memory: `ending === false`, idle owner scheduled, eligibility returns `null`. This violates plan §4 and allows idle dispatch to displace the window-end handoff.  
   **Fix:** Give window-end decisions ownership tokens and clear `ending` only for the current owner; add an overlapping-decisions barrier test.

VERDICT: REVISE

### Claude response
Accepted. s.ending is now a count of window-end decisions in flight, each clearing only its own; overlapping-decisions barrier test added (command.list gate in the harness). 199 tests pass.
## Build review - Codex round 8: VERDICT: APPROVED
