# Plan Review Log: custom cache-tax with keepwarm handover
Phases 0-1 (recon + interrogation) complete - plan locked with Jeremy. MAX_ROUNDS=5.
Reviewer model: gpt-6.1-sol (from ~/.codex/config.toml) - codex-cli 0.162.1

## Round 1 - Codex
The plan has material problems in turn ownership, cancellation and success reporting. The existing tests mock `/handoff` as a command returning empty text, so they do not establish the real skill’s lifecycle.

1. **`handoffRun` does not identify the handoff turn.** [`prompt.submit`](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:624) clears it upon any non-plugin submission, including a queued prompt or slash command. The handoff can then roll an always window and lose its verification check. Conversely, an unrelated main-turn completion can consume the flag.
   
   **Fix:** Track queued invocation and running turn separately, bind the handoff to its `turnId`, and clear it only upon that turn’s completion or explicit cancellation.

2. **Cancellation can lose across an `await`.** In [`handoff()`](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:383), state checks precede `await hasHandoff($)`. `/keepwarm off`, compaction or another request during that lookup can still be followed by dispatch. Checking `handoffRun` only at function entry also fails to provide single flight across asynchronous lookups.
   
   **Fix:** Capture the schedule generation and revalidate generation, request time, deadline, coldness and single-flight ownership after the final await, immediately before dispatch.

3. **`endWindow()` can resurrect a cancelled handoff.** It captures `tick` *after* awaiting `stop()`. An `/off` occurring during that stop can therefore become the accepted baseline, with no deadline or pending timer left to expose the cancellation.
   
   **Fix:** Establish cancellation ownership before asynchronous cleanup and reject scheduling if that ownership changed.

4. **Queued execution breaks the “never a cold rewrite” claim.** The supplied API explicitly says `command.run` queues until idle. A warm check before enqueueing does not establish warmth when execution starts, and this plugin bypasses its cold guard for plugin-origin prompts. That bypass also does not guarantee acceptance by other hooks or engine limits.
   
   **Fix:** Revalidate the queued handoff at execution time, refuse stale execution, and make cache-cost claims conditional upon measured usage.

5. **The loop guard misses the cold-write path.** [`turn.complete`](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:683) suppresses the always renewal, but the later `full || s.coldWritePending` branch can still open a three-hour window. A sufficiently large handoff cache write can therefore schedule another handoff.
   
   **Fix:** Exclude the identified handoff turn from every automatic window-opening path and test it with substantial cache creation.

6. **“Handover written” can be false.** The proposed check accepts a pre-existing file from the same minute, another session’s file, an empty file, or a partial file left by an aborted skill. A directory with a matching name also qualifies unless entry kind is checked.
   
   **Fix:** Compare against a pre-dispatch directory snapshot, require a new regular non-empty file, and report “file appeared” unless readable, completed output is actually verified.

7. **The promised observability depends upon the event that may never arrive.** A command intercepted without starting a turn leaves `handoffRun` set and never triggers the post-check. A permission stall produces the same silence. Post-check listing errors have no specified handling.
   
   **Fix:** Add bounded diagnostics for “queued but never started” and “started but unfinished”, distinguish verification errors, and isolate listing failures from normal completion bookkeeping.

8. **“Newest by name” gives wrong results.** `_9` sorts after `_10`, and manual versus keepwarm suffixes impose alphabetical ordering within the same minute. Filename times also become ambiguous during a daylight-saving rollback.
   
   **Fix:** Order regular-file candidates by `mtimeMs` with a deterministic tie-breaker, and avoid parsing filename time to prove creation.

9. **The skill cannot guarantee “never overwrite” across sessions.** Two sessions sharing a folder can both observe the same available minute-based filename and then use `Write` upon it. The written instruction and broad `Write` permission provide no atomic exclusion.
   
   **Fix:** Reserve the destination through an atomic create-exclusive operation with collision retries before writing content.

10. **Cloning can discard the implementation being installed.** The plan edits and tests the development checkout, then clones it without an explicit commit step. Git clone excludes uncommitted changes, and deleting the original could remove the only finished implementation.
    
    **Fix:** Commit the implementation first, clone the intended branch explicitly, and verify the destination commit and tests before removing the source.

11. **Deleting the development folder does not establish that its hooks stopped.** Loaded modules and timers can remain active until unloading or session termination. The plan therefore lacks proof that only one copy operates after installation.
    
    **Fix:** End or explicitly unload development sessions, verify the installed plugin’s source and single registration in a fresh session, then remove the old checkout.

12. **The maintenance command is wrong, and the local install is live.** `git fetch origin pacaya` fetches a ref named `pacaya` from `origin`; it does not fetch both remotes. The supplied reference also says folder marketplaces run directly from their source folder, so rebasing that folder exposes unvalidated changes and conflicts to reloads.
    
    **Fix:** Use `git fetch --multiple origin pacaya`, rebase and validate in a separate worktree, then advance the installed checkout only after checks pass.

The proposed marketplace entry with `"source": "./"` is supported by the supplied reference. The simpler supported local workflow is to validate a separate checkout, advance the installed folder, and reload or restart, without treating marketplace update commands as a deployment boundary.

VERDICT: REVISE
### Claude's response
Accepted 1-8, 10-12: handoff bound to turnId via turn.start, single flight on a state object, ownership checks after every await, the handoff turn excluded from always roll and cold-write auto-warm, snapshot-based file check (new, regular, non-empty, worded 'appeared'), stall timers, usage logged instead of a cold-rewrite promise, newest by mtimeMs, commit-before-clone, fresh-session verification before deleting the dev copy, worktree-based maintenance with fetch --multiple. Rejected 9 (atomic create-exclusive): Write refuses to overwrite a file the session has not read, the skill adds _N, and two sessions handing off in one folder in the same minute is not a realistic case for Jeremy; logged in Key decisions.

## Round 2 - Codex
The revision substantially addresses prior findings 2, 3, 5, 6, 8, 10 and 11. Findings 1, 4, 7 and 12 remain partly unresolved. I accept your decision to leave cross-session locking, finding 9, out of scope.

These material problems remain:

1. **The first main turn after dispatch can still be the wrong turn.** Recognisable `turn.start.text` is optional, so the plan still permits a user’s turn to claim the handoff state. That suppresses renewal for the user’s turn while leaving the actual handoff free to renew. Diagnostics merely expose the mistake afterwards.

   **Fix:** Require positive invocation identification before claiming a turn, using the documented `prompt.submit` command metadata and plugin origin to establish the handoff submission, then verify its association with `turn.start` in the smoke test.

2. **Clearing queued state does not cancel the queued engine command.** `/off`, `/clear`, compaction and the three-minute timeout discard local tracking, but `$.command.run` has already queued work. It can subsequently execute without tracking, verification or loop suppression. Clearing state also releases single flight while that command remains outstanding.

   **Fix:** Keep an invocation record marked cancelled or expired, reject its eventual execution through an execution-time hook, and release ownership only when the queued invocation has been rejected or completed.

3. **Warmth is still checked before enqueueing, not before execution.** Changing the README’s cost claim is honest, but the implementation can still dispatch while warm and execute after the cache expires. Assumption 2 also retains the incorrect claim that bypassing this plugin’s guard means the turn is “never refused”.

   **Fix:** At the identified handoff’s execution boundary, reject cancelled, expired or cold invocations before rendering the skill, and narrow assumption 2 to this plugin’s own guard.

4. **Diagnostic timers need invocation ownership.** The plan does not require cancelling timers or binding callbacks to the particular handoff. An old callback can inspect a later invocation’s `queued` or `running` phase and clear or diagnose the wrong handoff.

   **Fix:** Give every invocation a unique token, capture it in each timer, and cancel timers upon completion or cancellation while making stale callbacks no-ops.

5. **The revised worktree runbook cannot run as written.** `jl` is already checked out in `~/code/cache-tax`, so `git worktree add ../cache-tax-next jl` refuses to check it out again. Using a temporary branch fixes that first error, but a rebase generally rewrites history, so the installed `jl` cannot then fast-forward to the rebased result.

   **Fix:** Rebase a temporary branch in the worktree, validate it, then explicitly replace the clean installed `jl` with the validated commit while preserving a rollback ref.

Two smaller gaps should also be corrected:

- **Usage disappears from failure reporting.** Step 5 logs cost only when a file appears, although an unsuccessful handoff can still consume substantial tokens.  
  **Fix:** Log turn outcome and usage independently of the file check, including aborted, refused and errored completions.

- **The short smoke test depends upon shared `always` state.** If always is enabled, a subsequent conversation turn expands the two-minute test window to six hours.  
  **Fix:** Run this test in an isolated profile with always disabled, finish the conversation first, then arm the short window.

The remaining blockers concern identifying and cancelling the actual queued invocation. A richer local state object alone does not control work already queued in the engine.

VERDICT: REVISE
### Claude's response
Accepted all 5 plus both smaller gaps. Positive identification by plugin origin + command name + args at the execution boundary (prompt.submit or command.run, chosen by the event order the smoke test records); execution-time gate refuses cancelled, cold or superseded submissions; cancellation marks the record instead of deleting it; token-owned timers; usage logged on every outcome; temp-branch worktree with rollback tag and reset; smoke test with always off. Assumption 2 narrowed.

## Round 3 - Codex
The worktree runbook, timer ownership, cost reporting and short smoke test now address the round-2 findings. Cross-session locking remains an accepted limitation.

Three material lifecycle gaps remain:

1. **A refused submission can leave the record stuck or cause the wrong turn to be claimed.** The plan moves the record to `submitted` before knowing whether downstream hooks accept it. `prompt.submit` can return `{ drop }` without starting a turn, and `command.run` can reject. Neither path has explicit cleanup. A lingering `submitted` record then claims the next unrelated main turn.

   **Fix:** Handle submission rejection, `{ drop }` and command completion without a model turn explicitly, releasing only the matching invocation and cancelling its timers.

2. **The diagnostics leave `submitted` uncovered and start the running timeout too early.** The three-minute timer checks only `queued`, while the twenty-minute timer checks only `running`. An invocation stuck in `submitted` produces neither diagnostic. If it starts after the twenty-minute callback has already fired, it receives no running-stall diagnostic either.

   **Fix:** Keep a start deadline active through both `queued` and `submitted`, and arm the twenty-minute completion timer when the identified turn actually starts.

3. **Positive turn identification still needs a hard acceptance condition.** Matching the command establishes which submission is yours, but the plan still assigns its identity to “the next main-loop `turn.start`”. Whether that association is reliable depends upon the engine’s event sequence. The Risks section also explicitly retains the rejected “first main turn after dispatch” fallback.

   **Fix:** Make the smoke test prove submission-to-turn association under competing prompts and downstream refusal, stop and replan if it cannot, and remove the ordering-only fallback from Risks.

Add tests for a downstream `{ drop }`, a rejected `command.run`, an accepted command producing no turn, and an unrelated turn following each failure. Those cases are more consequential than the successful event sequence alone.

The revised cancellation approach is otherwise sound in principle: retaining a cancelled invocation until its queued execution is refused prevents it from running untracked. The remaining work is to define every terminal path and prove that the submitted record belongs to the turn being claimed.

VERDICT: REVISE
### Claude's response
Accepted all 3 and the tests. Submitted only after next(e) accepts; drop or refusal releases; a competing main submission makes the record unclaimable; command.run rejection or no turn at resolve releases; start deadline spans queued+submitted; completion timer armed at claim; smoke test 3.1 is now a hard pass/fail gate with competing prompt and downstream refusal; ordering-only fallback removed from Risks.

## Round 4 - Codex
The revised timers, rejection cleanup and hard smoke-test gate address the round-3 requests in intent. Two material problems remain in step 1.3:

1. **`submitted` is set too late to reliably capture `turn.start`.** The plan now waits for `next(e)` before changing phase. The API says `prompt.submit`’s `next(e)` can resolve after the turn has started, so `turn.start` can encounter a still-`queued` record and pass without claiming it. The separate assertion that `command.run` resolves at turn start is also not established by its documented contract.

   **Fix:** Establish a provisional association before calling `next`, allow the matching start to bind during that call, and handle downstream rejection afterwards without overwriting an already-running record.

2. **An intervening prompt releases ownership without stopping the handoff.** Step 1.3 says a competing submission makes the record “unclaimable” and releases it. At that point the handoff may already have passed its execution gate. Releasing the record does not prevent its model turn from starting, so it can run without verification or loop suppression. The start deadline has the same problem if it marks an already-admitted `submitted` invocation cancelled after its gate has passed.

   **Fix:** Never release an admitted invocation merely because association becomes ambiguous or its start deadline expires; retain ownership until execution is definitively stopped or its actual turn is identified and completed.

Extend the hard-gate test to cover `turn.start` occurring before `next(e)` resolves, a competing prompt after the execution gate, and the start deadline expiring after admission. Passing only the competing-prompt test while the command is still queued does not cover these cases.

The maintenance and installation revisions remain sound enough to implement. Cross-session locking remains your accepted limitation.

VERDICT: REVISE
### Claude's response
Accepted both. Record becomes admitted before next(e) so an early turn.start binds; drop releases only a still-admitted record; an admitted invocation is never released for ambiguity or delay (marked ambiguous, kept; start deadline only cancels while queued). Residual risk stated: a wrong claim under ambiguity costs at most one extra handoff six hours later, and is logged. Hard-gate test extended to the four cases.

## Round 5 - Codex
The round-4 timing and ownership changes are addressed. I accept the explicitly bounded ambiguity risk. Two material gaps remain outside that acceptance:

1. **Cancellation is still contradictory after admission.** Step 3 preserves admitted invocations, but step 3a says `/keepwarm off`, `/clear` and compaction mark the record `cancelled`, without restricting that transition to `queued`. If this happens after admission but before `turn.start`, the gate has already passed and the turn cannot claim the now-cancelled record.

   **Fix:** Apply cancellation only to `queued` records; retain the phase and turn tracking of admitted or running invocations when those events occur.

2. **Terminal failures after admission remain undefined.** Step 3 releases a rejected `command.run` only *before* admission. It does not handle rejection after admission or an accepted command that produces no turn, although the tests require both cleanup and protection against claiming the next unrelated turn. Keeping an `admitted` record indefinitely allows that unrelated turn to claim it.

   **Fix:** Define token-scoped cleanup for definitive failures after admission and commands confirmed to produce no turn, using the lifecycle established by the smoke test, without releasing an already-running record.

These are state-transition gaps, rather than objections to your accepted competing-prompt ambiguity. The installation and maintenance plan remains acceptable.

VERDICT: REVISE
### Claude's response
Agreed with both and applied: cancellation applies only to queued records; token-scoped release on command.run rejection or the smoke-test-confirmed no-turn signal for queued or admitted records, never running. MAX_ROUNDS=5 reached, so these two fixes were not re-reviewed by Codex. No unresolved disagreement: Claude accepted every round-5 point. Handed to Jeremy for sign-off.

## Round 6 - Codex (extra round requested by Jeremy)
Both round-5 fixes are addressed:

- Cancellation applies only to `queued` records, preserving admitted and running turn tracking.
- Rejection and the confirmed no-turn signal release only the matching queued or admitted invocation, cancel its timers, and preserve running records.

No new material issues found outside the accepted residual risks. The plan is sound enough to implement, with smoke test 3.1 remaining mandatory before installation.

VERDICT: APPROVED
## Smoke test 3.1 consult - Claude

Smoke test 3.1 ran in a real Claude Code session with a throwaway probe mod. Results (raw log at /private/tmp/claude-501/-Users-jlink/0441df51-85ee-4f96-ab9f-567c48283f9c/scratchpad/probe.log, but it was overwritten per run; facts below are exact):

Run A (mod timer calls $.command.run({command:'handoff-probe', args:'keepwarm'}), no drop):
  +1505ms timer: calling $.command.run
  +1531ms prompt.submit enter origin={"kind":"plugin","name":"handoff-probe"} command={"name":"handoff-probe","args":"keepwarm"} text="/handoff-probe keepwarm"
  +1556ms $.command.run resolved {}
  +1556ms turn.start turnId=2f76... text="<command-message>handoff-probe</command-message>..."
  +1556ms prompt.submit next resolved {"text":"/handoff-probe keepwarm","origin":{...plugin}}
  +1568ms turn.start next resolved
  +3352ms turn.complete turnId=2f76... reason=answer usage=77982 read / 557 write
Run B (same, but the probe's prompt.submit hook returns {drop} without next):
  +1506ms timer: calling $.command.run
  +1522ms prompt.submit enter origin plugin ... args keepwarm
  +1523ms prompt.submit: dropping it
  +1531ms $.command.run resolved {}
  (no turn.start; next turn.start is the person's own prompt ~9s later)
Run C (person typed /handoff-probe at composer): command.run hook fires (origin composer) then prompt.submit then turn.start. For the plugin-queued case the command.run HOOK NEVER FIRED.
Also: $.command.list() includes the personal skill 'handoff' (true).

Key consequences:
1. Execution boundary = prompt.submit; identify by origin.kind==='plugin' && origin.name==='cache-tax' && e.command?.name==='handoff' && e.command?.args==='keepwarm'.
2. turn.start fires before prompt.submit's next(e) resolves (same tick) -> admit before next(e), claim at first main turn.start, as planned.
3. $.command.run resolves {} BOTH on admission and on a drop, so its return value cannot be the "no turn" signal. A drop by THIS mod is known locally. A drop by a hook ABOVE this mod would never reach our prompt.submit hook (record stays queued -> start deadline cancels). A drop by a hook BELOW us comes back from next(e) as a result with drop set.
4. Competing-prompt races are ~17-25ms windows: not testable by hand.

Question: Given these facts, propose the simplest robust design for steps 1.3/1.3a/1.6 of PLAN.md. Specifically:
(a) is "record released when next(e) returns drop, or when $.command.run resolves and the record is still queued (never reached our hook => a hook above us dropped it)" sound? Is $.command.run resolving after prompt.submit is fully processed reliable enough to use "still queued at resolve" as the refusal signal, given run A shows it resolves before next(e) resolves but after our hook entered?
(b) Should we simplify: drop the admitted/ambiguous machinery given the windows are ~25ms, e.g. claim the turn.start whose text contains '<command-name>/handoff</command-name>' and '<command-args>keepwarm</command-args>' (turn.start text carries the rendered command) instead of order-based association? Is matching on turn.start text more robust than order?
(c) Anything in the plan that these facts make wrong or unnecessary.
Be concrete and short. Do NOT modify files. End with VERDICT: APPROVED (if you endorse a specific design you state) or VERDICT: REVISE.

## Smoke test 3.1 consult - Codex

**Keep the invocation state machine. Remove the supposed no-turn signal from `command.run`’s return value.** I endorse this design:

- Create one token-owned `queued` record before dispatch.
- In the positively identified `prompt.submit`, apply the cancellation, freshness and window checks. If refused locally, log and release that invocation.
- Otherwise set `admitted` **before** calling `next(e)`. Claim the first main-loop `turn.start`, retain the accepted ambiguity handling, and finish only upon its matching `turn.complete`.
- If `next(e)` returns `{ drop }`, release the matching non-running record. A definitive command rejection also releases a matching non-running record.
- At three minutes, mark a still-queued record `cancelled`. Retain it so any late submission is refused. If it never arrives, further automatic handoffs remain disabled in that session, with an explicit log explaining that restart restores them.
- For `admitted`, the start deadline only logs. Start the twenty-minute completion timer upon claiming the turn. Keep token checks and timer cancellation.

**(a) Do not release merely because `command.run` resolved while still queued.** Run A establishes that your hook entered before resolution in that run. It does not establish that ordering when an earlier hook delays processing. Premature release could let a late submission execute untracked. Keeping the cancelled record trades session-level availability for reliable cancellation.

**(b) Do not replace admission tracking with text matching.** Rendered XML is presentation text, lacks origin and invocation identity, and can also appear in a manually invoked command. The proposed tags also differ from the `<command-message>` prefix actually recorded in Run A. A verified wrapper can be an additional filter, but it is not a stronger identity contract. Keep the explicitly accepted ordering ambiguity. A 25 ms window is small, not impossible.

**(c) Update these plan assumptions:**

- Remove the `command.run` execution-boundary alternative for this tested engine.
- Remove any inference that `{}` means acceptance, refusal or turn start.
- Replace the “confirmed no-turn signal” requirement with local-drop, downstream-drop and definitive-rejection handling.
- Exercise competing prompts through automated hooks or barriers, rather than hand timing.

This approves the specific design above, including the explicit session-disable behaviour when a queued invocation never reaches your hook. It does not establish a general ordering guarantee from the probe.

VERDICT: APPROVED
### Claude's response

Adopted as stated. PLAN.md 1.3/1.3a/1.6 updated: boundary is prompt.submit only; $.command.run resolving to {} carries no meaning; release on local drop, downstream {drop} from next(e), or a rejected $.command.run, never on resolve-while-queued; a queued record that times out is kept cancelled, which disables further automatic handoffs this session, logged with "restart restores them". Race cases are covered by barrier-driven unit tests, not hand timing.

## Post-build inspection

Fresh read-only Codex session 01a15d10-e9b8-7f23-8b8d-086fdfb2aa4b. Base 9993689. MAX_INSPECTION_ROUNDS=2, both used.

### Round 1 - Codex (diff 9993689..efa7ecf)

1. **[P2] A replacement window can expire and revive a stale handoff** — [hooks/register.ts:477](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:477)  
   Queue a handoff, open `/keepwarm 1m`, let that window expire, then deliver the original submission before its three-minute timeout. Opening the window never cancels the queued record. Once it expires, `s.deadline` is zero again, so the original handoff passes the gate despite a window having opened since dispatch. The same missing history affects the checks across preparation awaits. This violates the plan’s cancellation rule.  
   **Fix:** Track a window generation, capture it before preparation, and reject dispatch or admission if it changed. Add the short-lived replacement-window regression test.

2. **[P2] Competing plugin prompts bypass ambiguity tracking** — [hooks/register.ts:759](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:759)  
   After handoff admission, another plugin submits a prompt whose main turn starts first. The early return skips `ambiguous = true`, so that unrelated turn is claimed, loses automatic warming, and is reported as the handoff without the warning required by the accepted design. Current competing-prompt tests cover a person’s prompt only.  
   **Fix:** Mark competing submissions ambiguous before the generic plugin-origin return, and test another plugin submitting between admission and claim.

3. **[P2] Handoff cost applies one request’s pricing tier to an entire turn** — [hooks/register.ts:505](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:505)  
   `TurnCompleteInput.usage` sums requests and identifies only the last model. Two Haiku 5.5 requests with 60k-token prompts therefore look like one 120k-token request, causing the logged cost to use the long-prompt rates, five times the short-prompt rates in this repo. Model changes also price earlier requests at the last model’s rate. This undermines the plan’s measured-cost reporting.  
   **Fix:** Accumulate the full cost per `turn.step`, using each request’s model and prompt length. Add multi-request tier and mixed-model tests.
### Round 1 - Claude dispositions

1. Accepted. Added a windows counter (bumped in startWindow), captured at dispatch, checked in stillDue and at the gate. Test: a 1m window opened and over before the submission arrives still refuses it.
2. Accepted. Ambiguity is marked before the plugin-origin pass-through. Test: another plugin prompt after admission.
3. Accepted. Full per-request cost accumulated in turn.step (stepCost) and used for the handoff report. Test: two 60k Haiku 5.5 requests priced at the short tier.
Commit 9eab236.

### Round 2 - Codex (diff 9993689..9eab236)

1. **[P2] An unpriceable step falls back to pricing every request as the last model** — [hooks/register.ts:513](/Users/jlink/.claude/dev-mods/0441df51-85ee-4f96-ab9f-567c48283f9c/cache-tax/hooks/register.ts:513)  
   If an early handoff request uses an unrecognised model and a later request uses a recognised model, `stepCost.priced` becomes false. The report then prices the entire turn’s aggregated usage at the last model’s rates, presenting an unsupported dollar figure. The per-step fix therefore remains incomplete for mixed-model turns. The new regression covers only fully priceable requests.  
   **Fix:** When step costs exist but `priced` is false, report `n/a`; reserve any aggregate fallback for absent step data and label it an estimate. Add an unknown-model-then-known-model regression.

The window-generation and ambiguity fixes address the previous findings. No other findings in `9993689..HEAD`.
### Round 2 - Claude dispositions

1. Accepted. When step data exists but any step was unpriceable, the report says n/a; the aggregate fallback applies only when no step reported usage. Test added. Commit 18380fb. Cap reached; no further rounds.

Final: 165 tests pass, tsc clean, claude plugin validate passes.
