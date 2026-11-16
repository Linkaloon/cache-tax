import type { EngineInterface, FsEntry, PromptSubmitInput, PromptSubmitResult, Register, TurnCompleteInput } from 'claude-code'
import { statusIcons } from './status-icons'

const TTL_MS = 60 * 60 * 1000
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const MAX_RETRIES = 3
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 12 * 60 * 60 * 1000
// With always on, the window-end handoff runs this long before the deadline, while the last ping still holds the cache.
const HANDOFF_LEAD_MS = 10 * 60 * 1000
const BIG_TOKENS = 50000
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'deadline'
const KEY_EVERY = 'every'
const KEY_GUARD = 'guard'
const KEY_ALWAYS = 'always'
const HANDOFF_COMMAND = 'handoff'
const HANDOFF_ARGS = 'keepwarm'
const PLUGIN_NAME = 'cache-tax'
const HANDOFF_START_MS = 3 * 60 * 1000
const HANDOFF_FINISH_MS = 20 * 60 * 1000
const IDLE_HANDOFF_MS = 50 * 60 * 1000
const IDLE_HANDOFF_TOKENS = 200000
const KEY_IDLE = 'idleHandoff'
const KEY_HANDOVER = 'handover'
const KEEPWARM_HANDOVER = /^\d{4}-\d{2}-\d{2}_\d{4}(_\d+)? - keepwarm_handover\.md$/
const ANY_HANDOVER = /^\d{4}-\d{2}-\d{2}_\d{4}(_\d+)? - (keepwarm_)?handover\.md$/

// Prompts no person sent, so nobody could send them again after a refusal. Every
// other origin, including sdk, unclassified and the owner's own Slack or channel
// messages, may carry a person's words and keeps the guard.
const UNATTENDED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer', 'observer-activity'])

const LONG_PROMPT_TOKENS = 100000

// $ per million tokens, [cache read, 1h cache write, output], list prices October 2026.
// More specific families first: a model id takes the first row it matches.
const PRICES: Array<[string | RegExp, number, number, number]> = [
  ['fable-5-1', 0.25, 20, 50],
  ['mythos-5-1', 0.25, 20, 50],
  ['fable-5', 1, 20, 50],
  ['mythos-5', 1, 20, 50],
  ['opus-5-5', 0.2, 8, 20],
  ['opus-5', 0.5, 10, 25],
  // Opus 4 and 4.1 in every spelling (claude-opus-4-1-20250805, claude-opus-4@20250514, the -0 and -1 aliases), never Opus 4.5 and later.
  [/opus-4(?:-[01])?(?:$|[^-\d]|-20\d{6})/, 1.5, 30, 75],
  ['opus-4', 0.5, 10, 25],
  ['sonnet-5-5', 0.1, 4, 10],
  ['sonnet-5', 0.2, 4, 10],
  ['sonnet', 0.3, 6, 15],
  ['haiku-5-5', 0.01, 0.2, 0.5],
  ['3-5-haiku', 0.08, 1.6, 4],
  ['haiku-3-5', 0.08, 1.6, 4],
  ['haiku', 0.1, 2, 5],
]

// A request whose prompt, cache reads and writes included, is over 100k tokens pays these instead.
const LONG_PRICES: Array<[string, number, number, number]> = [
  ['haiku-5-5', 0.05, 1, 2.5],
]

type PingRecord = { at: number; read: number; write: number; usd: number | null; warm: boolean }
type Miss = { at: number; tokens: number; usd: number | null }
type GuardMode = 'refuse' | 'warn'

// One /handoff keepwarm from dispatch to its turn's end. queued: sent, not yet at prompt.submit. admitted: through
// the gate, its turn not yet started. running: its turn claimed. cancelled: queued when an off, /clear, compaction
// or the start deadline came; kept so the gate refuses it if it still arrives.
export type Handoff = {
  token: number
  kind: 'window' | 'idle'
  idle: IdleSched | null
  phase: 'queued' | 'admitted' | 'running' | 'cancelled'
  ambiguous: boolean
  from: number
  windows: number
  dir: string
  before: Set<string> | null
  turnId: string | null
  timers: Array<{ cancel: () => void }>
}

// The idle handoff's owner, from its timer to its turn's end. Only state moves, and only forward; the rest is
// what the stretch looked like when it was scheduled, so anything that changed since refuses it.
export type IdleSched = {
  gen: number
  from: number
  windows: number
  offs: number
  at: number
  state: 'scheduled' | 'preparing' | 'queued' | 'admitted' | 'running'
  timer: { cancel: () => void } | null
}

export type State = {
  hasBand: boolean
  sid: string
  deadline: number
  every: number
  always: boolean
  // /keepwarm off in this session: always stops rolling here until a window is armed again. New sessions are unaffected.
  sessionOff: boolean
  lastRequestAt: number
  lastModel: string | null
  ctx: number
  compacted: boolean
  guard: GuardMode
  ackedAt: number
  coldWritePending: boolean
  misses: Miss[]
  pending: { cancel: () => void } | null
  handoffAt: number
  handoff: Handoff | null
  handoffToken: number
  windows: number
  last: PingRecord | null
  stopped: string | null
  waitForTurn: boolean
  retries: number
  retryReason: string
  gen: number
  tick: number
  offs: number
  turnOffs: number | null
  inFlight: boolean
  stepWrites: { usd: number; priced: boolean } | null
  stepCost: { usd: number; priced: boolean } | null
  idleHandoff: boolean
  idleRev: number
  idleQ: Promise<void>
  ctxLive: boolean
  turnSeen: boolean
  idleDone: boolean
  inTurn: boolean
  ending: number
  windowPreparing: number
  stalled: boolean
  windowPrepToken: number
  idle: IdleSched | null
  idleGen: number
}

function priceOf(model: string | null, promptTokens: number): [number, number, number] | null {
  const m = (model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  if (promptTokens > LONG_PROMPT_TOKENS) {
    for (const [family, read, write, output] of LONG_PRICES) if (m.includes(family)) return [read, write, output]
  }
  for (const [family, read, write, output] of PRICES) {
    if (typeof family === 'string' ? m.includes(family) : family.test(m)) return [read, write, output]
  }
  return null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function fmtUsd(usd: number | null): string {
  return usd == null ? 'n/a' : '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

function fmtTok(n: number): string {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
}

function coldUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[1] / 1e6 : null
}

function warmUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[0] / 1e6 : null
}

/** Everything a fork bills: the cache read, any cache write, uncached input at the base rate (half the 1h write rate), and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, price: [number, number, number]): number {
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + u.input_tokens * price[1] / 2 + u.output_tokens * price[2]) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  if (!price || s.ctx <= 0) return null
  return Math.floor(price[1] / price[0])
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && !s.compacted && now - s.lastRequestAt >= TTL_MS
}

function guardText(s: State, now: number): string {
  const price = priceOf(s.lastModel, s.ctx)
  const rate = price ? `$${price[1]}/MTok` : 'the cache-write rate'
  const warm = warmUsd(s)
  return `the prompt cache went cold ${fmtDuration(now - s.lastRequestAt - TTL_MS)} ago. Sending this re-writes ` +
    `up to ${s.ctx.toLocaleString('en-US')} tokens at ${rate} = ${fmtUsd(coldUsd(s))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.ctx = 0
  s.lastRequestAt = 0
  s.compacted = false
  s.ackedAt = 0
  s.coldWritePending = false
  s.misses = []
  s.waitForTurn = false
  s.stepWrites = null
  s.stepCost = null
  s.ctxLive = false
  s.turnSeen = false
  s.idleDone = false
  s.inTurn = false
  cancelQueued(s)
  invalidateIdle(s)
  outdate(s)
  disarm(s)
}

/** Applies a resumed session's fields to the state; returns the line to log, if any. */
export function seedFromResume(s: State, e: ResumeFields, now: number): string | null {
  if (e.source !== 'resume' && e.source !== 'fork') return null
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.seconds_since_last_response === 'number') s.lastRequestAt = now - e.seconds_since_last_response * 1000
  if (typeof e.model === 'string') s.lastModel = e.model
  s.compacted = false
  s.ctxLive = false
  if (e.prompt_cache_likely_expired !== true || s.ctx < BIG_TOKENS) return null
  const usd = typeof e.estimated_cache_write_usd === 'number' ? fmtUsd(e.estimated_cache_write_usd) : fmtUsd(coldUsd(s))
  return `resuming cold. The first message re-writes ${s.ctx.toLocaleString('en-US')} tokens, about ${usd}. /clear and paste a summary if you only need the conclusions.`
}

function fmtClock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function statusText(s: State, now: number): string | undefined {
  const base = keepwarmText(s, now)
  const idle = idleText(s)
  if (!idle) return base
  return base ? `${base} · ${idle}` : idle
}

/** The idle owner's appointment while it is still to come, then its phase; never a time that has passed. */
function idleText(s: State): string {
  const o = s.idle
  if (!o) return ''
  if (o.state === 'scheduled') return `idle handoff at ${fmtClock(o.at)}`
  if (s.handoff?.idle === o && s.handoff.phase === 'cancelled') return 'idle handoff cancelled, waiting for its refusal'
  return `idle handoff ${o.state}`
}

function keepwarmText(s: State, now: number): string | undefined {
  if (s.stopped) return `keepwarm stopped: ${s.stopped}`
  if (s.handoffAt) return `keepwarm window ended · handoff at ${fmtClock(s.handoffAt)}`
  if (!s.deadline) return undefined
  const pingText = s.last ? ` · last ping read ${fmtTok(s.last.read)} ${fmtUsd(s.last.usd)}` : ''
  const nextText = !s.lastRequestAt ? ' · waiting for the first turn'
    : s.compacted ? ' · waiting for the first turn after compaction'
    : isCold(s, now) ? ` · cold now, first ping ${fmtDuration(s.every)} after the next turn`
    : s.waitForTurn ? ' · nothing to fork yet, first ping after the next turn'
    : s.retries ? ` · API busy, ping retry ${s.retries} of ${MAX_RETRIES}`
    : ` · ping in ${fmtDuration(s.lastRequestAt + s.every - now)}`
  return `keepwarm ${fmtDuration(endAt(s) - now)} left${s.always ? ' before the handoff' : ''}${nextText}${pingText}`
}

function updateStatus($: EngineInterface, s: State, now: number) {
  if (s.hasBand) $.ui.invalidate('ui.render')
  else $.ui.status(statusText(s, now))
}

/** When the window stops pinging: with always on, ten minutes before the deadline, so the handoff runs inside the window. */
function endAt(s: State): number {
  return s.always ? s.deadline - HANDOFF_LEAD_MS : s.deadline
}

/** Cancels the timer. Every new timer is set right after this, so the tick also says the schedule changed. */
function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
  s.tick++
  s.handoffAt = 0
}

/** Outdates any ping in flight: /clear, a resume, compaction or stop replaced the state it was sent for. Re-arming or extending the window does not, so a ping out at that moment still counts; a main request outdates it through the request clock. */
function outdate(s: State) {
  s.gen++
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The always switch and the guard mode stay global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

function handoverKey(s: State): string {
  return `${KEY_HANDOVER}:${s.sid}`
}

/** Clears this session's own dead window and the bare keys a store written before 2.1.1 still holds. Other sessions' keys are never touched: a read followed by a delete cannot be made atomic against their renewal. */
async function prune($: EngineInterface, s: State, now: number) {
  for (const key of [KEY_DEADLINE, deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (deadline === undefined) continue
    if (typeof deadline === 'number' && deadline > now) continue
    await $.store.delete(key)
    await $.store.delete(KEY_EVERY + key.slice(KEY_DEADLINE.length))
  }
}

async function stop($: EngineInterface, s: State, why: string | null, forgetAlways = false) {
  // Set before any await, so a window being opened at the same moment sees the off and does not write itself back.
  if (forgetAlways) {
    s.always = false
    s.offs++
  }
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  s.retries = 0
  outdate(s)
  disarm(s)
  await $.store.delete(deadlineKey(s))
  await $.store.delete(everyKey(s))
  if (forgetAlways) await $.store.set(KEY_ALWAYS, false)
  updateStatus($, s, await $.clock.now())
}

async function arm($: EngineInterface, s: State) {
  // A turn or compaction after the window ended cancels its pending handoff, and the row with it.
  const handingOff = s.handoffAt > 0
  disarm(s)
  s.retries = 0
  if (!s.deadline) {
    if (handingOff) updateStatus($, s, await $.clock.now())
    return
  }
  const now = await $.clock.now()
  // A timer set while the clock was read, such as a retry, is replaced here, never left running beside this one;
  // from this line to the assignment below nothing awaits.
  disarm(s)
  s.retries = 0
  if (now >= endAt(s)) return endWindow($, s, now)
  // A cold window still needs expiry cleanup, but must not send a model request.
  if (s.lastRequestAt && !s.compacted && !isCold(s, now)) {
    const untilCold = s.lastRequestAt + TTL_MS - now
    // Waiting for a turn sends nothing, but wakes when the cache goes cold so the row says so.
    if (s.waitForTurn) s.pending = $.clock.after(Math.min(endAt(s) - now, untilCold), () => { void arm($, s) })
    else {
      const delay = Math.min(endAt(s) - now, untilCold, Math.max(1000, s.lastRequestAt + s.every - now))
      s.pending = $.clock.after(delay, () => { void ping($, s) })
    }
  } else {
    s.pending = $.clock.after(endAt(s) - now, () => { void arm($, s) })
  }
  updateStatus($, s, now)
}

async function ping($: EngineInterface, s: State) {
  s.pending = null
  if (!s.deadline) return
  const tick = s.tick
  const now = await $.clock.now()
  // A timer set or cancelled while the clock was read (an extension, a retry, a turn) owns the window now;
  // if that left no timer, a window still open is armed again rather than left without one.
  if (s.tick !== tick) return s.pending || s.inFlight ? undefined : arm($, s)
  // One fork at a time: the one already out re-arms when it settles. Checked after the await, and set
  // below with no await in between, so two timers can never both send.
  if (s.inFlight) return
  if (now >= endAt(s)) return arm($, s)
  if (isCold(s, now)) return arm($, s)
  if (s.compacted || s.waitForTurn || !s.lastRequestAt) return arm($, s)
  // A request since this timer was set moved the clock; schedule from it.
  if (now - s.lastRequestAt < s.every - 1000) return arm($, s)
  // A host that slept past a retry's slot must not send it inside the last minute.
  if (s.retries && now >= s.lastRequestAt + TTL_MS - MIN_PING_MS) return stop($, s, s.retryReason + afterRetries(s.retries))
  const gen = s.gen
  const sentAt = s.lastRequestAt
  s.inFlight = true
  const sent = await $.model.fork({ prompt: PING_PROMPT }).then(reply => ({ reply }), (err: unknown) => ({ err }))
  const at = await $.clock.now()
  s.inFlight = false
  // Checked after the last await. A stop, /clear, resume or compaction, or a main request that moved the
  // cache clock, replaced what this fork was sent for: its reply is dropped and the window armed afresh.
  if (gen !== s.gen || s.lastRequestAt !== sentAt) return s.pending ? undefined : arm($, s)
  if ('err' in sent) return stop($, s, `the ping failed, ${sent.err instanceof Error ? sent.err.message : String(sent.err)}`)
  const reply = sent.reply
  if (reply === null) return stop($, s, 'the engine did not send the ping, either the snapshot was cold or the API call failed')
  if (reply.isAnswered === false) {
    // A restarted process has no conversation to fork until its first turn; the window waits for one instead of ending.
    if (reply.reason === 'nothing-to-fork') {
      s.waitForTurn = true
      return arm($, s)
    }
    const reason = reply.reason === 'api-error' ? `the API call failed${reply.status === null ? '' : ` (${reply.status})`}`
      : reply.reason === 'aborted' ? 'the ping was interrupted'
      : 'the ping returned no text'
    // A busy or failing API is usually brief; retry while a ping can still land a minute before the cache goes cold.
    if (reply.reason === 'api-error' && (reply.status === null || reply.status === 429 || reply.status >= 500)) {
      const wait = MIN_PING_MS * 2 ** s.retries
      if (s.retries < MAX_RETRIES && at + wait < Math.min(endAt(s), s.lastRequestAt + TTL_MS - MIN_PING_MS)) {
        s.retries++
        s.retryReason = reason
        // Replaces any timer set while the fork was out, such as a window extension's, so only the retry fires.
        disarm(s)
        s.pending = $.clock.after(wait, () => { void ping($, s) })
        updateStatus($, s, at)
        return
      }
    }
    return stop($, s, reason + afterRetries(s.retries))
  }
  const u = reply.usage
  const price = priceOf(s.lastModel, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
  // A warm ping reads the prefix and writes only its own message; a write of a tenth of the read or more means the prefix broke.
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  const usd = price ? pingUsd(u, price) : null
  s.last = { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, usd, warm }
  if (!warm) return stop($, s, `the ping read ${fmtTok(u.cache_read_input_tokens)} and wrote ${fmtTok(u.cache_creation_input_tokens)} tokens (${fmtUsd(usd)}), the cache was already gone`)
  s.lastRequestAt = now
  await arm($, s)
}

function afterRetries(n: number): string {
  return n ? ` after ${n} ${n === 1 ? 'retry' : 'retries'}` : ''
}

async function hasHandoff($: EngineInterface): Promise<boolean> {
  return (await $.command.list()).some(c => c.name === HANDOFF_COMMAND)
}

/** A window that ends on a warm cache runs /handoff at the slot its next ping would have taken, while the cache can still be read; otherwise it just stops. */
async function endWindow($: EngineInterface, s: State, now: number) {
  // Nothing idle is scheduled or sent while the window decides whether it hands off.
  // A count, not a flag: a newer window can end while an older decision still awaits, and each clears only its own.
  s.ending++
  let scheduled = false
  try {
    scheduled = await decideWindowHandoff($, s, now)
  } finally {
    s.ending--
  }
  if (!scheduled) await reconcileIdle($, s)
}

async function decideWindowHandoff($: EngineInterface, s: State, now: number): Promise<boolean> {
  const from = s.lastRequestAt
  // An always window ends ten minutes early, so its handoff goes now; any other goes at the slot its next ping would have taken.
  const at = s.always ? now : from + s.every
  const warm = from > 0 && !s.compacted && !isCold(s, now) && at < from + TTL_MS
  const offs = s.offs
  await stop($, s, null)
  const tick = s.tick
  // After a stall no automatic handoff of either kind runs again in this process.
  if (!warm || s.stalled || !(await hasHandoff($))) return false
  // A window opened, an off, a compaction or a timer set while the command list was read owns the schedule now.
  if (s.tick !== tick || s.offs !== offs || s.deadline || s.pending || s.compacted) return false
  s.handoffAt = at
  const windows = s.windows
  // Every cancel or new timer moves the tick, so a callback delivered after either is not this schedule's.
  const mine = s.tick
  s.pending = $.clock.after(Math.max(1000, at - now), () => {
    if (s.tick !== mine) return
    s.pending = null
    s.handoffAt = 0
    // Holds off the idle handoff until this one is sent or abandoned; only this invocation's token clears it.
    const prep = ++s.windowPrepToken
    s.windowPreparing = prep
    void handoff($, s, { kind: 'window', from, offs, windows, idle: null, prep })
  })
  updateStatus($, s, now)
  return true
}

/** Why no idle handoff may be scheduled or sent now, or null when it may. With `sched`, also whether that owner still stands. */
export function idleBlock(s: State, now: number, sched?: IdleSched): string | null {
  if (sched) {
    if (s.idle !== sched) return 'superseded'
    if (s.lastRequestAt !== sched.from) return 'a request came in'
    if (s.windows !== sched.windows) return 'a window opened'
    if (s.offs !== sched.offs) return 'keepwarm off'
  }
  if (!s.idleHandoff) return 'off'
  if (s.always) return 'always is on'
  if (s.deadline) return 'a keepwarm window is armed'
  if (s.stalled) return 'automatic handoffs are off after a stalled handoff (until restart)'
  if (s.ending > 0) return 'a window is ending'
  if (s.handoffAt || s.windowPreparing) return 'a window-end handoff is pending'
  const h = s.handoff
  if (h && !(sched && h.kind === 'idle' && h.idle === sched)) {
    return h.phase === 'cancelled' ? 'a cancelled handoff holds the slot (after a stall, until restart)' : `a handoff is ${h.phase}`
  }
  if (!s.turnSeen) return 'waiting for a turn in this session'
  if (s.compacted) return 'compacted'
  if (s.inTurn) return 'a turn is in progress'
  if (s.idleDone) return 'done this stretch'
  if (!s.ctxLive) return 'context size unknown'
  if (s.ctx < IDLE_HANDOFF_TOKENS) return 'context under 200k'
  if (!s.lastRequestAt || now >= s.lastRequestAt + TTL_MS - MIN_PING_MS) return 'too close to the cache going cold'
  return null
}

/** Releases an owner that will not run. A newer stretch, opened by a request while it held the slot, then gets its own;
 *  the same stretch never retries, so a missing command or a refusal cannot loop. */
function abandonIdle($: EngineInterface, s: State, o: IdleSched) {
  if (s.idle !== o) return
  releaseIdle(s, o)
  afterRelease($, s, o.from)
}

/** After any handoff that held the slot is gone without running: reconcile only if a request came in since `from`. */
function afterRelease($: EngineInterface, s: State, from: number) {
  if (s.lastRequestAt !== from) void reconcileIdle($, s)
}

function releaseIdle(s: State, o: IdleSched) {
  if (s.idle !== o) return
  o.timer?.cancel()
  o.timer = null
  s.idle = null
}

/** An off, a switch off, /clear, compaction or a new window: a scheduled or preparing owner goes, a queued one is cancelled for the gate to refuse, an admitted or running one is left alone. */
function invalidateIdle(s: State) {
  const o = s.idle
  if (!o) return
  if (o.state === 'scheduled' || o.state === 'preparing') releaseIdle(s, o)
  else if (o.state === 'queued' && s.handoff?.idle === o && s.handoff.phase === 'queued') s.handoff.phase = 'cancelled'
}

/** Sets, moves or removes the idle timer. Never touches an owner past scheduled, nor any window timer. */
async function reconcileIdle($: EngineInterface, s: State) {
  if (s.idle && s.idle.state !== 'scheduled') return
  const prev = s.idle
  const gen = ++s.idleGen
  const now = await $.clock.now()
  // A later call, or the timer moving the owner to preparing, owns it now; from here to the assignment nothing awaits.
  if (s.idleGen !== gen || s.idle !== prev || (s.idle && s.idle.state !== 'scheduled')) return
  const why = idleBlock(s, now)
  if (prev) releaseIdle(s, prev)
  const at = s.lastRequestAt + IDLE_HANDOFF_MS
  if (!why && at < s.lastRequestAt + TTL_MS - MIN_PING_MS) {
    const sched: IdleSched = { gen, from: s.lastRequestAt, windows: s.windows, offs: s.offs, at, state: 'scheduled', timer: null }
    sched.timer = $.clock.after(Math.max(1000, at - now), () => { void fireIdle($, s, sched) })
    s.idle = sched
  }
  updateStatus($, s, now)
}

async function fireIdle($: EngineInterface, s: State, sched: IdleSched) {
  if (s.idle !== sched || sched.state !== 'scheduled') return
  sched.state = 'preparing'
  sched.timer = null
  let now: number
  try {
    now = await $.clock.now()
  } catch (err) {
    abandonIdle($, s, sched)
    $.ui.log(`the idle handoff did not run, ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  if (idleBlock(s, now, sched) || sched.state !== 'preparing') {
    abandonIdle($, s, sched)
    updateStatus($, s, now)
    return
  }
  await handoff($, s, { kind: 'idle', from: sched.from, offs: sched.offs, windows: sched.windows, idle: sched })
}

/** Runs preference reads and writes one at a time; a failure is the caller's and never blocks the next. */
function idleOp<T>(s: State, fn: () => Promise<T>): Promise<T> {
  const p = s.idleQ.then(fn)
  s.idleQ = p.then(() => {}, () => {})
  return p
}

/** Whether a handoff for the window that ended at `from` may still go: no window since, no request since, the cache warm. */
function stillDue(s: State, from: number, windows: number, now: number): boolean {
  return !s.deadline && s.windows === windows && s.lastRequestAt === from && !s.compacted && !isCold(s, now)
}

/** The handover names in `dir`, or null when it cannot be listed. */
async function handoverNames($: EngineInterface, dir: string): Promise<Set<string> | null> {
  try {
    return new Set((await $.fs.list(dir)).filter(f => KEEPWARM_HANDOVER.test(f.name)).map(f => f.name))
  } catch {
    return null
  }
}

type HandoffOwner = { kind: 'window' | 'idle'; from: number; offs: number; windows: number; idle: IdleSched | null; prep?: number }

/** Clears this invocation's preparation marker; true when it still held it. */
function endPreparing(s: State, own: HandoffOwner): boolean {
  if (!own.prep || s.windowPreparing !== own.prep) return false
  s.windowPreparing = 0
  return true
}

// The caller owns the dispatch: a window's timer passes the off and window counts as it fired, the idle owner its own.
async function handoff($: EngineInterface, s: State, own: HandoffOwner) {
  try {
    await dispatch($, s, own)
  } catch (err) {
    // A failed clock, command list or folder read before dispatch frees the idle owner rather than stranding it.
    if (own.idle) abandonIdle($, s, own.idle)
    $.ui.log(`the handoff did not run, ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    // An abandoned window handoff held off any idle schedule meanwhile, such as after a turn that came in; decide it now.
    if (endPreparing(s, own)) afterRelease($, s, own.from)
  }
}

async function dispatch($: EngineInterface, s: State, own: HandoffOwner) {
  const { from, offs, windows, idle } = own
  const drop = () => { if (idle) abandonIdle($, s, idle) }
  updateStatus($, s, await $.clock.now())
  // One at a time: a record in any phase, a cancelled one included, holds the slot.
  if (s.handoff || !(await hasHandoff($))) return drop()
  const dir = await $.session.cwd()
  const before = await handoverNames($, dir)
  const now = await $.clock.now()
  // Checked after the last await, and the record set below with none in between.
  const due = idle ? !s.handoff && idle.state === 'preparing' && idleBlock(s, now, idle) === null
    : !s.handoff && !s.stalled && s.offs === offs && stillDue(s, from, windows, now)
  if (!due) {
    drop()
    if (idle) updateStatus($, s, now)
    return
  }
  const h: Handoff = { token: ++s.handoffToken, kind: own.kind, idle, phase: 'queued', ambiguous: false, from, windows, dir, before, turnId: null, timers: [] }
  s.handoff = h
  if (idle) {
    idle.state = 'queued'
    $.ui.log(`idle handoff: running /handoff keepwarm (context ${fmtTok(s.ctx)}, idle ${fmtDuration(now - from)})`)
    updateStatus($, s, now)
  }
  h.timers.push($.clock.after(HANDOFF_START_MS, () => { void startOverdue($, s, h.token) }))
  // Sent or abandoned from here on: the record holds the slot.
  endPreparing(s, own)
  try {
    // Resolves alike whether the submission was admitted or dropped, so only a rejection says anything here.
    await $.command.run({ command: HANDOFF_COMMAND, args: HANDOFF_ARGS })
  } catch (err) {
    if (s.handoff === h && h.phase !== 'running') release(s, h)
    afterRelease($, s, h.from)
    $.ui.log(`the handoff did not run, ${err instanceof Error ? err.message : String(err)}`)
  }
}

function release(s: State, h: Handoff) {
  for (const t of h.timers) t.cancel()
  h.timers = []
  if (s.handoff === h) s.handoff = null
  if (h.idle) releaseIdle(s, h.idle)
}

/** An off, /clear or compaction stops a handoff not yet through the gate; one admitted or running can no longer be stopped. */
function cancelQueued(s: State) {
  if (s.handoff?.phase === 'queued') s.handoff.phase = 'cancelled'
}

async function startOverdue($: EngineInterface, s: State, token: number) {
  const h = s.handoff
  if (!h || h.token !== token) return
  if (h.phase === 'queued') {
    h.phase = 'cancelled'
    // Outlives the record: its late refusal frees the slot, but no idle handoff runs again in this process.
    s.stalled = true
    $.ui.log('/handoff was queued but never started; automatic handoffs are off in this session until it restarts')
  } else if (h.phase === 'admitted') $.ui.log('/handoff admitted but its turn has not started')
}

async function finishOverdue($: EngineInterface, s: State, token: number) {
  const h = s.handoff
  if (h && h.token === token && h.phase === 'running') $.ui.log('/handoff started but has not finished (a permission prompt or question may be waiting)')
}

/** The gate at the handoff's own submission: refuses one that is stale, then admits it before the engine starts its turn. */
async function admit($: EngineInterface, s: State, e: PromptSubmitInput, next: (e: PromptSubmitInput) => Promise<PromptSubmitResult>): Promise<PromptSubmitResult> {
  const h = s.handoff
  const now = await $.clock.now()
  // Read again after the await: nothing below awaits before the phase is set.
  const why = !h || s.handoff !== h ? 'no handoff was pending'
    : h.phase === 'cancelled' ? 'it was cancelled'
    : h.phase !== 'queued' ? 'one is already running'
    : s.stalled ? 'automatic handoffs are off after a stalled handoff'
    : s.deadline || s.windows !== h.windows ? 'a keepwarm window opened'
    : s.lastRequestAt !== h.from ? (h.kind === 'idle' ? 'a request came in' : 'a request came in after the window ended')
    : s.compacted ? 'the conversation was compacted'
    : isCold(s, now) ? 'the cache went cold'
    : h.kind === 'idle' && h.idle ? idleBlock(s, now, h.idle)
    : null
  if (why) {
    if (h && s.handoff === h && (h.phase === 'queued' || h.phase === 'cancelled')) release(s, h)
    // A turn that completed while this one waited could not schedule past it; it can now.
    if (h) afterRelease($, s, h.from)
    const kind = h?.kind === 'idle' ? ' (idle)' : ''
    $.ui.log(`/handoff keepwarm${kind} refused: ${why}`)
    return { drop: `cache-tax: /handoff keepwarm${kind} skipped, ${why}` }
  }
  // Admitted before next: the engine starts the turn while next is still pending.
  h!.phase = 'admitted'
  if (h!.idle) h!.idle.state = 'admitted'
  const r = await next(e)
  if (r.drop !== undefined && s.handoff === h && h!.phase === 'admitted') {
    release(s, h!)
    afterRelease($, s, h!.from)
    $.ui.log(`/handoff was refused further down: ${r.drop}`)
  }
  return r
}

function isOwnHandoff(e: PromptSubmitInput): boolean {
  return e.origin.kind === 'plugin' && e.origin.name === PLUGIN_NAME && e.command?.name === HANDOFF_COMMAND && e.command.args.trim() === HANDOFF_ARGS
}

/** Logs the handoff turn's outcome and cost, then whether a new handover file appeared. Never throws. */
async function reportHandoff($: EngineInterface, s: State, h: Handoff, e: TurnCompleteInput, steps: { usd: number; priced: boolean } | null) {
  const u = e.usage
  const outcome = e.isAborted ? 'aborted' : e.reason === 'answer' ? 'finished' : `ended (${e.reason})`
  // Each request priced at its own model and prompt length when the steps reported usage; else the turn's sum as one request.
  const price = u ? priceOf(u.model || s.lastModel, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens) : null
  // A step that could not be priced leaves the turn unpriced: the sum would price it at another request's model.
  const usd = steps ? (steps.priced ? steps.usd : null) : u && price ? pingUsd(u, price) : null
  const cost = u ? `, read ${fmtTok(u.cache_read_input_tokens)} / wrote ${fmtTok(u.cache_creation_input_tokens)} tokens, ${fmtUsd(usd)}` : ', no usage reported'
  $.ui.log(`/handoff turn ${outcome}${h.ambiguous ? ' (another prompt arrived as it started, so this may not be the handoff\'s own turn)' : ''}${cost}`)
  try {
    if (!h.before) throw new Error('the folder could not be listed before the handoff')
    const made = (await $.fs.list(h.dir)).filter(f => KEEPWARM_HANDOVER.test(f.name) && !h.before!.has(f.name) && f.kind === 'file' && !f.isLink && f.size > 0)
    if (made.length) {
      $.ui.log(made.map(f => `handover file appeared: ${f.name} (${f.size.toLocaleString('en-US')} bytes)`).join('\n'))
      // Remembered per session, so a later start names this session's own handover and not another's.
      const mine = newestFirst(made)[0]!
      try {
        await $.store.set(handoverKey(s), { dir: h.dir, name: mine.name })
      } catch (err) {
        $.ui.log(`could not record the handover for this session (${err instanceof Error ? err.message : String(err)})`)
      }
    } else $.ui.log(`no new handover file in ${h.dir}`)
  } catch (err) {
    $.ui.log(`could not check for the handover (${err instanceof Error ? err.message : String(err)})`)
  }
}

function newestFirst(files: FsEntry[]): FsEntry[] {
  return [...files].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1))
}

/** The handover this session wrote, named once at start. Every session in a folder shares it, so the newest file
 * there is often another session's: it is named only as that, never as this session's. */
async function noticeHandover($: EngineInterface, s: State) {
  try {
    const dir = await $.session.cwd()
    const found = (await $.fs.list(dir)).filter(f => ANY_HANDOVER.test(f.name) && f.kind === 'file' && !f.isLink)
    const rec = await $.store.get(handoverKey(s))
    const name = rec && typeof rec === 'object' && (rec as { dir?: unknown }).dir === dir ? (rec as { name?: unknown }).name : undefined
    if (typeof name === 'string' && found.some(f => f.name === name)) {
      $.ui.log(`this session's handover: ${name}`)
      return
    }
    // A record whose file has gone is dropped, so the store does not keep it.
    if (rec !== undefined) await $.store.delete(handoverKey(s))
    const newest = newestFirst(found)[0]
    if (newest) $.ui.log(`no handover recorded for this session. Newest in this folder, possibly another session's: ${newest.name}`)
  } catch {
    // A folder or store that cannot be read just gets no notice.
  }
}

/** The reply to an arming command; on a cold cache it says when the first ping can come. */
/** How long keepwarm holds the cache after a paid cold write: the rolling window when always is on. */
function holdMs(s: State): number {
  return s.always ? DEFAULT_WINDOW_MS : AUTO_WARM_MS
}

function armedText(s: State, now: number, windowMs: number): string {
  if (isCold(s, now)) return `keepwarm on for ${fmtDuration(windowMs)}. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn`
  return `keepwarm on for ${fmtDuration(windowMs)}, a ping ${fmtDuration(s.every)} after each idle stretch keeps the cache read, not re-written`
}

// A /keepwarm off after `offs` was read wins: the window it cancelled is not written back. A caller that awaited
// before deciding to open a window passes the count it read first.
async function startWindow($: EngineInterface, s: State, windowMs: number, every: number, offs = s.offs) {
  if (s.offs !== offs) return
  const now = await $.clock.now()
  if (s.offs !== offs) return
  const deadline = now + windowMs
  s.every = every
  s.deadline = deadline
  s.windows++
  invalidateIdle(s)
  s.stopped = null
  if (every === PING_AFTER_MS) await $.store.delete(everyKey(s))
  else await $.store.set(everyKey(s), every)
  await $.store.set(deadlineKey(s), deadline)
  if (s.offs !== offs) {
    // Remove only what this call wrote; a window armed after the off is left alone.
    if ((await $.store.get(deadlineKey(s))) === deadline) {
      await $.store.delete(deadlineKey(s))
      if (!s.deadline) await $.store.delete(everyKey(s))
    }
    return
  }
  await arm($, s)
}

function card(s: State, now: number): string {
  const lines: string[] = []
  lines.push(`${s.lastModel ?? 'model not seen yet'}`)
  if (s.compacted) lines.push('state       reset by compaction, waiting for the first turn')
  else if (!s.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(s, now)) lines.push(`state       COLD, last request ${fmtDuration(now - s.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(s.lastRequestAt + TTL_MS - now)} left`)
  lines.push(`context     ${s.ctx.toLocaleString('en-US')} tokens`)
  lines.push(`cold cost   ${fmtUsd(coldUsd(s))} to re-write it (warm turn ${fmtUsd(warmUsd(s))})`)
  const always = s.always ? ' (always)' : ''
  const idle = s.always ? `off until the next turn, which arms ${fmtDuration(DEFAULT_WINDOW_MS)} (always)` : `off (/keepwarm to arm it for ${fmtDuration(DEFAULT_WINDOW_MS)})`
  lines.push(`keepwarm    ${s.deadline || s.handoffAt ? (keepwarmText(s, now) ?? '').replace(/^keepwarm /, s.deadline ? 'on, ' : '') + always : s.stopped ? `stopped, ${s.stopped}${always}` : idle}`)
  const idleWhy = idleBlock(s, now)
  lines.push(`handoff     idle handoff ${!s.idleHandoff ? 'off (/keepwarm idle-handoff on)'
    : s.idle ? (s.idle.state === 'scheduled' ? `on, due ${fmtClock(s.idle.at)}` : `on, ${idleText(s).replace(/^idle handoff /, '')}`)
    : `on, not due: ${idleWhy ?? 'not scheduled yet'}`}`)
  const pings = breakEvenPings(s)
  if (pings != null) lines.push(`break-even  up to ${pings} pings at the read rate cost one cold write, about ${fmtDuration(pings * s.every)} of idle at one ping per ${fmtDuration(s.every)}`)
  lines.push(`guard       ${s.guard === 'refuse' ? 'refuse once (/cache-tax guard warn to only show the price)' : 'warn only (/cache-tax guard refuse to be stopped once)'}`)
  const paid = s.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(`session     ${s.misses.length} cold write${s.misses.length === 1 ? '' : 's'} paid, ${fmtUsd(paid)}`)
  return lines.join('\n')
}

export function freshState(): State {
  return {
    hasBand: false, sid: '', deadline: 0, every: PING_AFTER_MS, always: false, sessionOff: false, lastRequestAt: 0, lastModel: null, ctx: 0, compacted: false,
    guard: 'refuse', ackedAt: 0, coldWritePending: false, misses: [], pending: null, handoffAt: 0, handoff: null, handoffToken: 0, windows: 0, last: null, stopped: null,
    waitForTurn: false, retries: 0, retryReason: '', gen: 0, tick: 0, offs: 0, turnOffs: null, inFlight: false, stepWrites: null, stepCost: null,
    idleHandoff: true, idleRev: 0, idleQ: Promise.resolve(), ctxLive: false, turnSeen: false, idleDone: false, inTurn: false, ending: 0, windowPreparing: 0, stalled: false, windowPrepToken: 0, idle: null, idleGen: 0,
  }
}

export const register: Register = on => {
  const s = freshState()
  let light = false
  let noColor = false

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      light = typeof result.value === 'string' && result.value.startsWith('light')
      if (s.hasBand) $.ui.invalidate('ui.render')
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    if (!s.hasBand || e.props.hasSurvey) return rest
    const now = await $.clock.now()
    const text = statusText(s, now)
    if (!text || (s.deadline && now >= s.deadline)) return rest
    const state = s.stopped ? 'stopped' : !s.lastRequestAt || s.compacted ? 'unknown' : isCold(s, now) ? 'cold' : 'warm'
    const color = noColor ? undefined : state === 'warm' ? 'success' : state === 'cold' ? (light ? '#c15f3c' : '#d97757') : undefined
    const { Box, Text } = $.ui.resolve(e)
    const asset = statusIcons[light ? 'light' : 'dark'][state === 'warm' || state === 'cold' ? state : 'neutral']
    const icon = noColor ? Text({ bold: true, children: ['[>]'] })
      : e.surface === 'terminal' ? $.ui.resolve(e).Image({ source: { png: asset.png }, columns: 3, rows: 1, alt: '[>]' })
      : e.surface === 'desktop' ? $.ui.resolve(e).Svg({ source: asset.svg, width: 18, height: 18, alt: 'Cache Tax' })
      : Text({ color, bold: true, children: ['[>]'] })
    return Box({ flexDirection: 'column', children: [
      rest,
      Box({ flexDirection: 'row', alignItems: 'center', children: [
        Box({ flexShrink: 0, children: [icon] }),
        Text({ children: [
          ' cache-tax · ',
          Text({ color, bold: true, children: [state] }),
          ` · ${text}`,
        ] }),
      ] }),
    ] })
  })

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    s.hasBand = e.surface === 'terminal' || e.surface === 'desktop'
    if (s.hasBand) {
      const theme = (await $.config.list()).find(row => row.key === 'theme')?.value
      light = typeof theme === 'string' && theme.startsWith('light')
      noColor = Boolean(await $.env.get('NO_COLOR'))
      $.ui.status(undefined)
    }
    s.sid = await $.session.id()
    const now = await $.clock.now()
    await prune($, s, now)
    const saved = await $.store.get(deadlineKey(s))
    const savedEvery = await $.store.get(everyKey(s))
    const savedGuard = await $.store.get(KEY_GUARD)
    s.deadline = typeof saved === 'number' && saved > now ? saved : 0
    s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS && savedEvery < TTL_MS ? savedEvery : PING_AFTER_MS
    s.guard = savedGuard === 'warn' ? 'warn' : 'refuse'
    // On by default (jl.3): only /keepwarm always off stores false.
    s.always = (await $.store.get(KEY_ALWAYS)) !== false
    s.idleHandoff = (await $.store.get(KEY_IDLE)) !== false
    // Always means a fresh default window every session, whatever the last one left behind.
    if (s.always) await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
    const usage = await $.session.usage()
    if (usage.context.tokens) s.ctx = usage.context.tokens
    await $.command.register({
      name: 'keepwarm',
      description: 'Keep the prompt cache warm: bare for 12h, a window such as 90m, always, always off, off, status, or idle-handoff on|off (cache-tax)',
      argumentHint: '[12h | always | always off | off | status | idle-handoff on|off]',
      immediate: true,
    })
    await $.command.register({
      name: 'cache-tax',
      description: 'Prompt cache state, cold price and this session\'s cold writes; guard warn|refuse (cache-tax, the Mod)',
      argumentHint: '[status | guard warn | guard refuse]',
      immediate: true,
    })
    // The hook form of cache-tax ships a /cache-tax:status skill; both installed means two guards.
    const commands = await $.command.list()
    if (commands.some(c => c.name === 'cache-tax:status')) {
      $.ui.log('the hook form (cache-tax@claude-code-hooks) is also installed, so a cold send is warned about or refused twice. Uninstall it, or /cache-tax guard warn here.')
    }
    await noticeHandover($, s)
    updateStatus($, s, now)
    return r
  })

  // Resume fields seed the guard before any turn of the resumed session has run.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    // A resumed or cleared conversation is not the one a ping in flight was sent for.
    outdate(s)
    if (e.source === 'clear') {
      // Before any await: nothing idle may go out against the conversation being cleared.
      cancelQueued(s)
      invalidateIdle(s)
      s.turnSeen = false
      await stop($, s, null)
      s.stopped = null
      resetForClear(s)
      s.sid = await $.session.id()
      // No session.start fires after /clear, so this is where always arms the new conversation.
      s.sessionOff = false
      if (s.always) await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      // A window armed while this handler awaited lost its timer to resetForClear; arm it again.
      else if (s.deadline) await arm($, s)
      else updateStatus($, s, await $.clock.now())
      await reconcileIdle($, s)
      return r
    }
    const line = seedFromResume(s, e, await $.clock.now())
    // The resume payload may omit the model; without it the guard cannot price the cold write.
    if (!s.lastModel) s.lastModel = await $.session.model()
    if (line) $.ui.log(line)
    // The seeded clock decides whether a restored or always window pings before the first turn: never when it is cold.
    await arm($, s)
    return r
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    // The switch and off take effect before any await: a timer due, a read queued or a dispatch in flight sees them.
    if (words[0] === 'idle-handoff' || words[0] === 'idle') {
      if (words[1] !== 'on' && words[1] !== 'off') return { text: '/keepwarm idle-handoff takes on or off' }
      const want = words[1] === 'on'
      // Every command bumps the revision, so a read already queued yields to it; an off always ends the owner,
      // while a repeated on leaves one standing (owners check the switch itself, not the revision).
      s.idleRev++
      s.idleHandoff = want
      if (!want) invalidateIdle(s)
      // Enqueued before any await, so writes land in the order the commands came.
      const write = idleOp(s, () => want ? $.store.delete(KEY_IDLE) : $.store.set(KEY_IDLE, false))
      let failed = ''
      try {
        await write
      } catch (err) {
        failed = err instanceof Error ? err.message : String(err)
      }
      await reconcileIdle($, s)
      const what = want ? `idle handoff on: with no keepwarm window, /handoff keepwarm runs once after ${fmtDuration(IDLE_HANDOFF_MS)} idle in a conversation of ${fmtTok(IDLE_HANDOFF_TOKENS)} tokens or more`
        : 'idle handoff off'
      return { text: failed ? `${what}, for this session only: saving it failed (${failed})` : what }
    }
    if (words[0] === 'off' || (words[0] === 'always' && words[1] === 'off')) {
      const global = words[0] === 'always'
      cancelQueued(s)
      // An explicit off ends this stretch's idle handoff too; the next turn with usage brings it back.
      s.idleDone = true
      invalidateIdle(s)
      // Session off: always stays on for other and new sessions, but stops rolling here. Counted as an off,
      // so a window being opened at this moment is not written back.
      if (!global) {
        s.sessionOff = true
        s.offs++
      }
      await stop($, s, null, global)
      if (global) return { text: 'keepwarm always is off: new sessions no longer start a window (/keepwarm always turns it back on)' }
      return { text: s.always ? `keepwarm is off for this session; new sessions still start ${fmtDuration(DEFAULT_WINDOW_MS)} (/keepwarm always off turns that off)` : 'keepwarm is off' }
    }
    // Any arming command brings this session back under always.
    if (words[0] !== 'status') s.sessionOff = false
    const now = await $.clock.now()
    if (words[0] === 'always') {
      if (words[1] && words[1] !== 'on') return { text: '/keepwarm always takes on or off' }
      s.always = true
      await $.store.set(KEY_ALWAYS, true)
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      const cold = isCold(s, now) ? `. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn` : ''
      return { text: `keepwarm always on: every session stays warm until ${fmtDuration(DEFAULT_WINDOW_MS)} after its last turn; /keepwarm always off turns it off for good${cold}` }
    }
    if (!words.length) {
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      return { text: armedText(s, now, DEFAULT_WINDOW_MS) }
    }
    if (words[0] !== 'status') {
      const window = parseDuration(words[0])
      if (!window) return { text: 'keepwarm takes a window such as 6h or 90m, or always, off, status, or idle-handoff on|off' }
      // "every 2m" is a testing knob and lasts only for the window it was given with.
      let every = PING_AFTER_MS
      if (words[1] === 'every') {
        const period = parseDuration(words[2] ?? '')
        // A period of the cache's whole hour or more would fire only once the cache is already cold.
        if (period == null || period < MIN_PING_MS || period >= TTL_MS) return { text: 'every takes a period from 1m to 59m' }
        every = period
      }
      await startWindow($, s, window, every)
      const rolls = s.always && (window < DEFAULT_WINDOW_MS || every !== PING_AFTER_MS)
      return { text: armedText(s, now, window) + (rolls ? `. Always is on, so your next turn makes it at least ${fmtDuration(DEFAULT_WINDOW_MS)} at one ping per ${fmtDuration(PING_AFTER_MS)}` : '') }
    }
    return { text: statusText(s, now) ?? 'keepwarm is off' }
  })

  on('command.run', { command: 'cache-tax' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'guard') {
      if (words[1] !== 'warn' && words[1] !== 'refuse') return { text: '/cache-tax guard takes warn or refuse' }
      s.guard = words[1]
      await $.store.set(KEY_GUARD, s.guard)
      return { text: s.guard === 'refuse' ? 'guard set to refuse once: a cold send is dropped with its price, the resend goes through' : 'guard set to warn: a cold send goes through with its price shown' }
    }
    return { text: card(s, now) }
  })

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (isOwnHandoff(e)) return admit($, s, e, next)
    // A prompt from anyone else between admission and the claim blurs which turn is the handoff's.
    if (s.handoff?.phase === 'admitted') s.handoff.ambiguous = true
    if (e.origin.kind === 'plugin') return next(e)
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    const now = await $.clock.now()
    if (!isCold(s, now) || s.ctx < BIG_TOKENS) return next(e)
    // A refused prompt that no person sent would be lost: nobody is there to send it again.
    const unattended = UNATTENDED.has(e.origin.kind)
    if (s.guard === 'warn' || unattended) {
      $.ui.log(`${guardText(s, now)} Sending anyway${unattended ? `, since this ${e.origin.kind} prompt cannot be sent again` : ''}; keepwarm will hold the cache for ${fmtDuration(holdMs(s))} once it lands.`)
      s.coldWritePending = true
      return next(e)
    }
    if (s.ackedAt === s.lastRequestAt) {
      s.ackedAt = 0
      s.coldWritePending = true
      return next(e)
    }
    s.ackedAt = s.lastRequestAt
    return { drop: `cache-tax: ${guardText(s, now)} Send it again to pay it, and keepwarm will then hold the cache for ${fmtDuration(holdMs(s))}. Or /clear and start from a note.` }
  })

  // The first main-loop turn after admission is the handoff's.
  on('turn.start', async ($, e, next) => {
    const h = s.handoff
    if (!e.agentId) s.inTurn = true
    if (!e.agentId && h?.phase === 'admitted') {
      h.phase = 'running'
      if (h.idle) h.idle.state = 'running'
      h.turnId = e.turnId
      h.timers.push($.clock.after(HANDOFF_FINISH_MS, () => { void finishOverdue($, s, h.token) }))
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) {
      // The off count when the turn's first request went out: an off after it wins over what the turn opens.
      if (e.index === 0) s.turnOffs = s.offs
      s.lastRequestAt = await $.clock.now()
    }
    const r = yield* next(e)
    // Each request's write is priced at its own prompt length's tier (Haiku 5.5 changes price at 100k), not the turn's sum.
    const u = r.usage
    if (!e.agentId && u) {
      const price = priceOf(u.model || e.model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
      const was = s.stepWrites ?? { usd: 0, priced: true }
      s.stepWrites = { usd: was.usd + (price ? u.cache_creation_input_tokens * price[1] / 1e6 : 0), priced: was.priced && price != null }
      const cost = s.stepCost ?? { usd: 0, priced: true }
      s.stepCost = { usd: cost.usd + (price ? pingUsd(u, price) : 0), priced: cost.priced && price != null }
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    // An off at any point in this turn wins over every window the turn would open; a host that raised no
    // step falls back to the count at completion.
    const offs = s.turnOffs ?? s.offs
    s.turnOffs = null
    // Held through the bookkeeping below, so an idle timer that fires meanwhile sends nothing.
    s.inTurn = true
    const now = await $.clock.now()
    // A sleeping host may deliver this turn before the expired window's timer.
    if (s.deadline && now >= s.deadline) await stop($, s, null)
    // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
    // A turn aborted before it sent anything touched no cache, so it leaves the clock alone.
    if ((e.usage || !e.isAborted) && now - s.lastRequestAt > e.durationMs) s.lastRequestAt = now
    s.compacted = false
    s.waitForTurn = false
    s.ackedAt = 0
    // Always covers any break up to six hours after a turn that reached the cache (a turn that failed before any
    // response touched nothing, and its cache may be cold): a window of at least six hours at the default period,
    // which brings back a stopped window and replaces a shorter one or a testing period. Another session's
    // /keepwarm off or /keepwarm always changes the shared switch, so every such turn reads it.
    const h = s.handoff
    const handoffTurn = h !== null && h.phase === 'running' && h.turnId === e.turnId
    if (e.usage && !handoffTurn) {
      const shared = (await $.store.get(KEY_ALWAYS)) !== false
      if (s.offs === offs) s.always = shared
      if (s.always && !s.sessionOff) await startWindow($, s, Math.max(DEFAULT_WINDOW_MS, s.deadline - now), PING_AFTER_MS, offs)
    }
    const u = e.usage
    if (u) {
      if (u.model) s.lastModel = u.model
      const prev = s.ctx
      // A turn's usage is its responses summed, so a ten-step turn reports ten
      // reads of the context. The live window is the engine's figure; the sum
      // is only the fallback for a host that reports no tokens.
      const write = u.cache_creation_input_tokens
      const live = (await $.session.usage()).context.tokens
      s.ctx = live && live > 0 ? live : u.input_tokens + u.cache_read_input_tokens + write
      // Only the engine's live figure counts for the idle handoff's size floor, never the summed fallback.
      s.ctxLive = Boolean(live && live > 0)
      const full = prev > 20000 && write >= 0.5 * prev
      if (full || s.coldWritePending) {
        // Priced per request when the steps reported usage; otherwise at the tier of the context the comeback re-sent.
        const price = priceOf(s.lastModel, prev || s.ctx)
        const usd = s.stepWrites?.priced ? s.stepWrites.usd : price ? write * price[1] / 1e6 : null
        s.misses.push({ at: now, tokens: write, usd })
        // The handoff's own write is scored, but opens no window: nobody is there to use it.
        const extend = !handoffTurn && s.deadline < now + AUTO_WARM_MS && s.offs === offs
        if (extend) await startWindow($, s, AUTO_WARM_MS, s.every, offs)
        $.ui.log(`cold write of ${fmtTok(write)} tokens paid (${fmtUsd(usd)}).` +
          (extend ? ` Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.` : ''))
      }
    }
    const steps = s.stepCost
    s.coldWritePending = false
    s.stepWrites = null
    s.stepCost = null
    if (handoffTurn) {
      release(s, h)
      await reportHandoff($, s, h, e, steps)
    }
    // Another session's switch takes effect from here; a local switch issued since this read was queued wins.
    const rev = s.idleRev
    try {
      await idleOp(s, async () => {
        const v = await $.store.get(KEY_IDLE)
        if (s.idleRev === rev) s.idleHandoff = v !== false
      })
    } catch {
      // A failed read keeps the local value.
    }
    s.turnSeen = true
    // The handoff's own turn ends its stretch; a real turn starts a new one, unless an off came during it.
    if (handoffTurn) s.idleDone = true
    else if (e.usage && s.offs === offs) s.idleDone = false
    s.inTurn = false
    await arm($, s)
    await reconcileIdle($, s)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      s.compacted = true
      cancelQueued(s)
      invalidateIdle(s)
      s.ctx = 0
      s.ctxLive = false
      s.turnSeen = false
      s.ackedAt = 0
      outdate(s)
      disarm(s)
      await arm($, s)
      await reconcileIdle($, s)
    }
    return r
  })
}
