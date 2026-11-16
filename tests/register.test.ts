import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { CommandRunInput, ConfigSetInput, FsEntry, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, SessionStartInput, TurnCompleteInput, TurnUsage } from 'claude-code'

import { statusIcons } from '../hooks/status-icons'
import { fmtDuration, freshState, parseDuration, resetForClear, seedFromResume } from '../hooks/register'

tier('user')

const MIN = 60 * 1000
const HOUR = 60 * MIN
const START = 1_000_000

const session: SessionStartInput = { surface: null, isInteractive: false, cwd: '/work' }

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 500, model: 'claude-fable-5-1', ...over,
})

// TurnCompleteInput is a union on `reason`; the tests only drive the answered arm.
type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't' + ++turns, reason: 'answer', usage: usage(), ...over,
})

const run = (command: 'keepwarm' | 'cache-tax', args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})

const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })
const themeChange = (value: string): ConfigSetInput => ({ key: 'theme', value, previous: 'dark', provider: { plugin: 'engine', tier: 'core' }, origin: { kind: 'composer' } })

type ForkAnswer = null | ModelForkResult | { read: number; write: number; out?: number; input?: number }

// The world beneath the mod: its store, the engine's answers, and a fork that
// replies from a script so each test decides what the cache looked like.
const KEY_ALWAYS_T = 'always'

function world(on: On, forkAnswers: ForkAnswer[], opts: { alwaysDefault?: boolean; store?: Map<string, unknown>; commands?: string[]; live?: { tokens?: number }; sid?: string | (() => string); model?: string; bandText?: string; theme?: { value: string }; noColor?: boolean; denyTheme?: boolean; writtenTheme?: string; gate?: () => Promise<void>; steps?: TurnUsage[]; storeGate?: (op: 'get' | 'set' | 'delete', key: string) => Promise<void>; files?: FsEntry[]; listError?: () => string | null; listGate?: () => Promise<void>; cmdGate?: () => Promise<void>; submitGate?: () => Promise<void>; dropHandoff?: string } = {}) {
  {
    const store = opts.store ?? new Map<string, unknown>()
    // Always is on by default (jl.3). Most tests were written for the old default, so an unset switch reads
    // as off unless the test asks for the real default.
    const read = (key: string) => key === KEY_ALWAYS_T && !store.has(key) && !opts.alwaysDefault ? false : store.get(key)
    // A read takes its value first and is delivered after the gate, as a reply can arrive late.
    on('store.get', async ($, e) => { const value = read(e.key); await opts.storeGate?.('get', e.key); return { value } })
    on('store.set', async ($, e) => { await opts.storeGate?.('set', e.key); store.set(e.key, e.value); return { value: undefined } })
    on('store.delete', async ($, e) => { await opts.storeGate?.('delete', e.key); store.delete(e.key); return { value: undefined } })
    on('store.keys', () => ({ value: [...store.keys()] }))
  }
  const reads = { theme: 0, env: 0 }
  on('env.get', ($, e) => { reads.env++; return { value: e.name === 'NO_COLOR' && opts.noColor ? '1' : undefined } })
  on('config.list', () => {
    reads.theme++
    return { value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: opts.theme?.value ?? 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }
  })
  on('config.set', ($, e) => opts.denyTheme ? { deny: 'theme locked' } : { value: opts.writtenTheme ?? e.value })
  const forks: number[] = []
  const status: Array<string | undefined> = []
  const logs: string[] = []
  const entered: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: typeof opts.sid === 'function' ? opts.sid() : opts.sid ?? 'S1' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', async () => {
    await opts.listGate?.()
    const err = opts.listError?.()
    if (err) throw new Error(err)
    return { value: [...(opts.files ?? [])] }
  })
  on('session.model', () => ({ value: opts.model ?? 'claude-fable-5-1' }))
  on('session.usage', () => ({ value: { startedAt: START, context: { window: 1000000, tokens: opts.live?.tokens }, rateLimits: [] } }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', async () => ({ value: (await opts.cmdGate?.(), opts.commands ?? []).map(name => ({ name, description: '', source: 'plugin' as const })) }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) {
    const u = opts.steps?.shift() ?? null
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: u }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: u }
  })
  on('prompt.submit', async ($, e) => {
    if (e.command?.name === 'handoff' && opts.dropHandoff) return { drop: opts.dropHandoff }
    entered.push(e.text)
    if (e.command?.name === 'handoff') await opts.submitGate?.()
    return { text: e.text }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('classic.SessionStart', () => ({}))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: [opts.bandText ?? ''] }))
  on('model.fork', async () => {
    forks.push(forks.length)
    if (opts.gate) await opts.gate()
    const a = forkAnswers.shift()
    // Older Claude Code releases returned null instead of a failure object.
    if (a === null || a === undefined) return { value: null as unknown as ModelForkResult }
    if ('isAnswered' in a) return { value: a }
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: a.input ?? 2, output_tokens: a.out ?? 1, cache_read_input_tokens: a.read, cache_creation_input_tokens: a.write } }
    return { value }
  })
  return { forks, status, logs, entered, reads, steps: opts.steps ?? [] }
}

const warm: ForkAnswer = { read: 200000, write: 0 }
// A ping that finds nothing to fork leaves the window waiting, with a wake at the cold mark and no further fork.
const nothing: ForkAnswer = { isAnswered: false, reason: 'nothing-to-fork' }
const busy: ForkAnswer = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: usage() }

const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

describe('cache indicator', () => {
  test('redraws reuse session preferences and theme changes repaint immediately', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.command.run(run('keepwarm', '90m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '2h'))
    expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ png: statusIcons.dark.warm.png })
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    await $.config.set(themeChange('light'))
    expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ png: statusIcons.light.warm.png })
    await $.config.set(themeChange('dark'))
    expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ png: statusIcons.dark.warm.png })
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    expect(w.forks.length).toBe(0)
  })

  test('a denied theme change preserves the existing icon', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { denyTheme: true })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.command.run(run('keepwarm', '90m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect((await $.config.set(themeChange('light'))).deny).toBe('theme locked')
    await $.turn.complete(turn())
    expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ png: statusIcons.dark.warm.png })
  })

  test('the written theme wins over the requested value', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { writtenTheme: 'light' })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.command.run(run('keepwarm', '90m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.config.set(themeChange('dark'))
    expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ png: statusIcons.light.neutral.png })
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: official cube follows state and theme with a text alternative`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const theme = { value: 'dark' }
      const w = world(on, [nothing], { theme })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.command.run(run('keepwarm', '3h'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      const type = surface === 'terminal' ? 'Image' : 'Svg'
      const source = (variant: typeof statusIcons.dark) => surface === 'terminal' ? { png: variant.neutral.png } : variant.neutral.svg
      expect((await ui.find({ type }))?.props.source).toEqual(source(statusIcons.dark))
      expect((await ui.find({ type }))?.props.alt).toBe(surface === 'terminal' ? '[>]' : 'Cache Tax')
      if (surface === 'terminal') {
        expect((await ui.find({ type }))?.props.columns).toBe(3)
        expect((await ui.find({ type }))?.props.rows).toBe(1)
      }
      await $.turn.complete(turn())
      expect((await ui.find({ type }))?.props.source).toEqual(surface === 'terminal' ? { png: statusIcons.dark.warm.png } : statusIcons.dark.warm.svg)
      await $.config.set(themeChange('light'))
      await clock.advance(HOUR)
      expect((await ui.find({ type }))?.props.source).toEqual(surface === 'terminal' ? { png: statusIcons.light.cold.png } : statusIcons.light.cold.svg)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#c15f3c')
      expect(w.forks.length).toBe(1)
      await $.command.run(run('keepwarm', 'off'))
      expect(await ui.find({ type })).toBe(undefined)
    })

    test(`${surface}: NO_COLOR uses a bold text icon and uncolored state`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { noColor: true })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ type: 'Image' })).toBe(undefined)
      expect(await ui.find({ type: 'Svg' })).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.bold).toBe(true)
      expect((await ui.find({ type: 'Text', text: /^warm$/ }))?.props.color).toBe(undefined)
    })
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: unknown, warm, cold and warm again agree with the card`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const w = world(on, [nothing], { bandText: 'other mod' })
      await $.session.start({ ...session, surface, isInteractive: true })
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      await $.command.run(run('keepwarm', '3h'))
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*waiting for the first turn/)
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/warm.*ping in 50m/)
      await clock.advance(HOUR)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/cold.*cold now/)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       COLD/)
      expect(w.forks.length).toBe(1)
      expect((await ui.find({ text: /^other mod$/ }))?.text).toBe('other mod')
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
      expect(w.status.filter(Boolean)).toEqual([])
      await $.command.run(run('keepwarm', 'off'))
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      expect(w.forks.length).toBe(1)
    })
  }

  test('cold resume, compaction and clear reset the row without a ping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [], { store: new Map([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*after compaction/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('window expiry removes the row and surveys retain their band', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { bandText: 'survey' })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '10m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    const survey = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: { ...bandProps, hasSurvey: true } })
    expect(await survey.find({ text: 'cache-tax' })).toBe(undefined)
    expect((await survey.find({ text: 'survey' }))?.text).toBe('survey')
    await clock.advance(10 * MIN)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    expect(w.forks.length).toBe(0)
  })

  test('a warm resume restores green and ignores subagent cache activity', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [nothing], { store: new Map<string, unknown>([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 30 * 60, context_tokens: 200000 })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.turn.complete(turn({ agentId: 'worker' }))
    await $.session.compact({ trigger: 'manual', agentId: 'worker', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await clock.advance(30 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    expect(w.forks.length).toBe(1)
  })

  for (const surface of ['vscode', 'mobile', null] as const) {
    test(`${surface ?? 'headless'} keeps the plain status fallback`, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, surface })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      expect(w.status.at(-1)).toBe('keepwarm 1h30m left · ping in 50m')
      expect(w.status.at(-1)).not.toMatch(/\x1b/)
      expect(w.forks.length).toBe(0)
    })
  }

  test('a warm ping keeps the green row and a cold read stops it neutrally', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, { read: 0, write: 200000 }])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/last ping read 200k/)
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped.*cache was already gone/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(2)
  })

  for (const failure of [
    { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: usage() },
    { isAnswered: false, reason: 'empty-reply', usage: usage() },
    { isAnswered: false, reason: 'aborted', usage: usage() },
  ] satisfies ModelForkResult[]) {
    test(`structured fork failure ${failure.reason} stops without retrying`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [failure])
      await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h every 1m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
      await clock.advance(MIN)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped/)
      await clock.advance(2 * HOUR)
      expect(w.forks.length).toBe(1)
    })
  }
})

describe('parse and format', () => {
  test('durations', async () => {
    expect(parseDuration('6h')).toBe(6 * HOUR)
    expect(parseDuration('90m')).toBe(90 * MIN)
    expect(parseDuration('2h30m')).toBe(150 * MIN)
    expect(parseDuration('soon')).toBe(null)
    expect(fmtDuration(150 * MIN)).toBe('2h30m')
    expect(fmtDuration(7 * MIN)).toBe('7m')
    expect(fmtDuration((15 * 24 + 9) * 60 * MIN)).toBe('15d 9h')
  })
})

describe('guard', () => {
  test('refuses a cold send once with the price, then lets the resend through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/cache-tax: the prompt cache went cold 2h00m ago\. Sending this re-writes up to 200,502 tokens at \$20\/MTok = \$4\.01/)
    expect(w.entered).toEqual([])
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('lets slash commands, warm sends and small contexts through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(30 * MIN)
    await $.prompt.submit(prompt('warm one'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('/clear'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 20000 }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('small one'))
    expect(w.entered).toEqual(['warm one', '/clear', 'small one'])
  })

  test('warn mode shows the price and sends', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    const r = await $.command.run(run('cache-tax', 'guard warn'))
    expect(r.text).toMatch(/guard set to warn/)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/Sending anyway/)
  })

  test('a paid cold write is scored and arms keepwarm for three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)\. Keeping the cache warm for 3h00m/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left · ping in 50m/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/session     1 cold write paid, \$4\.01/)
    expect(card.text).toMatch(/keepwarm    on, 2h10m left/)
  })

  test('context comes from the live window, not the turn\'s summed usage', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = {}
    const w = world(on, [], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    live.tokens = 100000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 500000, cache_creation_input_tokens: 2000 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/context     100,000 tokens/)
    expect(card.text).toMatch(/0 cold writes paid/)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/clear forgets the context, the clock and the tally', async () => {
    const s = freshState()
    s.ctx = 200000
    s.lastRequestAt = START - 2 * HOUR
    s.ackedAt = s.lastRequestAt
    s.misses = [{ at: START, tokens: 200000, usd: 4 }]
    let cancelled = false
    s.pending = { cancel: () => { cancelled = true } }
    resetForClear(s)
    expect(s.ctx).toBe(0)
    expect(s.lastRequestAt).toBe(0)
    expect(s.ackedAt).toBe(0)
    expect(s.misses).toEqual([])
    expect(s.pending).toBe(null)
    expect(cancelled).toBe(true)
  })

  test('an unguarded full miss is scored too', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/1 cold write paid/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left/)
  })

  test('stays quiet after a compaction until the first new turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'old', toolUses: [] }] })
    await $.prompt.submit(prompt('after compact'))
    expect(w.entered).toEqual(['after compact'])
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/reset by compaction/)
  })

  test('a cold resume seeds the guard before any turn and returns the estimate line', async () => {
    const s = freshState()
    const now = START
    const line = seedFromResume(s, { source: 'resume', model: 'claude-fable-5-1', context_tokens: 396113, seconds_since_last_response: 3 * 3600, prompt_cache_likely_expired: true, estimated_cache_write_usd: 7.92 }, now)
    expect(line).toMatch(/resuming cold\. The first message re-writes 396,113 tokens, about \$7\.92/)
    expect(s.ctx).toBe(396113)
    expect(s.lastRequestAt).toBe(now - 3 * HOUR)
    expect(seedFromResume(freshState(), { source: 'startup' }, now)).toBe(null)
    expect(seedFromResume(freshState(), { source: 'resume', context_tokens: 20000, prompt_cache_likely_expired: true }, now)).toBe(null)
  })

  test('warns once when the hook form is installed beside it', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { commands: ['cache-tax:status'] })
    await $.session.start(session)
    expect(w.logs.at(-1)).toMatch(/hook form .* is also installed/)
  })
})

describe('keepwarm', () => {
  test('pings 50 minutes after the last request, then again, and reports the read', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', '6h'))
    expect(r.text).toMatch(/keepwarm on for 6h00m/)
    await $.turn.complete(turn())
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm 5h10m left · ping in 50m · last ping read 200k \$0\.05/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a new turn resets the countdown', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('stops when a ping reads cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 180000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 180k tokens \(\$3\.60\)/)
    await clock.advance(120 * MIN)
    expect(w.forks.length).toBe(1)
    const s = await $.command.run(run('keepwarm', 'status'))
    expect(s.text).toMatch(/stopped/)
  })

  test('stops when the engine returns null, a cold snapshot or an API error', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [null])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/either the snapshot was cold or the API call failed/)
  })

  test('the window ends on its own, forgetting the every knob, and off cancels', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm, warm], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3m every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toBe(undefined)
    expect(store.has('every:S1')).toBe(false)
    expect(store.has('deadline:S1')).toBe(false)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(2)
  })

  // A 1h window with a turn at START pings at 50m; the window ends at 60m on a cache read at 50m, so the handoff slot is 100m.
  const handoffs = (on: On) => {
    const runs: number[] = []
    on('command.run', { command: 'handoff' }, () => { runs.push(runs.length); return { text: '' } })
    return runs
  }

  // What the engine does with a plugin's $.command.run of a skill: the submission, then its turn.
  type Engine = Parameters<TestBody>[0]
  const ownHandoff: PromptSubmitInput = { text: '/handoff keepwarm', wait: false, origin: { kind: 'plugin', name: 'cache-tax' }, command: { name: 'handoff', args: 'keepwarm' } }
  const handoffTurn = async ($: Engine, over: Partial<AnsweredTurn> = {}) => {
    const r = await $.prompt.submit(ownHandoff)
    if (r.drop !== undefined) return r
    const turnId = 'h' + ++turns
    await $.turn.start({ text: '', turnId })
    await $.turn.complete(turn({ turnId, ...over }))
    return r
  }

  test('a window that ends warm runs /handoff once, at the slot its next ping would have taken', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm], { commands: ['handoff'], store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm window ended · handoff at \d\d:\d\d$/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/keepwarm    window ended · handoff at/)
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(39 * MIN)
    expect(runs.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(runs.length).toBe(1)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(1)
    expect(w.forks.length).toBe(1)
  })

  test('the row stays above the prompt until the handoff runs', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    handoffs(on)
    world(on, [warm], { commands: ['handoff'] })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(60 * MIN)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/warm.*window ended · handoff at \d\d:\d\d/)
    await clock.advance(40 * MIN)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
  })

  test('without a command named exactly handoff the window ends as before', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const w = world(on, [warm, warm], { commands: ['other:handoff'] })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(60 * MIN)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(0)
    expect(w.forks.length).toBe(1)
  })

  test('a turn, /keepwarm off or a new window cancels a pending handoff', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const w = world(on, [warm, warm, warm], { commands: ['handoff'] })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(60 * MIN)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(0)

    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(60 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(0)

    await $.command.run(run('keepwarm', '10m'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toMatch(/handoff at/)
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(40 * MIN)
    expect(runs.length).toBe(0)
  })

  test('a window that ends cold or after compaction runs no handoff', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const w = world(on, [], { commands: ['handoff'] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(61 * MIN)
    await $.command.run(run('keepwarm', '30m'))
    await clock.advance(30 * MIN)
    expect(w.status.at(-1)).toBe(undefined)

    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '30m'))
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await clock.advance(30 * MIN)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(0)
    expect(w.forks.length).toBe(0)
  })

  test('with always on, the handoff turn does not roll the window into another handoff twelve hours later', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const w = world(on, Array(20).fill(warm), { commands: ['handoff'] })
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always'))
    await $.turn.complete(turn())
    await clock.advance(12 * HOUR)
    expect(runs.length).toBe(1)
    const forks = w.forks.length
    // The handoff's own turn completes with usage, as a real one would.
    await handoffTurn($)
    await clock.advance(25 * HOUR)
    expect(runs.length).toBe(1)
    expect(w.forks.length).toBe(forks)
    // The person's next turn rolls always again as before.
    await $.prompt.submit(prompt('back'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 11h50m left before the handoff/)
  })

  test('with always on, the handoff runs ten minutes before the 12-hour deadline, measured from the last turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const runs = handoffs(on)
    const w = world(on, Array(30).fill(warm), { commands: ['handoff'] })
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always'))
    await $.turn.complete(turn())
    // A later turn moves the deadline: 12 hours from it, so the handoff is due 11h50m after it.
    await clock.advance(2 * HOUR)
    await $.turn.complete(turn())
    await clock.advance(11 * HOUR + 49 * MIN)
    expect(runs.length).toBe(0)
    const forks = w.forks.length
    expect(forks).toBeGreaterThan(10)
    await clock.advance(1 * MIN + 2000)
    expect(runs.length).toBe(1)
    // No ping after the handoff, and nothing more before the deadline or after it.
    await clock.advance(3 * HOUR)
    expect(runs.length).toBe(1)
    expect(w.forks.length).toBe(forks)
  })

  test('with nothing stored, every session starts a 12-hour window on its own (jl.3 default)', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store, alwaysDefault: true })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · waiting for the first turn')
  })

  test('/keepwarm off stops only this session; its turns stop rolling, and the next session still starts 12 hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, Array(5).fill(warm), { store, alwaysDefault: true })
    await $.session.start(session)
    await $.turn.complete(turn())
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off for this session; new sessions still start 12h00m (/keepwarm always off turns that off)')
    expect(store.has('always')).toBe(false)
    await $.turn.complete(turn())
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    // An arming command brings this session back.
    await $.command.run(run('keepwarm', ''))
    expect(store.get('deadline:S1')).toBe(START + 2 * HOUR + 12 * HOUR)
    // A new session starts its own window regardless.
    await $.session.start(session)
    expect(w.status.at(-1)).toMatch(/^keepwarm 11h50m left before the handoff/)
  })

  test('the every knob lasts one window only', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(3)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(3)
  })

  test('a bare /keepwarm arms twelve hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toMatch(/^keepwarm on for 12h00m, a ping 50m after each idle stretch/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 12h00m left · ping in 50m')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('always is remembered, arms every session start, and always off ends it for good', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true], ['deadline:S1', START - MIN], ['every:S1', MIN]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · waiting for the first turn')
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/keepwarm    on, 11h00m left before the handoff · ping in 50m · last ping read 200k \$0\.05 \(always\)/)
    const off = await $.command.run(run('keepwarm', 'always off'))
    expect(off.text).toBe('keepwarm always is off: new sessions no longer start a window (/keepwarm always turns it back on)')
    expect(store.get('always')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/keepwarm always sets the switch and arms now', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toMatch(/^keepwarm always on: every session stays warm until 12h00m after its last turn/)
    expect(store.get('always')).toBe(true)
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · waiting for the first turn')
  })

  test('always rolls the window forward with each turn, so a long session never outlives it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
    // A turn five and a half hours in: a fixed window would end 30m later, before the first ping.
    await clock.advance(5 * HOUR + 30 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 17 * HOUR + 30 * MIN)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('the ping figure counts output tokens at the model\'s rate, Sonnet 5 priced as itself', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, out: 1000 }])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.05')
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/cold cost   \$0\.80 to re-write it \(warm turn \$0\.04\)/)
    expect(card.text).toMatch(/break-even  up to 20 pings at the read rate cost one cold write, about 16h40m of idle at one ping per 50m/)
  })

  test('a partial write, a zero read, or a full write stops the loop; a ping\'s own few tokens do not', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 500 }, { read: 75000, write: 70000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/^keepwarm 5h59m left · ping in 1m · last ping read 200k/)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 75k and wrote 70k tokens/)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a ping that reads nothing stops the loop too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 0 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0 and wrote 0 tokens/)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the ping figure counts uncached input at the base rate', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, input: 50000, out: 1000 }])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.15')
  })

  test('the card states the break-even for Fable 5.1', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/break-even  up to 80 pings at the read rate cost one cold write, about 2d 18h of idle at one ping per 50m/)
  })

  test('/keepwarm on a cold session schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(15 * 24 * HOUR)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toBe('keepwarm on for 12h00m. The cache is cold now, so the first ping comes 50m after the next turn')
    expect(w.status.at(-1)).toBe('keepwarm 12h00m left · cold now, first ping 50m after the next turn')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/keepwarm    on, 10h59m left · cold now, first ping 50m after the next turn/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 10h59m left · ping in 50m')
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the always switch on a cold resume schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(15 * 24 * HOUR)
    // The test kit cannot raise classic.SessionStart, so the cold state comes from the turn above and a second start arms the switch over it.
    store.set('always', true)
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · cold now, first ping 50m after the next turn')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toBe('keepwarm always on: every session stays warm until 12h00m after its last turn; /keepwarm always off turns it off for good. The cache is cold now, so the first ping comes 50m after the next turn')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a cold window expires and its testing period does not reach the next auto-window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '90m every 1m'))
    await clock.advance(90 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.has('every:S1')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a turn after sleep clears the expired period before the overdue timer runs', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 2 * HOUR
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    expect(store.get('every:S1')).toBe(MIN)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 3 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · ping in 50m')
    expect(w.forks.length).toBe(0)
  })

  test('subagent turns do not touch the timer', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn({ agentId: 'a1' }))
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('store per session', () => {
  test('another session\'s window does not arm this one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe(undefined)
    const r = await $.command.run(run('keepwarm', 'status'))
    expect(r.text).toBe('keepwarm is off')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
  })

  test('this session\'s own window is restored on start', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START + 2 * HOUR], ['every:mine', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a window that lapsed less than a week ago is left for its own session', async ($, on) => {
    const now = START + 30 * 24 * HOUR
    mock.clock(on, { now })
    const store = new Map<string, unknown>([['deadline:recent', now - HOUR], ['every:recent', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:recent', 'every:recent'])
  })

  test('/keepwarm off deletes only this session\'s keys', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN], ['always', true], ['guard', 'warn']])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    expect(store.get('deadline:mine')).toBe(START + HOUR)
    expect(store.get('every:mine')).toBe(MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(store.has('deadline:mine')).toBe(false)
    expect(store.has('every:mine')).toBe(false)
    // A plain off is for this session only; the shared always switch stays.
    expect(store.get('always')).toBe(true)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
    expect(store.get('guard')).toBe('warn')
  })

  test('legacy bare keys are cleared on start; other sessions\' keys, live or dead, and the global switches stay', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([
      ['deadline:old1', START - 8 * 24 * HOUR], ['every:old1', MIN],
      ['deadline:old2', 0],
      ['deadline', 0], ['every', MIN],
      ['deadline:live', START + HOUR], ['every:live', 2 * MIN],
      ['guard', 'warn'],
    ])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:old1', 'every:old1', 'deadline:old2', 'deadline:live', 'every:live', 'guard'])
  })

  test('this session\'s own dead window is cleared on start', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START - MIN], ['every:mine', MIN], ['deadline:other', START - MIN], ['every:other', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:other', 'every:other'])
  })
})

describe('prices', () => {
  for (const [model, cold, warmTurn, pings] of [
    ['claude-opus-5-5', '1.60', '0.04', 40],
    ['claude-opus-5', '2.00', '0.10', 20],
    ['claude-sonnet-5-5', '0.80', '0.02', 40],
    ['claude-haiku-5-5', '0.20', '0.01', 20],
    ['claude-mythos-5-1', '4.00', '0.05', 80],
    ['claude-opus-4-1-20250805', '6.00', '0.30', 20],
    ['claude-opus-4-20250514', '6.00', '0.30', 20],
    ['claude-opus-4@20250514', '6.00', '0.30', 20],
    ['claude-opus-4-1@20250805', '6.00', '0.30', 20],
    ['anthropic.claude-opus-4-1-20250805-v1:0', '6.00', '0.30', 20],
    ['claude-opus-4-1', '6.00', '0.30', 20],
    ['claude-opus-4-5-20251101', '2.00', '0.10', 20],
    ['claude-opus-4-5@20251101', '2.00', '0.10', 20],
    ['anthropic.claude-opus-4-5-20251101-v1:0', '2.00', '0.10', 20],
    ['claude-opus-4-8', '2.00', '0.10', 20],
    ['claude-3-5-haiku-20241022', '0.32', '0.02', 20],
  ] as const) {
    test(`${model} at 200k tokens is priced from its own row`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      expect(card.text).toMatch(`cold cost   $${cold} to re-write it (warm turn $${warmTurn})`)
      expect(card.text).toMatch(`break-even  up to ${pings} pings`)
    })
  }

  test('Haiku 5.5 up to 100k tokens takes the short-prompt row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch('cold cost   $0.02 to re-write it (warm turn $0.00)')
  })
})

describe('keepwarm input', () => {
  for (const args of ['3h every 60m', '3h every 90m', '3h every 2h']) {
    test(`${args} is refused, since it would only fire on a cold cache`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('every takes a period from 1m to 59m')
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    })
  }

  test('every 59m pings before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 59m'))
    await clock.advance(59 * MIN)
    expect(w.forks.length).toBe(1)
  })

  for (const args of ['0m', '0h', '0h0m']) {
    test(`a ${args} window is refused`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('keepwarm takes a window such as 6h or 90m, or always, off, status, or idle-handoff on|off')
    })
  }

  test('a stored period of an hour or more falls back to 50m', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { store: new Map<string, unknown>([['deadline:S1', START + 3 * HOUR], ['every:S1', 90 * MIN]]) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('always after /clear', () => {
  test('arms a fresh window under the new session id', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [warm], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('deadline:S2')).toBe(START + 12 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('without always, /clear leaves keepwarm off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3h'))
    await $.turn.complete(turn())
    await $.classic.SessionStart({ source: 'clear' })
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })
})

describe('guard by origin', () => {
  for (const kind of ['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'observer'] as const) {
    test(`a cold ${kind} prompt is sent and scored, and the next typed prompt is still refused`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind } })
      expect(r.drop).toBe(undefined)
      expect(w.entered).toEqual(['agent finished'])
      expect(w.logs.at(-1)).toMatch(new RegExp(`Sending anyway, since this ${kind} prompt cannot be sent again`))
      await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid/)
      await $.command.run(run('keepwarm', 'off'))
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax: the prompt cache went cold/)
    })
  }

  for (const origin of [
    { kind: 'bridge' }, { kind: 'sdk' }, { kind: 'unclassified' }, { kind: 'slack-ping' },
    { kind: 'channel', server: 'telegram' }, { kind: 'auto-continuation' },
  ] satisfies PromptSubmitInput['origin'][]) {
    test(`a cold ${origin.kind} prompt, which a person may have sent, is refused like a typed one`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ text: 'hi', wait: false, origin })).drop).toMatch(/^cache-tax:/)
    })
  }
})

describe('ping failures', () => {
  test('after a restart with nothing to fork, the window waits for the next turn instead of stopping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>([['deadline:S1', 13 * HOUR]])
    const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }, warm], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 40 * 60, context_tokens: 200000 })
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h50m left · nothing to fork yet, first ping after the next turn')
    expect(store.get('deadline:S1')).toBe(13 * HOUR)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  for (const status of [429, 529, 500, null]) {
    test(`an API error ${status} is retried and the loop goes on once a ping lands`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [{ isAnswered: false, reason: 'api-error', status, error: 'rate_limit', usage: usage() }, warm, warm])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3')
      await clock.advance(MIN)
      expect(w.forks.length).toBe(2)
      expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(3)
    })
  }

  test('a lasting 429 stops after three retries, before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(57 * MIN)
    expect(w.forks.length).toBe(4)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 3 retries')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(4)
  })

  test('a retry that would land within a minute of the cache going cold is not tried', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 58m'))
    await clock.advance(58 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429)')
  })
})

describe('stale and late ping results', () => {
  // The tsconfig loads no DOM or Node types; the runtime has a real setTimeout to let a released fork finish.
  const realTimer = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }
  const settle = () => new Promise<void>(r => { realTimer.setTimeout(r, 20) })
  const gated = () => {
    let release = () => {}
    return { gate: () => new Promise<void>(r => { release = r }), release: () => release() }
  }

  test('a 429 that lands after a compaction schedules no retry', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [busy], { gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    g.release()
    await settle()
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h10m left · waiting for the first turn after compaction')
  })

  test('a 429 that lands after /clear with always on leaves the new window alone', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const g = gated()
    const w = world(on, [busy], { store, sid: () => sid, gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    g.release()
    await settle()
    expect(store.get('deadline:S2')).toBe(START + 50 * MIN + 12 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · waiting for the first turn')
  })

  test('nothing to fork that lands after a turn does not hold the next ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [nothing, warm], { gate: async () => { if (w.forks.length === 1) await g.gate() } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.turn.complete(turn())
    g.release()
    await settle()
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a retry whose timer fires inside the last minute is not sent', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3')
    // The host slept through the retry's one-minute slot and wakes 30 seconds before the cache goes cold.
    now += 9.5 * 60 * 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 1 retry')
  })
})

describe('price edge cases', () => {
  test('Claude Haiku 3.5 by display name takes the Haiku 3.5 row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'Claude Haiku 3.5' }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch('cold cost   $0.32 to re-write it (warm turn $0.02)')
  })

  test('without step usage, a Haiku 5.5 comeback is priced at the tier of the context it re-sent', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 99000 }) }))
    await clock.advance(2 * HOUR)
    // Two requests summed: the 99k comeback write under 100k, then a step that crossed it.
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 100500 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.02/)
  })
})

describe('per-request pricing and window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const haiku = (read: number, write: number) => usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: read, cache_creation_input_tokens: write })
  const step = async ($: Parameters<TestBody>[0], index: number) => {
    for await (const c of $.turn.step({ turnId: 'comeback', index, model: 'claude-haiku-5-5', messageCount: 2 })) void c
  }

  test('a Haiku 5.5 comeback request over 100k is priced at the long tier though the context before was under it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 101000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await $.turn.complete(turn({ usage: haiku(0, 101000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.10/)
  })

  test('a Haiku 5.5 turn whose requests straddle 100k prices each write at its own tier', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 99000), haiku(99000, 60000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await step($, 1)
    // 99,000 at $0.20 plus 60,000 at $1, against $0.16 for all at $1 or $0.03 for all at $0.20.
    await $.turn.complete(turn({ usage: haiku(99000, 159000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.08/)
  })

  test('a ping out when /keepwarm extends the window still counts', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('pings in flight', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  // Holds the first fork until released; later forks answer at once.
  const holdFirst = (w: () => { forks: number[] }) => {
    let release = () => {}
    const gate = async () => { if (w().forks.length === 1) await new Promise<void>(r => { release = r }) }
    return { gate, release: () => release() }
  }

  test('extending the window while a ping is out sends no second ping, and a cold reply then stops it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(5 * 1000)
    expect(w.forks.length).toBe(1)
    h.release()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 200k/)
  })

  test('a main request while a ping is out supersedes its cold reply', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    h.release()
    await settle()
    expect(w.status.at(-1)).not.toMatch(/stopped/)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a turn aborted before any request keeps the reply of a ping that was out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [warm, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    await $.turn.complete(turn({ isAborted: true, usage: undefined }))
    h.release()
    await settle()
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
    // The next ping counts from the ping's own read, not from the aborted turn.
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('ping timing races', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a timer that fires while another ping waits on the clock never sends a second fork', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // Ping B's fork stays out until released, so it is in flight when A resumes.
    let releaseFork = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A's clock read is held; the extension's own reads go through.
    hold = new Promise<void>(r => { releaseClock = r })
    timers.at(-1)?.()
    await settle()
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseFork()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })

  test('a superseded reply followed by an early timer still leaves the window armed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    // A long tool call: the turn's first request lands, and the turn does not complete.
    for await (const c of $.turn.step({ turnId: 'long', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    release()
    await settle()
    await clock.advance(2 * 1000)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('retry after a window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands after /keepwarm extends the window waits the full retry delay', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [busy, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    // The extension's one-second timer is gone; only the one-minute retry remains.
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(1)
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })
})

describe('one timer at a time', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands while /keepwarm is reading the clock leaves one live timer', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // The extension writes its deadline, then arms; holding the next clock read pauses it inside arm().
    let watch = false
    class Store extends Map<string, unknown> {
      override set(key: string, value: unknown) {
        if (watch && key === 'deadline:S1') holdNext = true
        return super.set(key, value)
      }
    }
    let releaseFork = () => {}
    const w = world(on, [busy, busy, busy, warm], { store: new Store(), gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    const before = timers.length
    watch = true
    const extension = $.command.run(run('keepwarm', '6h'))
    await settle()
    releaseFork()
    await settle()
    releaseClock()
    await extension
    await settle()
    // Two timers were set since the first ping: the retry's, then the extension's. Fire the extension's at
    // one second and the retry's at its minute, a beat apart, as the host would; only a live timer may send.
    expect(timers.length - before).toBe(2)
    now += 1000
    timers[before + 1]?.()
    await settle()
    expect(w.forks.length).toBe(2)
    now += MIN
    timers[before]?.()
    await settle()
    expect(w.forks.length).toBe(2)
  })
})

describe('a paused ping yields to a newer schedule', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a ping paused on the clock does not send after a newer ping set a retry', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A pauses on its clock read.
    holdNext = true
    timers.at(-1)?.()
    await settle()
    // The extension sets timer B; B pings, gets a 429 and schedules a one-minute retry.
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
  })
})

describe('/clear overlapping /keepwarm', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a window armed while /clear is still running keeps a timer', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    const holdNextRead = () => {
      let release = () => {}
      hold = new Promise<void>(r => { release = r })
      return () => release()
    }
    const timers: Array<() => void> = []
    const waits: number[] = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', ($, e) => new Promise<{ value: void }>(r => { waits.push(e.ms); timers.push(() => r({ value: undefined })) }))
    const w = world(on, [warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A fires and pauses on its clock read.
    const releaseA = holdNextRead()
    timers.at(-1)?.()
    await settle()
    // /clear stops the old window and pauses on its last clock read.
    const releaseClear = holdNextRead()
    const clearing = $.classic.SessionStart({ source: 'clear' })
    await settle()
    // /keepwarm arms a new window meanwhile; then /clear finishes.
    await $.command.run(run('keepwarm', '6h'))
    const beforeClearEnds = timers.length
    releaseClear()
    await clearing
    await settle()
    // /clear cancelled the window's timer in its reset, so it must set a new one: the wake at the deadline,
    // since the new conversation has no request yet.
    expect(timers.length).toBe(beforeClearEnds + 1)
    expect(waits.at(-1)).toBe(6 * HOUR)
    // A wakes, finds the schedule changed and a timer in place, and sends nothing.
    releaseA()
    await settle()
    expect(w.forks.length).toBe(0)
    expect(timers.length).toBe(beforeClearEnds + 1)
    // The first turn of the new conversation starts the pings as usual.
    await $.turn.complete(turn())
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
  })
})

describe('always covers any break up to twelve hours', () => {
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a window that stopped comes back on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [{ read: 0, write: 200000 }, warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 50 * MIN + 12 * HOUR)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a shorter window and a testing period give way to twelve hours at 50m on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 2m'))
    expect(store.get('every:S1')).toBe(2 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('an expired window with a testing period rolls at 50m, not at its old period', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    await $.turn.complete(turn())
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 12 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 11h50m left before the handoff · ping in 50m')
  })

  test('the window rolls in the conversation after /clear too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S2')).toBe(START + 17 * HOUR)
  })

  test('without always a turn never moves the deadline', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(80 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 90 * MIN)
    await clock.advance(10 * MIN)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('/keepwarm off during a rolling turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('off wins over the window a finishing turn was opening', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let holdEveryDelete = false
    let release = () => {}
    const storeGate = async (op: 'get' | 'set' | 'delete', key: string) => {
      if (holdEveryDelete && op === 'delete' && key === 'every:S1') {
        holdEveryDelete = false
        await new Promise<void>(r => { release = r })
      }
    }
    const w = world(on, [warm, warm], { store, storeGate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    // The next turn's roll pauses while saving its window; /keepwarm off runs to the end meanwhile.
    holdEveryDelete = true
    const finishing = $.turn.complete(turn())
    await settle()
    expect((await $.command.run(run('keepwarm', 'off'))).text).toMatch(/^keepwarm is off/)
    release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('always')).toBe(true)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })
})

describe('always, from the PR review', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a longer window is kept, with its testing period reset to 50m', async ($, on) => {
    mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    const r = await $.command.run(run('keepwarm', '48h every 2m'))
    expect(r.text).toMatch(/Always is on, so your next turn makes it at least 12h00m at one ping per 50m$/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
    expect(store.has('every:S1')).toBe(false)
  })

  test('a 48h window without a testing period is untouched by a turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
  })

  test('a turn that failed before any response does not open a window over a cold cache', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    // Back after the six-hour window ended; the first request fails for good, with no usage.
    await clock.advance(7 * HOUR)
    const before = w.forks.length
    await $.turn.complete(turn({ usage: undefined }))
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(before)
  })

  test('the cold-write receipt prints with always on, and the guard promises twelve hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { store: alwaysOn() })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will then hold the cache for 12h00m\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
  })

  test('without always the receipt still offers three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will then hold the cache for 3h00m\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)\. Keeping the cache warm for 3h00m/)
  })

  test('/keepwarm off in another session stops this one rolling at its next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    // Another session ran /keepwarm off: the shared switch is gone from the store.
    store.delete('always')
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 12 * HOUR)
  })

  test('/keepwarm off that lands while the roll reads the clock wins', async ($, on) => {
    let now = START
    let skip = -1
    let release = () => {}
    on('clock.now', async () => {
      if (skip === 0) {
        skip = -1
        await new Promise<void>(r => { release = r })
      } else if (skip > 0) skip--
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 10 * MIN
    // The finishing turn reads the clock once, then the roll reads it again: hold that second read.
    skip = 1
    const finishing = $.turn.complete(turn())
    await settle()
    expect((await $.command.run(run('keepwarm', 'off'))).text).toMatch(/^keepwarm is off/)
    release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('the shared always switch across a turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const holdOnce = (op: 'get' | 'set' | 'delete', key: string) => {
    let armed = false
    let release = () => {}
    const gate = async (o: 'get' | 'set' | 'delete', k: string) => {
      if (armed && o === op && k === key) {
        armed = false
        await new Promise<void>(r => { release = r })
      }
    }
    return { gate, arm: () => { armed = true }, release: () => release() }
  }

  test('/keepwarm off while the turn reads the switch is not undone by the old value', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    h.arm()
    const finishing = $.turn.complete(turn())
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('/keepwarm off during a cold-writing turn also stops its three-hour auto-warm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    const before = w.forks.length
    h.arm()
    const finishing = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(before)
  })

  test('always turned back on in another session reaches a session that saw it off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    store.delete('always')
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect((await $.command.run(run('cache-tax', ''))).text).not.toMatch(/\(always\)/)
    store.set('always', true)
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 14 * HOUR)
  })
})

describe('/keepwarm off while a turn is running', () => {
  test('a cold write landing after the off does not reopen three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    await $.prompt.submit(prompt('hi'))
    // The paid resend's request is out when /keepwarm off runs, and its turn finishes after.
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.command.run(run('keepwarm', 'off'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('without an off the same cold write still arms three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.get('deadline:S1')).toBe(START + 2 * HOUR + 3 * HOUR)
  })
})

describe('keepwarm handover', () => {
  // A 1h window with a turn at START pings at 50m and ends at 60m; the handoff slot is 100m.
  const SLOT = 100 * MIN
  type Engine = Parameters<TestBody>[0]
  const own: PromptSubmitInput = { text: '/handoff keepwarm', wait: false, origin: { kind: 'plugin', name: 'cache-tax' }, command: { name: 'handoff', args: 'keepwarm' } }
  const file = (name: string, size = 100, kind: FsEntry['kind'] = 'file', mtimeMs = 0): FsEntry => ({ name, kind, size, mtimeMs, isLink: false })
  const NAME = '2026-10-20_1450 - keepwarm_handover.md'
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  const gate = () => {
    let open = () => {}
    let reached = () => {}
    const at = new Promise<void>(r => { reached = r })
    const opened = new Promise<void>(r => { open = r })
    return { wait: async () => { reached(); await opened }, at, open: () => open() }
  }
  let ids = 0
  const startTurn = async ($: Engine) => { const turnId = 'x' + ++ids; await $.turn.start({ text: '', turnId }); return turnId }
  const finish = async ($: Engine, turnId: string, over: Partial<AnsweredTurn> = {}) => $.turn.complete(turn({ turnId, ...over }))

  async function setup($: Engine, on: On, opts: Parameters<typeof world>[2] & { reject?: boolean; every?: string } = {}) {
    const clock = mock.clock(on, { now: START })
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => {
      args.push(String(e.args))
      if (opts.reject) throw new Error('engine busy')
      return { text: '' }
    })
    const w = world(on, Array(10).fill(warm), { commands: ['handoff'], ...opts })
    await $.session.start(session)
    await $.command.run(run('keepwarm', opts.every ? `1h every ${opts.every}` : '1h'))
    await $.turn.complete(turn())
    return { clock, args, w }
  }
  const handed = (w: { logs: string[] }) => w.logs.filter(l => l.startsWith('/handoff turn'))

  test('dispatches /handoff keepwarm, logs the turn\'s usage and the new file, and frees the slot', async ($, on) => {
    const files: FsEntry[] = [file('notes.md')]
    const { clock, args, w } = await setup($, on, { files })
    await clock.advance(SLOT)
    expect(args).toEqual(['keepwarm'])
    const turnId = (await $.prompt.submit(own), await startTurn($))
    files.push(file(NAME, 4200))
    await finish($, turnId)
    expect(handed(w)).toEqual(['/handoff turn finished, read 200k / wrote 500 tokens, $0.06'])
    expect(w.logs).toContain(`handover file appeared: ${NAME} (4,200 bytes)`)
    await clock.advance(3 * MIN)
    expect(w.logs.some(l => l.includes('never started'))).toBe(false)
  })

  test('a same-name file from before, an empty file and a directory are not counted', async ($, on) => {
    const files: FsEntry[] = [file(NAME)]
    const { clock, w } = await setup($, on, { files })
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    files.push(file('2026-10-20_1450_2 - keepwarm_handover.md', 0), file('2026-10-20_1451 - keepwarm_handover.md', 0, 'dir'), file('2026-10-20_1451 - handover.md'))
    await finish($, turnId)
    expect(w.logs).toContain('no new handover file in /work')
  })

  test('a listing error after the turn is logged and the turn still completes', async ($, on) => {
    let fail = false
    const { clock, w } = await setup($, on, { listError: () => fail ? 'EACCES' : null })
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    fail = true
    expect((await finish($, turnId)).text).toBe('ok')
    // The harness reports a throwing hook as unanswered, so only the prefix is fixed.
    expect(w.logs.some(l => l.startsWith('could not check for the handover ('))).toBe(true)
  })

  test('a person\'s turn while the handoff is queued is not claimed, and the late submission is refused', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(SLOT)
    await $.prompt.submit(prompt('back again'))
    await finish($, await startTurn($))
    expect(handed(w)).toEqual([])
    const r = await $.prompt.submit(own)
    expect(r.drop).toMatch(/a request came in after the window ended/)
    expect(w.entered).not.toContain('/handoff keepwarm')
  })

  test('/keepwarm off, /clear and compaction cancel a queued handoff, which is then refused', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(SLOT)
    await $.command.run(run('keepwarm', 'off'))
    expect((await $.prompt.submit(own)).drop).toMatch(/it was cancelled/)
    expect(w.logs).toContain('/handoff keepwarm refused: it was cancelled')
    // Released by the refusal: a second copy finds nothing pending.
    expect((await $.prompt.submit(own)).drop).toMatch(/no handoff was pending/)
  })

  test('compaction cancels a queued handoff', async ($, on) => {
    const { clock } = await setup($, on)
    await clock.advance(SLOT)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect((await $.prompt.submit(own)).drop).toMatch(/it was cancelled/)
  })

  test('a submission that arrives after the cache went cold is refused', async ($, on) => {
    // every 59m: ping at 59m, window ends 60m, slot at 118m, cold at 119m.
    const { clock, args } = await setup($, on, { every: '59m' })
    await clock.advance(118 * MIN)
    expect(args).toEqual(['keepwarm'])
    await clock.advance(1 * MIN)
    expect((await $.prompt.submit(own)).drop).toMatch(/the cache went cold/)
  })

  test('a turn that starts while the submission is still pending is the handoff\'s', async ($, on) => {
    const g = gate()
    const { clock, w } = await setup($, on, { submitGate: g.wait })
    await clock.advance(SLOT)
    const p = $.prompt.submit(own)
    await g.at
    const turnId = await startTurn($)
    g.open()
    await p
    await finish($, turnId)
    expect(handed(w)).toHaveLength(1)
    expect(handed(w)[0]).not.toMatch(/may not be/)
  })

  test('a person\'s prompt after admission keeps the record and marks the claim ambiguous', async ($, on) => {
    const g = gate()
    const { clock, w } = await setup($, on, { submitGate: g.wait })
    await clock.advance(SLOT)
    const p = $.prompt.submit(own)
    await g.at
    await $.prompt.submit(prompt('hello'))
    const turnId = await startTurn($)
    g.open()
    await p
    await finish($, turnId)
    expect(handed(w)[0]).toMatch(/may not be the handoff's own turn/)
  })

  test('the start deadline after admission only logs; the turn is still tracked', async ($, on) => {
    const g = gate()
    const { clock, w } = await setup($, on, { submitGate: g.wait })
    await clock.advance(SLOT)
    const p = $.prompt.submit(own)
    await g.at
    await clock.advance(3 * MIN)
    expect(w.logs).toContain('/handoff admitted but its turn has not started')
    const turnId = await startTurn($)
    g.open()
    await p
    await finish($, turnId)
    expect(handed(w)).toHaveLength(1)
  })

  test('a handoff that never reaches the gate is cancelled at three minutes and refused if it comes later', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(SLOT + 3 * MIN)
    expect(w.logs).toContain('/handoff was queued but never started; automatic handoffs are off in this session until it restarts')
    // An unrelated turn is not claimed.
    await finish($, await startTurn($))
    expect(handed(w)).toEqual([])
    expect((await $.prompt.submit(own)).drop).toMatch(/it was cancelled/)
  })

  test('a drop further down releases the record and the next turn is not claimed', async ($, on) => {
    const { clock, w } = await setup($, on, { dropHandoff: 'a hook said no' })
    await clock.advance(SLOT)
    expect((await $.prompt.submit(own)).drop).toBe('a hook said no')
    expect(w.logs).toContain('/handoff was refused further down: a hook said no')
    await finish($, await startTurn($))
    expect(handed(w)).toEqual([])
  })

  test('a rejected $.command.run releases the record and the next turn is not claimed', async ($, on) => {
    const { clock, w } = await setup($, on, { reject: true })
    await clock.advance(SLOT)
    expect(w.logs.some(l => l.startsWith('the handoff did not run, '))).toBe(true)
    await finish($, await startTurn($))
    expect(handed(w)).toEqual([])
    expect((await $.prompt.submit(own)).drop).toMatch(/no handoff was pending/)
  })

  test('a large cache write on the handoff turn is scored but opens no window', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    await finish($, turnId, { usage: usage({ cache_creation_input_tokens: 300000, cache_read_input_tokens: 0 }) })
    expect(w.logs.some(l => l.startsWith('cold write of 300k tokens paid') && !l.includes('Keeping'))).toBe(true)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(4 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('the finish timer logs a stalled handoff turn and keeps waiting for it', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    await clock.advance(20 * MIN)
    expect(w.logs).toContain('/handoff started but has not finished (a permission prompt or question may be waiting)')
    await finish($, turnId)
    expect(handed(w)).toHaveLength(1)
  })

  test('/keepwarm off while the handoff reads the folder sends nothing', async ($, on) => {
    const g = gate()
    let held = false
    const { clock, args } = await setup($, on, { listGate: () => held ? g.wait() : Promise.resolve() })
    held = true
    void clock.advance(SLOT)
    await g.at
    await $.command.run(run('keepwarm', 'off'))
    g.open()
    await flush()
    await clock.advance(MIN)
    expect(args).toEqual([])
  })

  test('/keepwarm off while the window is ending schedules no handoff', async ($, on) => {
    const g = gate()
    let held = false
    const store = new Map<string, unknown>()
    const { clock, args } = await setup($, on, { store, storeGate: async (op, key) => { if (held && op === 'delete' && key === 'deadline:S1') await g.wait() } })
    held = true
    void clock.advance(60 * MIN)
    await g.at
    held = false
    const off = $.command.run(run('keepwarm', 'off'))
    g.open()
    await off
    await flush()
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('a short window opened and over before the submission arrives still refuses it', async ($, on) => {
    const { clock } = await setup($, on)
    await clock.advance(SLOT)
    await $.command.run(run('keepwarm', '1m'))
    await clock.advance(1 * MIN)
    expect((await $.prompt.submit(own)).drop).toMatch(/a keepwarm window opened/)
  })

  test('another plugin\'s prompt after admission marks the claim ambiguous', async ($, on) => {
    const g = gate()
    const { clock, w } = await setup($, on, { submitGate: g.wait })
    await clock.advance(SLOT)
    const p = $.prompt.submit(own)
    await g.at
    await $.prompt.submit({ text: 'from a peer plugin', wait: false, origin: { kind: 'plugin', name: 'other' } })
    const turnId = await startTurn($)
    g.open()
    await p
    await finish($, turnId)
    expect(handed(w)[0]).toMatch(/may not be the handoff's own turn/)
  })

  test('the handoff\'s cost is priced per request, each at its own tier', async ($, on) => {
    // Two Haiku 5.5 requests of 60k each: short-prompt rates, not the long tier their 120k sum would take.
    const step = usage({ model: 'claude-haiku-5-5', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 60000, cache_creation_input_tokens: 0 })
    const { clock, w } = await setup($, on, { steps: [] })
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    w.steps.push(step, step)
    for (const index of [0, 1]) for await (const c of $.turn.step({ turnId, index, model: 'claude-haiku-5-5', messageCount: 2 })) void c
    await finish($, turnId, { usage: usage({ model: 'claude-haiku-5-5', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 120000, cache_creation_input_tokens: 0 }) })
    expect(handed(w)[0]).toMatch(/, \$0\.00$/)
  })

  test('a handoff with a request at an unknown model reports no price', async ($, on) => {
    const { clock, w } = await setup($, on, { steps: [] })
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    w.steps.push(usage({ model: 'mystery-1' }), usage({ model: 'claude-fable-5-1' }))
    for (const index of [0, 1]) for await (const c of $.turn.step({ turnId, index, model: 'claude-fable-5-1', messageCount: 2 })) void c
    await finish($, turnId)
    expect(handed(w)[0]).toMatch(/, n\/a$/)
  })

  test('with no handover recorded, session start names the newest only as possibly another session\'s', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { files: [file('2026-10-19_0900 - handover.md', 10, 'file', 5), file('2026-10-20_1450 - keepwarm_handover.md', 10, 'file', 9), file('2026-10-21_0000 - handover.md', 10, 'dir', 99), file('handover.md', 10, 'file', 100)] })
    await $.session.start(session)
    expect(w.logs).toContain('no handover recorded for this session. Newest in this folder, possibly another session\'s: 2026-10-20_1450 - keepwarm_handover.md')
    expect(w.logs.some(l => l.startsWith('this session\'s handover'))).toBe(false)
  })

  test('a handoff records its file for this session, and the next start names it over a newer one', async ($, on) => {
    const store = new Map<string, unknown>()
    const files: FsEntry[] = [file('notes.md')]
    const { clock, w } = await setup($, on, { files, store })
    await clock.advance(SLOT)
    await $.prompt.submit(own)
    const turnId = await startTurn($)
    files.push(file(NAME, 4200, 'file', 10))
    await finish($, turnId)
    expect(store.get('handover:S1')).toEqual({ dir: '/work', name: NAME })
    // Another session in the same folder writes a newer handover.
    files.push(file('2026-10-21_0900 - keepwarm_handover.md', 900, 'file', 20))
    await $.session.start(session)
    expect(w.logs).toContain(`this session's handover: ${NAME}`)
    expect(w.logs.some(l => l.includes('2026-10-21_0900'))).toBe(false)
  })

  test('another session\'s record is not this session\'s handover', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['handover:S1', { dir: '/work', name: NAME }]])
    const w = world(on, [], { sid: 'S2', store, files: [file(NAME, 10, 'file', 9)] })
    await $.session.start(session)
    expect(w.logs).toContain(`no handover recorded for this session. Newest in this folder, possibly another session's: ${NAME}`)
    expect(store.has('handover:S1')).toBe(true)
  })

  test('a recorded handover whose file has gone is dropped, and the notice falls back', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['handover:S1', { dir: '/work', name: NAME }]])
    const w = world(on, [], { store, files: [file('2026-10-21_0900 - keepwarm_handover.md', 10, 'file', 9)] })
    await $.session.start(session)
    expect(store.has('handover:S1')).toBe(false)
    expect(w.logs).toContain('no handover recorded for this session. Newest in this folder, possibly another session\'s: 2026-10-21_0900 - keepwarm_handover.md')
  })

  test('a record from another folder is not named', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['handover:S1', { dir: '/elsewhere', name: NAME }]])
    const w = world(on, [], { store, files: [file(NAME, 10, 'file', 9)] })
    await $.session.start(session)
    expect(w.logs.some(l => l.startsWith('this session\'s handover'))).toBe(false)
  })
})

describe('idle handoff', () => {
  type Engine = Parameters<TestBody>[0]
  const own: PromptSubmitInput = { text: '/handoff keepwarm', wait: false, origin: { kind: 'plugin', name: 'cache-tax' }, command: { name: 'handoff', args: 'keepwarm' } }
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  // Hook calls settle across real macrotasks; manually fired timers need this rather than microtask flushing.
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const gate = () => {
    let open = () => {}
    let reached = () => {}
    const at = new Promise<void>(r => { reached = r })
    const opened = new Promise<void>(r => { open = r })
    return { wait: async () => { reached(); await opened }, at, open: () => open() }
  }
  let ids = 0
  const startTurn = async ($: Engine) => { const turnId = 'i' + ++ids; await $.turn.start({ text: '', turnId }); return turnId }
  const card = async ($: Engine) => String((await $.command.run(run('cache-tax', ''))).text).split('\n').find(l => l.startsWith('handoff')) ?? ''

  // A 250k live conversation, handoff listed, no window: the first turn lands at START, so the slot is START + 50m.
  async function setup($: Engine, on: On, opts: Parameters<typeof world>[2] & { noTurn?: boolean } = {}) {
    const clock = mock.clock(on, { now: START })
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    const live = opts.live ?? { tokens: 250000 }
    const w = world(on, Array(10).fill(warm), { commands: ['handoff'], ...opts, live })
    await $.session.start(session)
    if (!opts.noTurn) await $.turn.complete(turn())
    return { clock, args, w, live }
  }

  test('runs /handoff keepwarm once at 50 idle minutes, and again only after a real turn', async ($, on) => {
    const { clock, args, w } = await setup($, on)
    expect(await card($)).toMatch(/^handoff {5}idle handoff on, due \d\d:\d\d$/)
    expect(w.status.at(-1)).toMatch(/^idle handoff at \d\d:\d\d$/)
    await clock.advance(49 * MIN)
    expect(args).toEqual([])
    await clock.advance(MIN)
    expect(args).toEqual(['keepwarm'])
    expect(w.logs).toContain('idle handoff: running /handoff keepwarm (context 250k, idle 50m)')
    expect(await card($)).toBe('handoff     idle handoff on, queued')
    await $.prompt.submit(own)
    const id = await startTurn($)
    expect(await card($)).toBe('handoff     idle handoff on, running')
    await $.turn.complete(turn({ turnId: id }))
    expect(w.logs.some(l => l.startsWith('/handoff turn finished'))).toBe(true)
    expect(await card($)).toBe('handoff     idle handoff on, not due: done this stretch')
    await clock.advance(3 * HOUR)
    expect(args.length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(args.length).toBe(2)
    expect(w.forks.length).toBe(0)
  })

  for (const [name, opts, reason] of [
    ['under 200k of live context', { live: { tokens: 150000 } }, 'context under 200k'],
    ['a context size that is only the summed fallback', { live: {} }, 'context size unknown'],
  ] as const) {
    test(`never runs with ${name}`, async ($, on) => {
      const { clock, args } = await setup($, on, opts)
      expect(await card($)).toBe(`handoff     idle handoff on, not due: ${reason}`)
      await clock.advance(2 * HOUR)
      expect(args).toEqual([])
    })
  }

  test('never runs when /handoff is not listed, and does not retry in the same stretch', async ($, on) => {
    const { clock, args, w } = await setup($, on, { commands: [] })
    await clock.advance(55 * MIN)
    expect(await card($)).toBe('handoff     idle handoff on, not due: not scheduled yet')
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
    expect(w.logs.some(l => l.startsWith('idle handoff:'))).toBe(false)
    expect(await card($)).toBe('handoff     idle handoff on, not due: too close to the cache going cold')
  })

  test('the switch turns it off and on, and persists across sessions', async ($, on) => {
    const store = new Map<string, unknown>()
    const { clock, args } = await setup($, on, { store })
    await clock.advance(10 * MIN)
    expect((await $.command.run(run('keepwarm', 'idle-handoff off'))).text).toBe('idle handoff off')
    expect(store.get('idleHandoff')).toBe(false)
    expect(await card($)).toBe('handoff     idle handoff off (/keepwarm idle-handoff on)')
    await clock.advance(30 * MIN)
    expect((await $.command.run(run('keepwarm', 'idle on'))).text).toMatch(/^idle handoff on: /)
    expect(store.has('idleHandoff')).toBe(false)
    await clock.advance(10 * MIN)
    expect(args).toEqual(['keepwarm'])
    expect((await $.command.run(run('keepwarm', 'idle maybe'))).text).toBe('/keepwarm idle-handoff takes on or off')
  })

  test('the switch read at session start', async ($, on) => {
    const store = new Map<string, unknown>([['idleHandoff', false]])
    const { clock, args } = await setup($, on, { store })
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('always on and an armed window leave it to the window', async ($, on) => {
    const { clock, args, w } = await setup($, on)
    await $.command.run(run('keepwarm', '90m'))
    expect(await card($)).toBe('handoff     idle handoff on, not due: a keepwarm window is armed')
    await clock.advance(55 * MIN)
    expect(args).toEqual([])
    expect(w.forks.length).toBe(1)
    await $.command.run(run('keepwarm', 'always'))
    await $.turn.complete(turn())
    expect(await card($)).toBe('handoff     idle handoff on, not due: always is on')
  })

  test('a window that ends warm still hands off as a window, once', async ($, on) => {
    const { clock, args, w } = await setup($, on)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    expect(args).toEqual(['keepwarm'])
    expect(w.logs.some(l => l.startsWith('idle handoff:'))).toBe(false)
    const id = (await $.prompt.submit(own), await startTurn($))
    await $.turn.complete(turn({ turnId: id }))
    await clock.advance(3 * HOUR)
    expect(args.length).toBe(1)
  })

  test('a window stopped by a cold ping, then a turn, schedules the idle handoff', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    const w = world(on, [{ read: 0, write: 200000 }], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '90m'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: /)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: .* · idle handoff at \d\d:\d\d$/)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a prompt before the slot moves it to 50 minutes after the new turn', async ($, on) => {
    const { clock, args } = await setup($, on)
    await clock.advance(49 * MIN)
    await $.turn.complete(turn())
    await clock.advance(11 * MIN)
    expect(args).toEqual([])
    await clock.advance(39 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a long main turn holds it, and its completion schedules afresh', async ($, on) => {
    const { clock, args } = await setup($, on)
    await clock.advance(10 * MIN)
    const id = await startTurn($)
    await clock.advance(55 * MIN)
    expect(args).toEqual([])
    expect(await card($)).toBe('handoff     idle handoff on, not due: a turn is in progress')
    await $.turn.complete(turn({ turnId: id, durationMs: 55 * MIN }))
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('/keepwarm off ends this stretch\'s idle handoff; the next turn brings it back', async ($, on) => {
    const { clock, args } = await setup($, on)
    await clock.advance(30 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(await card($)).toBe('handoff     idle handoff on, not due: done this stretch')
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('/keepwarm off during the completion of a turn wins over that turn', async ($, on) => {
    const store = new Map<string, unknown>()
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { store, storeGate: async (op, key) => { if (hold && op === 'get' && key === 'idleHandoff') await g.wait() } })
    hold = true
    const done = $.turn.complete(turn())
    await g.at
    hold = false
    await $.command.run(run('keepwarm', 'off'))
    g.open()
    await done
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('compaction, /clear and a resume with no turn schedule nothing', async ($, on) => {
    const { clock, args } = await setup($, on)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect(await card($)).toBe('handoff     idle handoff on, not due: waiting for a turn in this session')
    await clock.advance(2 * HOUR)
    await $.turn.complete(turn())
    await $.classic.SessionStart({ source: 'clear' })
    await clock.advance(2 * HOUR)
    await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 60, context_tokens: 300000 })
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('/keepwarm off while the dispatch awaits the folder listing refuses it', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args, w } = await setup($, on, { listGate: async () => { if (hold) await g.wait() } })
    hold = true
    const tick = clock.advance(50 * MIN)
    await g.at
    hold = false
    await $.command.run(run('keepwarm', 'off'))
    g.open()
    await tick
    await flush()
    expect(args).toEqual([])
    expect(w.logs.some(l => l.startsWith('idle handoff:'))).toBe(false)
    expect(await card($)).toBe('handoff     idle handoff on, not due: done this stretch')
  })

  test('the gate refuses an idle handoff after the switch went off, or while another turn runs', async ($, on) => {
    const { clock, w } = await setup($, on)
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', 'idle-handoff off'))
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm (idle) skipped, it was cancelled')
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    await startTurn($)
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm (idle) skipped, a turn is in progress')
    expect(w.logs).toContain('/handoff keepwarm (idle) refused: a turn is in progress')
  })

  test('a timer woken after the 59-minute cutoff sends nothing', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    world(on, [], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 70 * MIN
    for (const t of timers.splice(0)) t()
    await settle()
    expect(args).toEqual([])
  })

  test('stale idle timers and repeated reconciliation leave exactly one dispatch', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    // Cancellation is ignored here, so every timer ever set fires: only the current owner's may act.
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    world(on, [], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await Promise.all([1, 2, 3].map(() => $.command.run(run('keepwarm', 'idle-handoff on'))))
    expect(timers.length).toBe(4)
    now += 50 * MIN
    for (const t of timers.splice(0)) t()
    await settle()
    expect(args).toEqual(['keepwarm'])
  })

  // A clock whose next read can be held, so a reconciliation can be parked across its one await.
  function heldClock(on: On) {
    const c = { now: START, hold: false, timers: [] as Array<() => void>, g: gate() }
    on('clock.now', async () => {
      if (c.hold) { c.hold = false; await c.g.wait() }
      return { value: c.now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { c.timers.push(() => r({ value: undefined })) }))
    return c
  }

  test('a reconciliation parked on the clock yields to a later one', async ($, on) => {
    const c = heldClock(on)
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    world(on, [], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    c.hold = true
    const first = $.command.run(run('keepwarm', 'idle-handoff on'))
    await c.g.at
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    const due = await card($)
    c.g.open()
    await first
    expect(await card($)).toBe(due)
    c.now += 50 * MIN
    for (const t of c.timers.splice(0)) t()
    await settle()
    expect(args).toEqual(['keepwarm'])
  })

  test('a reconciliation parked on the clock while the timer moves to preparing replaces nothing', async ($, on) => {
    const c = heldClock(on)
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    world(on, [], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    c.now += 50 * MIN
    c.hold = true
    const parked = $.command.run(run('keepwarm', 'idle-handoff on'))
    await c.g.at
    for (const t of c.timers.splice(0)) t()
    await settle()
    expect(args).toEqual(['keepwarm'])
    c.g.open()
    await parked
    await settle()
    expect(await card($)).toBe('handoff     idle handoff on, queued')
    expect(c.timers.length).toBe(1)
    expect((await $.prompt.submit(own)).drop).toBe(undefined)
  })

  test('a repeated off still beats a stale completion read', async ($, on) => {
    const store = new Map<string, unknown>()
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { store, storeGate: async (op, key) => { if (hold && op === 'get' && key === 'idleHandoff') { hold = false; await g.wait() } } })
    store.set('idleHandoff', true)
    await $.command.run(run('keepwarm', 'idle-handoff off'))
    store.set('idleHandoff', true)
    hold = true
    const done = $.turn.complete(turn())
    await g.at
    const off = $.command.run(run('keepwarm', 'idle-handoff off'))
    g.open()
    await Promise.all([done, off])
    expect(await card($)).toBe('handoff     idle handoff off (/keepwarm idle-handoff on)')
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('reconciliation while preparing or queued leaves the owner and its gate standing', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args, w } = await setup($, on, { listGate: async () => { if (hold) { hold = false; await g.wait() } } })
    hold = true
    const tick = clock.advance(50 * MIN)
    await g.at
    expect(await card($)).toBe('handoff     idle handoff on, preparing')
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    g.open()
    await tick
    expect(args).toEqual(['keepwarm'])
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    expect((await $.prompt.submit(own)).drop).toBe(undefined)
    const id = await startTurn($)
    await $.turn.complete(turn({ turnId: id }))
    expect(w.logs.some(l => l.startsWith('/handoff turn finished'))).toBe(true)
  })

  test('a late dispatch whose submission arrives after the 59-minute cutoff is refused', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const args: string[] = []
    on('command.run', { command: 'handoff' }, ($, e) => { args.push(String(e.args)); return { text: '' } })
    world(on, [], { commands: ['handoff'], live: { tokens: 250000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    // A host that woke late: the timer runs at 57m30s, inside the cutoff, and the submission lands after it.
    now += 57.5 * MIN
    for (const t of timers.splice(0)) t()
    await settle()
    expect(args).toEqual(['keepwarm'])
    now += 1.7 * MIN
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm (idle) skipped, too close to the cache going cold')
  })

  test('a timer due during completion bookkeeping sends nothing, and one schedule follows', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { store: new Map(), storeGate: async (op, key) => { if (hold && op === 'get' && key === 'idleHandoff') { hold = false; await g.wait() } } })
    await clock.advance(49 * MIN)
    hold = true
    const done = $.turn.complete(turn())
    await g.at
    await clock.advance(2 * MIN)
    expect(args).toEqual([])
    g.open()
    await done
    await clock.advance(47 * MIN)
    expect(args).toEqual([])
    await clock.advance(MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a turn during an abandoned window preparation still gets its idle handoff', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { listGate: async () => { if (hold) { hold = false; await g.wait() } } })
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    hold = true
    const tick = clock.advance(100 * MIN)
    await g.at
    await $.turn.complete(turn())
    g.open()
    await tick
    await flush()
    expect(args).toEqual([])
    expect(await card($)).toMatch(/^handoff {5}idle handoff on, due \d\d:\d\d$/)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a turn while an idle handoff is queued gets its own once the old one is refused', async ($, on) => {
    const { clock, args } = await setup($, on)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
    await $.turn.complete(turn())
    expect(await card($)).toBe('handoff     idle handoff on, queued')
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm (idle) skipped, a request came in')
    await flush()
    expect(await card($)).toMatch(/^handoff {5}idle handoff on, due \d\d:\d\d$/)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm', 'keepwarm'])
  })

  test('a turn while an idle handoff is preparing gets its own once the old one is abandoned', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { listGate: async () => { if (hold) { hold = false; await g.wait() } } })
    hold = true
    const tick = clock.advance(50 * MIN)
    await g.at
    await $.turn.complete(turn())
    g.open()
    await tick
    await flush()
    expect(args).toEqual([])
    expect(await card($)).toMatch(/^handoff {5}idle handoff on, due \d\d:\d\d$/)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a stalled idle handoff turns idle handoffs off until restart, even after its late refusal', async ($, on) => {
    const { clock, args, w } = await setup($, on)
    await clock.advance(50 * MIN)
    await clock.advance(3 * MIN)
    expect(w.logs.some(l => l.includes('never started'))).toBe(true)
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm (idle) skipped, it was cancelled')
    await flush()
    expect(await card($)).toBe('handoff     idle handoff on, not due: automatic handoffs are off after a stalled handoff (until restart)')
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(args).toEqual(['keepwarm'])
    // The window kind stays off too.
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(args).toEqual(['keepwarm'])
  })

  test('a turn while a window handoff is queued gets an idle handoff once that is refused', async ($, on) => {
    const { clock, args } = await setup($, on)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    expect(args).toEqual(['keepwarm'])
    await $.turn.complete(turn())
    expect(await card($)).toBe('handoff     idle handoff on, not due: a handoff is queued')
    expect((await $.prompt.submit(own)).drop).toBe('cache-tax: /handoff keepwarm skipped, a request came in after the window ended')
    await flush()
    expect(await card($)).toMatch(/^handoff {5}idle handoff on, due \d\d:\d\d$/)
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm', 'keepwarm'])
  })

  test('overlapping window-end decisions keep the idle handoff off until the last one is done', async ($, on) => {
    const gates = [gate(), gate()]
    let held = 0
    let hold = false
    const { clock, args } = await setup($, on, { cmdGate: async () => { if (hold) { hold = false; await gates[held++].wait() } } })
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    hold = true
    const first = clock.advance(60 * MIN)
    await gates[0].at
    await $.command.run(run('keepwarm', '1m'))
    hold = true
    const second = clock.advance(MIN)
    await gates[1].at
    gates[0].open()
    await first
    await flush()
    expect(await card($)).toBe('handoff     idle handoff on, not due: a window is ending')
    gates[1].open()
    await second
    await flush()
    expect(await card($)).toBe('handoff     idle handoff on, not due: a window-end handoff is pending')
    await clock.advance(50 * MIN)
    expect(args).toEqual(['keepwarm'])
  })

  test('a window-end handoff being prepared holds off the idle one', async ($, on) => {
    const g = gate()
    let hold = false
    const { clock, args, w } = await setup($, on, { listGate: async () => { if (hold) { hold = false; await g.wait() } } })
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    hold = true
    const tick = clock.advance(100 * MIN)
    await g.at
    await $.command.run(run('keepwarm', 'idle-handoff off'))
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    expect(await card($)).toBe('handoff     idle handoff on, not due: a window-end handoff is pending')
    g.open()
    await tick
    await flush()
    expect(args).toEqual(['keepwarm'])
    expect(w.logs.some(l => l.startsWith('idle handoff:'))).toBe(false)
  })

  test('a completion read queued behind an on write does not undo a newer off', async ($, on) => {
    const store = new Map<string, unknown>()
    const g = gate()
    let hold = false
    const { clock, args } = await setup($, on, { store, storeGate: async (op, key) => { if (hold && op === 'delete' && key === 'idleHandoff') { hold = false; await g.wait() } } })
    await $.command.run(run('keepwarm', 'idle-handoff off'))
    hold = true
    const onCmd = $.command.run(run('keepwarm', 'idle-handoff on'))
    await g.at
    const done = $.turn.complete(turn())
    await flush()
    const offCmd = $.command.run(run('keepwarm', 'idle-handoff off'))
    await flush()
    g.open()
    await Promise.all([onCmd, done, offCmd])
    expect(store.get('idleHandoff')).toBe(false)
    expect(await card($)).toBe('handoff     idle handoff off (/keepwarm idle-handoff on)')
    await clock.advance(2 * HOUR)
    expect(args).toEqual([])
  })

  test('a failed save is reported and does not block the next one', async ($, on) => {
    const store = new Map<string, unknown>()
    let fail = true
    await setup($, on, { store, storeGate: async (op, key) => { if (fail && op === 'set' && key === 'idleHandoff') { fail = false; throw new Error('disk full') } } })
    // The harness reports a hook that threw in its own words; the reply carries whatever the store said.
    expect((await $.command.run(run('keepwarm', 'idle-handoff off'))).text).toMatch(/^idle handoff off, for this session only: saving it failed \(.+\)$/)
    expect(await card($)).toBe('handoff     idle handoff off (/keepwarm idle-handoff on)')
    expect((await $.command.run(run('keepwarm', 'idle-handoff off'))).text).toBe('idle handoff off')
    expect(store.get('idleHandoff')).toBe(false)
  })

  test('a window-end handoff in flight blocks the idle one, and the switch leaves it alone', async ($, on) => {
    const { clock, args } = await setup($, on)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(70 * MIN)
    expect(await card($)).toBe('handoff     idle handoff on, not due: a window-end handoff is pending')
    await $.command.run(run('keepwarm', 'idle-handoff off'))
    await $.command.run(run('keepwarm', 'idle-handoff on'))
    await clock.advance(30 * MIN)
    expect(args).toEqual(['keepwarm'])
    expect(await card($)).toBe('handoff     idle handoff on, not due: a handoff is queued')
  })
})
