# Plan: custom cache-tax with keepwarm handover
_Locked via claudex-loop - by Claude + Jeremy Link, 2026-10-20_

## Goal
Jeremy runs his own cache-tax: upstream karanb192/cache-tax 2.3.0 plus pacaya's "run /handoff when a keepwarm window ends on a warm cache" (ported in commit 9993689 on branch `handoff-port`, with an always-loop guard). When a keepwarm window ends warm, the mod runs Jeremy's `/handoff keepwarm` skill unattended, which writes `YYYY-MM-DD_HHMM - keepwarm_handover.md` into the session's working folder, so the next session in that folder can resume. The mod is installed permanently from a local git repo, replaces the uninstalled marketplace copy, and stays rebased on upstream releases.

## Approach

### 1. Mod changes (on top of 9993689, in hooks/register.ts)
1. **Dispatch with the mode.** `handoff()` calls `$.command.run({ command: 'handoff', args: 'keepwarm' })`, so the skill knows nobody is at the keyboard.
2. **Ownership across awaits.** `endWindow()` captures `s.offs` before `stop()`, and after every await rejects scheduling unless `s.offs` is unchanged, `s.deadline === 0`, `s.pending === null` and nothing is compacted. `handoff()` does its last await (`hasHandoff`, the directory snapshot), then revalidates request clock, deadline, `offs`, compaction, coldness and single flight with no await between that check and the dispatch.
3. **One invocation record, positively identified.** State gains `handoff: { token, phase: 'queued' | 'admitted' | 'running' | 'cancelled', ambiguous, dispatchedAt, from, dir, before: Set<string>, turnId?, timers } | null`, replacing the boolean `handoffRun`. `token` is a counter, unique per invocation. Single flight: `handoff()` does nothing while a record exists in any phase. Identification is positive: the mod's `prompt.submit` hook (smoke test 3.1: the `command.run` hook never fires for a plugin-queued command) recognises the handoff's own submission by `origin.kind === 'plugin'`, `origin.name === 'cache-tax'`, command name `handoff` and args `keepwarm`. After the gate in 3a passes, the record becomes `admitted` **before** `next(e)` is called, so a `turn.start` that fires while `next(e)` is still pending can bind it. The first main-loop `turn.start` after admission claims it (`turnId`, `running`). When `next(e)` resolves: a `{ drop }` or refusal releases the record only if it is still `admitted` (never one already `running`). If `$.command.run` rejects, a `queued` or `admitted` record with that token is released and its timers cancelled; a `running` record is never released this way. Smoke test 3.1 showed `$.command.run` resolves to `{}` both when the turn is admitted and when the submission is dropped, so its resolution means nothing and never releases a record.
   **An admitted invocation is never released for ambiguity or delay.** If a main-loop prompt from anyone else is submitted between admission and the claim, the record is marked `ambiguous` but kept. The claimed turn still gets loop suppression and the file check, and the log line says the association was ambiguous. Residual risk, accepted: if the wrong turn was claimed, the real handoff turn could roll an always window once, leading to at most one more handoff six hours later. The file check and log make it visible.
3a. **Execution-time gate and real cancellation.** At that boundary, before the skill renders, the hook checks the record: a `cancelled` record, a cache now cold (`isCold`), a request since `from`, or a window armed since dispatch means the submission is refused (`{ drop }` at `prompt.submit`, or answering `command.run` itself without `next`), with one log line saying why. The record is released only after the queued submission has been refused or its turn has completed. `/keepwarm off`, `/clear`, compaction and the queued-too-long timer mark a `queued` record `cancelled` instead of deleting it, so the queued command cannot later run untracked. They never touch an `admitted` or `running` record: its phase and turn tracking stay as they are.
4. **No automatic window from the handoff turn.** The claimed turn is excluded from the always roll and from the cold-write auto-warm (`full || coldWritePending`). Its misses are still scored. Tested with a large cache write.
5. **Honest verification.** Before dispatch, snapshot `$.fs.list(dir)` names into `before`. On the handoff turn's completion, list again and accept only a new name matching `^\d{4}-\d{2}-\d{2}_\d{4}(_\d+)? - keepwarm_handover\.md$` that `$.fs.stat` reports as a regular file of non-zero size. Log the turn outcome and usage on every completion of the handoff turn, aborted, refused or errored included: `cache-tax: /handoff turn <outcome>, read <x> / wrote <y> tokens, <usd>`. Then the file result: `cache-tax: handover file appeared: <name> (<size>)` or `cache-tax: no new handover file in <dir>`. The wording says "appeared", not "verified": the skill's own read-back is the content check. Listing or stat errors log `cache-tax: could not check for the handover (<error>)` and never disturb the rest of `turn.complete`.
6. **Stall diagnostics, owned by the invocation.** Each timer captures the invocation `token`; a callback whose token no longer matches is a no-op, and every timer is cancelled when the record is released. A start deadline (3 minutes) runs from dispatch: if the record is still `queued` (not yet through the gate), log `cache-tax: /handoff was queued but never started; automatic handoffs are off in this session until it restarts` and mark it `cancelled`. The record is kept, so the gate refuses the submission if it ever arrives and single flight blocks further handoffs in this session (Codex consult after 3.1). If it is `admitted` but unclaimed, log `cache-tax: /handoff admitted but its turn has not started` and keep the record, since it can no longer be stopped. The completion timer (20 minutes) is armed when the turn is claimed: on expiry, log `cache-tax: /handoff started but has not finished (a permission prompt or question may be waiting)` and keep waiting for that turn's completion.
7. **Cost claim is measured, not promised.** The handoff turn's usage is logged (step 5). README says the handoff normally reads the cache warm, and the logged usage shows whether it did.
8. **Session-start notice.** In `session.start`, list `$.session.cwd()` for `^\d{4}-\d{2}-\d{2}_\d{4}(_\d+)? - (keepwarm_)?handover\.md$`, keep regular files, take the newest by `mtimeMs` (name as tie-breaker), and log one line naming it. Never read the file. Errors are ignored.
9. **Version and docs.** `2.3.0-jl.1`. README: the handover, the `keepwarm` argument, the notice, the check lines, the diagnostics, and the permission note from smoke test 3.3.
10. **Tests** for each of 1 to 8, including: /keepwarm off during `endWindow`'s and `handoff`'s awaits; a person prompt between dispatch and claim (must not be claimed); a cancelled record whose queued submission arrives later (must be refused); a submission arriving after the cache went cold (refused); a stale timer callback after a newer invocation (no-op); a `turn.start` that fires before `next(e)` resolves (must bind); a competing prompt after admission (record kept, marked ambiguous); the start deadline expiring after admission (logged, record kept); a downstream `{ drop }` of the handoff submission; a rejected `$.command.run`; an accepted command that produces no turn; and, after each of those three, an unrelated turn that must not be claimed or excluded from the always roll; an unrelated turn completing while a handoff is queued; a large cache write on the handoff turn; a pre-existing same-minute file; an empty file; a directory with a matching name; a listing error; both stall timers. The existing 143 tests stay green.

### 2. The /handoff skill (already installed)
Canonical at `~/Library/CloudStorage/GoogleDrive-jlink@aslanunited.com/My Drive/Claude/skills/handoff/SKILL.md`, symlinked from `~/.claude/skills/handoff`. Reviewed separately by Codex (3 rounds, approved), then content safeguards removed at Jeremy's request. Unattended mode: no questions, no network, creates one new file only, fails without writing elsewhere. allowed-tools: Read, Glob, Grep, Write, two exact `date` forms, `pwd`, three exact `git --no-optional-locks` read commands.

### 3. Smoke test in a real session (before relying on it)
1. **Hard gate. PASSED 2026-10-20** (probe mod; see the consult in PLAN-REVIEW-LOG.md). Order for a plugin-queued skill: prompt.submit enter (origin plugin, command and args set), `$.command.run` resolves `{}`, turn.start, then prompt.submit's next resolves. A drop also resolves `{}`, with no turn. The competing-prompt cases are covered by barrier-driven unit tests. Original gate: confirm `$.command.list()` includes `handoff` (a personal skill) and that `$.command.run` of a skill starts a model turn. Record the exact event order for the plugin-queued skill (`command.run`, `prompt.submit` and whether `turn.start` fires before its `next(e)` resolves, `turn.complete`) and when `$.command.run` resolves. Then prove 1.3 in four cases: a competing prompt typed while the handoff is still queued (not claimed), a competing prompt after admission (marked ambiguous, kept), a downstream refusal (a throwaway hook that drops the submission: record released), and a start deadline shortened for the test that expires after admission (logged, kept). If the engine's order makes positive association impossible, stop and replan before installing (fallback: the mod writes the file itself via `$.model.fork` + `$.fs.write`, which needs no turn association).
2. In a scratch folder, with `/keepwarm always` off (check `/cache-tax`), finish a short conversation first, then run `/keepwarm 2m every 1m`, wait past the handoff slot, and confirm one correctly named file, the usage and "appeared" lines, and no second handoff.
3. Repeat with `--permission-mode default`. If Write prompts, add a scoped allow rule for the handover filename pattern to user settings (in the supported permission syntax), retest, and document it. Confirm the 20-minute stall line fires if the prompt is left unanswered.
4. With `/keepwarm always`, confirm the handoff turn opens no window.
5. Two sessions in one folder are out of scope for locking: the Write tool refuses to overwrite a file the session has not read, which in practice blocks a same-name collision, and the skill adds `_2`.

### 4. Permanent install
1. Commit all mod changes on `handoff-port` in the dev repo, with tests green. Record the commit id.
2. `git clone --branch handoff-port <dev repo> ~/code/cache-tax`; check out a branch `jl` there at that commit and verify `git rev-parse HEAD` matches. Set remotes: `origin` = karanb192/cache-tax, `pacaya` = pacaya/cache-tax. Rerun `claude plugin validate .` and `claude plugin test .` in the clone.
3. Add `.claude-plugin/marketplace.json` on `jl` (marketplace `jl-mods`, plugin `cache-tax`, source `./`), commit.
4. `claude plugin marketplace add ~/code/cache-tax`, then `claude plugin install cache-tax@jl-mods`.
5. End this session (which has the dev copy loaded), start a fresh one, and verify a single `/keepwarm` registration and that the plugin's source is the jl-mods install. Only then delete the dev-mods copy.
6. Leave the `claude-code-mods` marketplace registered; cache-tax from it stays uninstalled.

### 5. Maintenance runbook (README section on `jl`)
`~/code/cache-tax` is what is installed, so never rebase in it directly.
1. `git -C ~/code/cache-tax fetch --multiple origin pacaya`.
2. `git -C ~/code/cache-tax worktree add -b jl-next ../cache-tax-next jl`.
3. In `../cache-tax-next`: `git rebase origin/main`, resolve, `claude plugin validate .`, `claude plugin test .`, bump to `<upstream>-jl.1`, commit.
4. In `~/code/cache-tax`, with a clean tree: `git tag jl-before-<date>` (rollback point), then `git reset --hard jl-next`.
5. `/reload-plugins` or restart sessions. If anything breaks: `git reset --hard jl-before-<date>` and reload.
6. `git worktree remove ../cache-tax-next` and `git branch -d jl-next`. Look at pacaya's new commits at the same time.

## Key decisions & tradeoffs
- **Skill does the writing, not the mod** (Q1). Gains a manual `/handoff` and keeps the mod change a clean port. Costs a full unattended turn and depends on smoke-test step 3.1.
- **pacaya's timing** (window end, at the next ping slot) instead of "10 minutes before the window ends": the last cheap moment, no extra request, normally a warm read, measured and logged each time.
- **Only pacaya's handoff commit ported.** Its /clear re-arm is already upstream (2.2.2); its sliding window conflicts with 2.3.0's rolling always window.
- **Always-loop guard:** the handoff's own turn, identified by turnId, opens no window: no always roll, no cold-write auto-warm.
- **No cross-session file locking:** the Write tool's refusal to overwrite unread files plus `_N` suffixes is enough at Jeremy's scale.
- **Local marketplace, no GitHub fork** (Q2). Private and simple; a fork comes later only for sharing or other machines.
- **Unattended scope** (Q3): `keepwarm` argument plus the skill's exact-command tool list.
- Accepted via "accept all": session-start notice, post-handoff check, single flight, version scheme, pacaya's status-row wording.

## Assumptions
1. `$.command.list()` lists personal skills by bare name, and `$.command.run` of a skill starts a model turn. Unverified; smoke test 3.1. Source: plugin-authoring reference (command.run, prompt.submit).
2. A `plugin` origin prompt bypasses this mod's own cold-send guard. Other plugins' hooks or engine limits may still refuse it; the outcome line reports that. Source: `prompt.submit` hook.
3. `new Date()` in the hooks runtime gives local time for the status row (`fmtClock`). The filename uses the skill's `date`, so it is local regardless.
4. Old marketplace store (`~/.claude/plugins/store/cache-tax_claude-code-mods-*.json`) is not read by the new install; guard mode and always switch reset to defaults.
5. The session working folder is where Jeremy wants handovers; a session started in `~` writes them to `~`.

## Risks / open questions
- Default permission mode may prompt on Write and stall the unattended turn (smoke test 3.3).
- The association rule depends on the engine's event order for plugin-queued commands. Smoke test 3.1 is a hard gate on it; there is no ordering-only fallback.
- Engine API is early access; an upstream engine change could break `$.command.run` semantics. The post-handoff check makes such a break visible.

## Out of scope
- Upstream PR to karanb192 or pacaya.
- The geoscience humanizer skill (separate track).
- Sliding (non-always) windows from pacaya 1e8653c.
