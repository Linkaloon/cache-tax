<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/cache-tax-dark.svg">
  <img src="site/assets/cache-tax-light.svg" alt="Cache Tax" width="64" height="64">
</picture>

# Cache Tax for Claude Code

**Keep Claude Code's prompt cache warm during breaks.**

Cache Tax is a Claude Code mod that refreshes your prompt cache while you step away and shows the estimated rewrite cost before a cold send. Run `/keepwarm 90m` before a break. Pings cost tokens; choose a window you expect to return within.

**[Install](#install)** · [Website](https://cachetax.aidojo.si/) · [How it works](#how-it-works) · [Costs and limits](#cost-and-the-plan-limit-question) · [Commands](#commands)

![Real recording of cache-tax stopping a cold send with a $6.61 estimate](site/assets/refusal.gif)

A two-line recap in a 330k-token session triggered a **$6.61 estimate**. After resending, the reported cache write was **$6.28**. Recorded on 2.1.1; current wording says “up to” the estimated token count. These are API-equivalent costs, not extra subscription charges.

## Install

Needs [Claude Code 2.1.287 or later](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off), a one-hour cache and Claude Code left running. Mods are on by default. Pings cost tokens, including uncapped output.

```sh
claude plugin marketplace add karanb192/claude-code-mods
claude plugin install cache-tax@claude-code-mods
```

Restart Claude Code or run `/reload-plugins` in an open session. No early-access flag is needed. If you set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` previously, remove it; current Claude Code ignores it.

In a warm session, run `/keepwarm` to arm twelve hours. Use `/keepwarm 90m` for a shorter window, or `/keepwarm off` to stop.

**Check the main cache lifetime.** Included subscription usage defaults to one hour. API-key, usage-credit and cloud-provider sessions default to five minutes, so set [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) to `"1h"` for those billing paths. A 50-minute timer cannot protect a five-minute main cache. See [Limits](#limits) for the fork evidence.

**Prefer a settings hook?** The [hook version](https://github.com/karanb192/claude-code-hooks/tree/main/plugins/cache-tax) warns by default, refuses once with `CACHE_TAX_BLOCK=1`, and provides a standalone status-line countdown. Warming is part of this mod.

## How it works

**Before a break:** `/keepwarm` arms a bounded window. After 50 idle minutes, a timer inside Claude Code sends one tool-less fork over the session's transcript. It reads usage after every ping and stops if reads are zero or writes reach 10% of reads. There is no background transcript-polling loop.

**When you return cold:** for a context of at least 50,000 tokens, the guard drops your ordinary message once when its one-hour clock says cold. It shows the estimated rewrite price. Resend to continue, or `/clear` and start from a note. A prompt no person sent, such as a background task's notification, a scheduled prompt or another session's message, is sent with the price logged, because nobody is there to resend it. Anything a person may have sent keeps the guard, including Remote Control, Slack and channel messages, SDK hosts and prompts Claude Code cannot classify.

A detected cold write automatically arms at least three hours of keepwarm, six with `always` on, and prints what it cost. `/cache-tax` shows the current cache estimate, warming window and this session's cold-write tally.

Windows belong to individual sessions. An already-cold session waits for your next turn before pinging, and so does a window restored after Claude Code restarts, until the new process has a turn to fork. A ping refused by a busy API (429, 529, 5xx) is retried after 1, 2 and 4 minutes while it can still land before the cache goes cold. With `always` on, each of your turns that reaches the cache leaves at least twelve hours of window at the default period, so any break up to twelve hours stays warm however long the session runs. The same turn brings back a window that stopped, stretches a shorter one to twelve hours and resets a testing period; a longer window you set stays. In this fork (jl.3) `always` is on by default, so every new session starts a twelve-hour window without being asked. `/keepwarm off` stops only the session it is typed in, until a window is armed there again; `/keepwarm always off` turns the default off for every session.

**When a window ends warm:** if a slash command named exactly `handoff` exists, the mod waits for the slot the next ping would have taken and runs `/handoff keepwarm` instead, while the cache can still be read. The `keepwarm` argument tells the skill nobody is at the keyboard. The row above the prompt shows `window ended · handoff at HH:MM` until then. With `always` on (jl.3), the window instead stops pinging ten minutes before its deadline and runs `/handoff keepwarm` then, 11h50m after your last turn, while the last ping still holds the cache. Any turn, `/keepwarm off` or a new window cancels it. A cold or just-compacted cache gets no handoff, and without the command the window ends as before.

**Idle handoff, in place of idle compaction (jl.2):** with no keepwarm window armed and `always` off, a conversation whose live context is 200,000 tokens or more gets one `/handoff keepwarm` after 50 idle minutes, while the cache is still warm. It runs once per idle stretch: the handoff's own turn starts no new one, and your next turn with usage does. `/keepwarm off` skips it for the rest of the current stretch. `/keepwarm idle-handoff off` turns it off for every session, and `on` turns it back on. The row shows `idle handoff at HH:MM` until it runs, and the `/cache-tax` card's `handoff` line says when it is due or why it is not. Set `"idleCompaction": false` in `~/.claude/settings.json`. Otherwise Claude Code compacts the conversation at about 54 minutes, and compaction cancels an idle handoff that is scheduled or queued; one already admitted or running at minute 50 continues alongside. Each idle handoff is one unattended turn. The cache goes cold an hour after it, so coming back costs a rewrite unless you start a fresh session from the handover.

The mod recognises the handoff's own submission (plugin origin `cache-tax`, command `handoff`, args `keepwarm`) and checks it again there: one cancelled by `/keepwarm off`, `/clear` or compaction, or one that arrives after a request, a new window or the cache going cold, is refused with a log line. The first main turn after it is let through is the handoff's. That turn opens no window: no always roll and no three-hour auto-warm, so the handoff never triggers another one. When it ends the mod logs `/handoff turn finished, read <x> / wrote <y> tokens, <usd>`, then `handover file appeared: <name> (<size>)` for a new non-empty `YYYY-MM-DD_HHMM - keepwarm_handover.md` in the session folder, or `no new handover file in <dir>`. It logs `/handoff was queued but never started` after three minutes, after which automatic handoffs stay off in that session until it restarts, and `/handoff started but has not finished` after twenty, which usually means a permission prompt is waiting. When a handoff produces a file, the mod records that file name in its store under the session id. At session start it names `this session's handover: <name>` when that record still points at a file in the folder. Otherwise it logs `no handover recorded for this session. Newest in this folder, possibly another session's: <name>`, because every session in a folder shares it (jl.4). It never reads the file.

### A recorded warming ping

![Real keepwarm status showing a 75k-token cache read at $0.02](site/assets/keepwarm-receipt.png)

Sonnet 5, 16 September 2026: the status reported **75k tokens read at $0.02**. Nothing appeared in the conversation during the live run. This capture used the one-minute testing interval on 2.0.0; its card's $0.45 rewrite estimate used an older Sonnet price row, versus $0.30 for the same context with the current row. The two-cent ping is a receipt for that session, not a fixed price.

## Why a short message can cost so much

When the cached prefix expires, even “give me a recap” can trigger a rewrite of the old context before the answer. Cache Tax's Fable 5.1 price row compares a $20 one-hour write with a $0.25 cache read per million tokens: 80x per token, not 80x total savings. See the [pricing assumptions](#cost-and-the-plan-limit-question) and [Anthropic's price table](https://platform.claude.com/docs/en/about-claude/pricing).

[Watch the 23-second overview](docs/assets/cache-cost-explainer.mp4). Its designed scenes label Fable 5.1 list prices; every terminal and status-line pixel comes from the real refusal recording and keep-warm receipt above. The refusal was recorded on 2.1.1 and the keep-warm crop on 2.0.0.

New to caching? [Anthropic explains how Claude Code uses it](https://code.claude.com/docs/en/prompt-caching).

## Commands

    /keepwarm               keep warm for twelve hours
    /keepwarm 90m           keep warm for a window of your own (also 2h30m, 6h)
    /keepwarm always        keep every session warm until twelve hours after its last turn, handing off ten minutes before, remembered across sessions
    /keepwarm 6h every 2m   pinging every two minutes; a testing knob, 1m to 59m, forgotten after this window (with always on, at your next turn)
    /keepwarm status        the warming window, next ping and last receipt
    /keepwarm off           stop this session only; new sessions still start twelve hours
    /keepwarm always off    stop starting a window in new sessions (always is on by default in jl.3)
    /keepwarm idle-handoff off|on   the idle handoff after 50 minutes with no window, remembered across sessions
    /cache-tax              the card
    /cache-tax guard warn   show the price and send (the hook's default)
    /cache-tax guard refuse drop a cold send once, the resend goes through (this mod's default)

The refusal, verbatim:

    cache-tax: the prompt cache went cold 2h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Send it again to pay it, and keepwarm will then hold the cache for 3h00m. Or /clear and start from a note.

The figure is an upper bound. The context count the engine reports for a resumed session is the last response's input, cache read, cache write and output together, and the resume payload carries no separate output count to take off; on one 15-day-old session the refusal said 330,316 tokens and $6.61 and the write that followed was 314k tokens, $6.28.

While keepwarm is armed, the terminal and Desktop Code tab show a row above the prompt with the Cache Tax cube. Its lid is green for warm, orange for cold, and grey before the first turn or after compaction. The bold state label matches; the timer and receipt text use normal weight. Ghostty and kitty can draw the image; other terminals show `[>]` in its place. A nonempty `NO_COLOR` selects a bold text icon and an uncolored state label. The row also says `warm`, `cold` or `unknown`, so color is never the only signal. These states use the same one-hour clock as `/cache-tax`; they are estimates, not a live server cache check.

The row includes the warming window, next ping and last readback. A stopped loop shows a neutral symbol and its reason. `/keepwarm off` or an expired window removes the row. Surveys temporarily take priority, and other mods' content stays in the band. Sessions without this band retain the plain status text.

The cube follows Claude's light or dark theme. Its terminal image also has a contrasting edge for terminal backgrounds that differ from that setting. The embedded assets come from the website's official SVGs; maintainers can regenerate them with `python3 tools/generate-status-icons.py` and `rsvg-convert` installed. No image files are read or fetched at runtime.

The mod reads the theme and `NO_COLOR` once when the session starts. Accepted theme changes update the icon immediately; ordinary redraws do not reread either setting. Set `NO_COLOR` before starting the session.

## Both forms installed

The hook and the mod share a name and a job, so having both means two guards on every cold send. The mod checks at session start whether the hook's `/cache-tax:status` command exists and says so once. Keep one guard. The hook remains an option for people who prefer settings hooks. Before uninstalling it, check your status line: the 🧊 row wired to `cache-tax.js` comes from the hook's files. This mod draws above the prompt while keepwarm is armed; it does not replace your shell status line.

## What it can reach

Validated on Claude Code 2.1.289:

    ❯ ./register.ts hooks: config.set{key=theme}, ui.render{component=AbovePrompt}, session.start, classic.SessionStart, command.run{command=keepwarm}, command.run{command=cache-tax}, prompt.submit, turn.start, turn.step, turn.complete, session.compact
    ❯ ./register.ts calls: $.clock.after, $.clock.now, $.command.list, $.command.register, $.command.run (via handoff), $.config.list, $.env.get, $.fs.list (via handoverNames, noticeHandover, reportHandoff), $.model.fork (via ping), $.session.cwd (via handoff, noticeHandover), $.session.id, $.session.model, $.session.usage, $.store.delete (via prune, startWindow, stop), $.store.get, $.store.set, $.ui.invalidate, $.ui.log, $.ui.resolve, $.ui.status
    ❯ ./register.ts env reads: NO_COLOR

Reach L2, drives Claude. Sees every prompt you type, every model request's timing and every answer's token counts.

    Threat model for cache-tax (reach L2, drives Claude)
    1. Reads:    of each prompt, whether it starts with a slash and nothing else (the text is passed on untouched, never kept, never logged); the time; the token counts and model id the engine already holds on turn.complete and on the fork's reply; the resume fields Claude Code computes for settings hooks; the command list, the session id and, when a resumed session's fields carry no model id, the session's model once at start; the session's working folder, listed by name only (never a file's contents) at start and around a handoff to name the newest handover and spot the new one; of a submission from a plugin, whether it is this mod's own `/handoff keepwarm`; from its own $.store, the keepwarm deadline, the ping period and the name of the handover the session's handoff wrote, all keyed by session id, plus the global always switch, guard mode and idle handoff switch
    2. Runs:     one $.model.fork per idle stretch inside a keepwarm window, one per ping period (50 minutes unless the testing knob set it, floor 1 minute), never outside the window, never onto a cache the mod already knows is cold, never after a readback that read nothing or wrote at least a tenth of what it read; and at most once per window, at the ping slot after a window that ended on a warm cache, the slash command named exactly `handoff` with the argument `keepwarm`, if one is listed, as a full main-session turn with whatever tools that skill allows, unattended; and, with no window and the idle switch on, the same command at most once per idle stretch, 50 minutes after the last request, in a conversation of 200,000 live context tokens or more
    3. Sends:    nothing leaves the machine except the fork, an API request over the session's own transcript with a fixed one-line prompt, and the `/handoff` turn, whose requests and tool calls are the skill's own
    4. Persists: in $.store, the keepwarm deadline and the ping period under this session's id (with always on, rewritten after each turn), and the always switch, the guard mode and the idle handoff switch (`idleHandoff`, stored only when off) for every session; a window that has ended is deleted at stop and at this session's next start, together with the bare keys of a 2.1.0 store; another session's keys are never deleted here, because a read followed by a delete cannot be made atomic against that session renewing its window, so a session that armed keepwarm and never came back leaves two small keys behind; the session's cold-write tally lives in memory and dies with the session
    5. Hostile input: the only text it parses is the argument of its two commands, matched against a duration regex and five literals; of the prompt text only the first non-blank character is inspected, for a slash; tool results and files never reach a branch; the fork's prompt is a constant, so nothing crafted can be sent through it; a refusal only ever drops the user's own message, and the resend is unconditional; if a hook throws, the engine skips it and the message enters unguarded, with one dim line

## Cost and the plan-limit question

Prices are the list table, where Fable 5.1 reads at $0.25, writes the 1h tier at $20 and answers at $50 per million tokens; Sonnet 5 has its own row ($0.20, $4, $10). On an API key the arithmetic is plain. A ping bills the cache read, its own few uncached tokens at the base rate, and whatever the model says back at the output rate; the displayed ping cost counts all of it, since a fork takes no output cap and a model at high effort may think before it says "warm". A comeback after the lapse is a write. The card prints the read-only upper bound for your model, 80 pings on Fable 5.1, with the idle that covers at the current ping period; a real ping costs a little more than a read, so the true break-even sits below that number. On a subscription the dollars are a yardstick, not the bill, and how a cache read weighs against the 5-hour and weekly limits is not documented anywhere I could find. Watch the rate-limit row of your status line during the first window.

## Limits

- Mods require Claude Code 2.1.287+. They are on by default, but local settings, safe mode or organization policy can prevent them from loading. See [mod controls](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off).
- The 50-minute schedule needs a one-hour main cache. Included subscription usage has it by default. Other billing paths need [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) set to `"1h"`.
- One transcript-verified return at the default interval, Fable 5.1 on a subscription, 19 September 2026: `/keepwarm` armed at minute 42 of a break, the ping fired at minute 50 and read 157k, and the message sent at minute 62 read 156,886 tokens from cache and wrote 2,255. Claude Code's own cache countdown reset to 58 minutes after the ping, so the fork carried the one-hour TTL. One run, one configuration: it shows the ping kept that cache alive past the hour, not net savings for every setup. Claude Code documents forks in its non-main request bucket, normally five minutes. In this run, the fork still read the one-hour session prefix and reset the native countdown. That is observed behavior in one configuration, not proof that every provider handles the buckets identically.
- A ping that reads warm proves the cache was warm then. Prefix changes can invalidate the cache regardless of time. The exact effect depends on the model and when Claude Code applies the change; see [Claude Code's cache behavior](https://code.claude.com/docs/en/prompt-caching).
- Resume fields let the guard check the first ordinary send after resuming. If those fields are absent, the first turn seeds its clock and context.
- The refusal's token count is an upper bound: it is the context the engine reports for the last response, which on a resume includes that response's output, and the mod has no separate output count to subtract.
- The cold-write tally is per session and in memory; /clear empties it.
- Context size is the engine's live window figure. A turn's own usage is its responses summed, which on a ten-step turn is ten reads of the context, so it is only the fallback where the host reports no live figure.

## Local development

From a local checkout, load it for one session:

    claude --plugin-dir .

To keep it installed, use the [marketplace commands](#install).

## Prove it on your own session

The mock-clock tests prove the timer, the guard and the scoring, not that a fork hits the main cache. One ping proves that, and it costs a cache read plus the answer. In any warm session:

    > Reply with one word: ready
    > /keepwarm 1h every 1m

Watch the row above the prompt after a minute, or the plain status text on other surfaces. `last ping read 20k $0.01` reports the fork's readback. `keepwarm stopped: the ping read ... and wrote ...` means the readback did not meet the warm threshold; the loop has stopped. `API busy, ping retry 1 of 3` means a 429, 529 or 5xx is being retried; the loop stops if the API is still busy after three retries or a minute before the cache goes cold. `nothing to fork yet` means the process has no conversation to fork, as after a restart; the window waits for your next message. Any other API error, an interruption or an empty reply stops the loop with a reason. Older engines that return null show a combined cold-snapshot or API-failure message. Finish with `/keepwarm off`. This short check establishes a cache read, not retention across the default 50-minute interval.

## Tests and typecheck

Run from the repository root:

```sh
claude plugin validate .claude-plugin/plugin.json
claude plugin test .
```

The [137 tests](tests/register.test.ts) use a mock clock and engine. They cover:

- **Guard:** refuse once and resend, warn mode, slash commands, small contexts, prompts nobody typed, resume seeding and cold-write scoring.
- **Warming:** command defaults and refused windows and periods, always/off, always after `/clear`, always rolling from the last turn, idle resets, usage-based stopping, cold-window expiry and delayed timers after sleep.
- **Session state:** isolated store keys, restored windows, legacy cleanup, clear/compaction resets and subagent isolation.
- **Pricing and display:** a row for every listed model, the Haiku 5.5 long-prompt tier priced per request, Opus 4 and 4.1 apart from Opus 4.5, output and uncached input costs, context counts, duration formatting and the read-only break-even figure.
- **Indicator:** terminal images and desktop SVGs, theme selection, warm/cold transitions, resume, compaction, clear, expiry, surveys, other mods' content, text alternatives and `NO_COLOR` fallback.
- **Preferences:** one read per session, immediate theme updates, denied changes and the effective theme returned by the settings writer.
- **Fork failures:** a busy API is retried while the cache is warm, a retry that wakes too late is dropped, nothing to fork waits for the next turn, one ping is out at a time, a reply that lands after a request, `/clear` or compaction is discarded, and other failures and the null result returned by older releases stop without retrying.

The render tests check the element tree, not native terminal or desktop pixels. They do not validate server-side cache retention. See [the live check](#prove-it-on-your-own-session).

### Typecheck

Load this checkout with `claude --plugin-dir .` to generate declarations beside the plugin. Then, from the repository root:

```sh
npx -p typescript tsc -p .
```

Generated declarations live in `.claude-plugin/types/`. Keep them untracked.

## This fork

A fork of [karanb192/cache-tax](https://github.com/karanb192/cache-tax). Everything documented above still applies. Branch `main` tracks upstream; the additions live on `jl`, which is this repository's default branch.

**Window-end handoff (jl.1).** When a keepwarm window ends on a warm cache, the mod runs `/handoff keepwarm` at the slot the next ping would have taken, while the cache can still be read. This is a port of [pacaya](https://github.com/pacaya/cache-tax)'s window-end handoff onto 2.3.0, with an always-loop guard and the single-flight and admission checks described above.

**Idle handoff (jl.2).** With no window armed and `always` off, a conversation at 200,000 live context tokens or more gets one `/handoff keepwarm` after 50 idle minutes, in place of Claude Code's idle compaction.

**Changed defaults (jl.3, jl.4).** Windows run twelve hours rather than six, `always` is on by default, and a session names its own recorded handover at start.

Both handoff features need a slash command named exactly `handoff`. Without one, windows end exactly as they do upstream and nothing else changes. A skill that works with this fork is at [Linkaloon/handoff](https://github.com/Linkaloon/handoff).

### Install this fork

    claude plugin marketplace add Linkaloon/cache-tax
    claude plugin install cache-tax@jl-mods

Restart Claude Code or run `/reload-plugins`. For the handover features, add the skill as well:

    git clone https://github.com/Linkaloon/handoff ~/.claude/skills/handoff

To go back to upstream, run `claude plugin install cache-tax@claude-code-mods`.

### Credit

cache-tax is by [Karan Bansal](https://github.com/karanb192), MIT, and this fork keeps that licence. The window-end handoff is [pacaya](https://github.com/pacaya/cache-tax)'s design, ported here rather than cherry-picked, so it does not appear in this repository's history under their name. The idle handoff, the tests around both, and the changed defaults are mine.
