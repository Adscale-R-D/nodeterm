// Pull request CI + mergeability per repository: when to read it, what the board is told, and how
// an undecided PR is chased without webhooks. The GraphQL read itself is the client's; this module
// owns only the decisions, so each rule can be pressed by a test without a network.
//
// WHEN a read happens — nothing else triggers one:
//  1. The issues heartbeat reported a change. A push, a merge, a label, a comment all move the
//     repository's most recently updated item; a finished check run does NOT, which is why:
//  2. An undecided PR (mergeability UNKNOWN, or a rollup still PENDING) is CHASED — 30 s, 1 min,
//     2 min, then 5 min, at most 12 reads per episode — and only while a board is VISIBLE. The
//     renderer asserts visibility by asking (`claimChase`); a hidden or closed board stops asking.
//  3. The first heartbeat of an app run (nothing known yet), a user's own refresh, a snapshot that
//     is stale, or a read the rate budget skipped earlier (`owed`).
//
// A read the budget holds is skipped, never queued, and remembered as owed; a failed read keeps the
// last snapshot and marks it stale. Neither blanks what the board shows.
//
// Every read is also folded into the repository's persisted MEMORY (pull-memory.ts): what this
// machine has observed about each PR, and the one-time claims the merge-driven column move takes.
import {
  EMPTY_PULL_BOARD,
  PULL_CHASE_MAX,
  nextPullChase,
  pullChaseDue,
  pullStatusFrom,
  type GitHubPullBoard,
  type GitHubPullStatus,
  type PullChaseState,
  type PullLifecycle
} from '../../shared/github-pull-status'
import type { PullStatusRead } from './graphql-pulls'
import {
  claimInMemory,
  emptyPullMemory,
  noteWaitsInMemory,
  rememberPulls,
  waitKey,
  rememberedForBoard,
  withObservations,
  type PullMemory
} from './pull-memory'
import type { GitHubRequestCoordinator } from './request-coordinator'

export type PullReadReason = 'heartbeat' | 'foreground' | 'chase'

type PullRepositoryState = {
  pulls: GitHubPullStatus[]
  observedAt?: number
  /** When the read behind `pulls` STARTED (host clock). A PR wait armed after it cannot trust it. */
  readStartedAt?: number
  stale: boolean
  access: { ci: boolean; merge: boolean }
  truncated: boolean
  chase: PullChaseState | null
  /** A read was skipped by the rate budget; the next opportunity reads even if nothing changed. */
  owed: boolean
  inFlight?: Promise<void>
  /** Bumped by `forgetRepository` so nothing started before a cache clear can publish or persist. */
  generation: number
  memory?: PullMemory
  memoryLoad?: Promise<PullMemory>
  /** Saves run one after another, so the file always ends at the latest memory. */
  saving: Promise<void>
  /** Declared numbers GitHub answered NOT_FOUND for, and when. */
  missing: Map<number, number>
  /** When each declared number was last picked for a single-PR read (host clock): the pass picks
   *  the longest-waiting ones, so open PRs beyond the cap take turns instead of starving. */
  declaredPickedAt: Map<number, number>
  /** No retry read for unresolved declared PRs before this (host clock). */
  declaredRetryAt?: number
}

type TrackerOptions = {
  coordinator: GitHubRequestCoordinator
  now?: () => number
  /** Something the board shows changed for this repository key. */
  onChanged: (key: string, changedPullNumbers: number[]) => void
  /** Persistence for the memory; absent = memory lives for this process only. */
  memory?: {
    load(userId: string, repository: string): Promise<PullMemory>
    save(userId: string, repository: string, memory: PullMemory): Promise<void>
  }
  /** Every PR's lifecycle from the REST issues harvest, for remembered PRs the GraphQL read no
   *  longer lists. */
  harvest?: (key: string) => ReadonlyMap<number, PullLifecycle>
  /** PR numbers integration principals DECLARED on cards of projects bound to this repository key.
   *  They are kept on the board (and in the memory bound) whatever their age, and the ones the list
   *  read's window misses are read one by one (`declaredToRead`). */
  pinned?: (key: string) => ReadonlySet<number>
}

/** At most this many single-PR reads ride one list read; the rest wait for the next one. */
export const DECLARED_READS_PER_PASS = 10
/** A number GitHub answered "no such pull request" for is not asked again for this long. */
export const DECLARED_MISSING_TTL_MS = 60 * 60_000
/** While a declared PR is still not on the board (its read failed, the pass was capped or throttled,
 *  or the declaration arrived during a read already in flight), a quiet repository still reads again
 *  — at most this often, so a number that keeps failing costs one read per interval, not per poll. */
export const DECLARED_RETRY_MS = 5 * 60_000

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

/** Repository keys are `${userId}\0${repository}` — the issue service's own key. */
function splitKey(key: string): [string, string] {
  const at = key.indexOf('\0')
  return [key.slice(0, at), key.slice(at + 1)]
}

export class GitHubPullStatusTracker {
  private readonly states = new Map<string, PullRepositoryState>()
  private readonly now: () => number

  constructor(private readonly options: TrackerOptions) {
    this.now = options.now ?? Date.now
  }

  board(key: string): GitHubPullBoard {
    const state = this.states.get(key)
    const repository = splitKey(key)[1]
    // The host's clock, so a renderer can record when it armed the move in the same clock the host
    // stamps `mergedSeenAt` with (a Server Edition browser's clock may be minutes off).
    const now = this.now()
    if (!state) return { ...EMPTY_PULL_BOARD, access: { ...EMPTY_PULL_BOARD.access }, repository, now }
    return {
      repository,
      now,
      pulls: state.pulls.map((pull) => ({ ...pull, closes: [...pull.closes] })),
      ...(state.observedAt !== undefined ? { observedAt: state.observedAt } : {}),
      ...(state.readStartedAt !== undefined ? { readStartedAt: state.readStartedAt } : {}),
      stale: state.stale,
      access: { ...state.access },
      undecided: !!state.chase && state.chase.attempts < PULL_CHASE_MAX,
      truncated: state.truncated
    }
  }

  /**
   * The declared PRs a list read (`listed`, just returned) did not reach and that still need a
   * single-PR read: neither listed, nor remembered as finished (a finished PR's state is final and the
   * memory already holds it), nor recently answered "no such PR". Capped at `DECLARED_READS_PER_PASS`;
   * the longest-waiting numbers go first, so every open declared PR is read within a few passes.
   */
  async declaredToRead(key: string, listed: PullStatusRead): Promise<number[]> {
    const pinned = this.options.pinned?.(key)
    if (!pinned?.size) return []
    const state = this.stateFor(key)
    const memory = await this.memoryFor(key, state)
    const now = this.now()
    const seen = new Set([...listed.open.map((pull) => pull.number), ...listed.recent.map((pull) => pull.number)])
    const finished = new Set((state.memory ?? memory).pulls
      .filter((pull) => pull.lifecycle === 'merged' || pull.lifecycle === 'closed')
      .map((pull) => pull.number))
    for (const [number, at] of state.missing) {
      if (now - at >= DECLARED_MISSING_TTL_MS) state.missing.delete(number)
    }
    for (const number of [...state.declaredPickedAt.keys()]) {
      if (!pinned.has(number)) state.declaredPickedAt.delete(number)
    }
    // Never-read numbers first, then the ones read longest ago; newest number breaks a tie. Sorting by
    // number alone read the same ten open PRs on every pass, so an open PR below them was never read
    // for as long as ten higher ones stayed open (its card said "not read yet" for a day).
    const picked = [...pinned]
      .filter((number) => !seen.has(number) && !finished.has(number) && !state.missing.has(number))
      .sort((a, b) =>
        (state.declaredPickedAt.get(a) ?? -Infinity) - (state.declaredPickedAt.get(b) ?? -Infinity) || b - a)
      .slice(0, DECLARED_READS_PER_PASS)
    for (const number of picked) state.declaredPickedAt.set(number, now)
    return picked
  }

  /** GitHub answered "no such pull request" for a declared number. */
  noteMissing(key: string, number: number): void {
    const state = this.stateFor(key)
    if (state.missing.size > 1_000) state.missing.clear()
    state.missing.set(number, this.now())
  }

  /** The next opportunity reads even if nothing changed on GitHub (a declaration just arrived). */
  markOwed(key: string): void {
    this.stateFor(key).owed = true
  }

  /** Should the heartbeat that just ran be followed by a pull status read? */
  wantsReadAfterHeartbeat(key: string, input: { changed: boolean; foreground: boolean }): boolean {
    const state = this.states.get(key)
    return input.changed || input.foreground || !state || state.observedAt === undefined ||
      state.stale || state.owed || this.declaredRetryDue(key, state)
  }

  /** A declared PR is neither on the board nor answered "no such PR", and the retry interval has
   *  passed. Claims the interval when it answers true. */
  private declaredRetryDue(key: string, state: PullRepositoryState): boolean {
    const pinned = this.options.pinned?.(key)
    if (!pinned?.size) return false
    const now = this.now()
    if (state.declaredRetryAt !== undefined && now < state.declaredRetryAt) return false
    const onBoard = new Set(state.pulls.map((pull) => pull.number))
    const unresolved = [...pinned].some((number) => {
      const missingAt = state.missing.get(number)
      return !onBoard.has(number) && (missingAt === undefined || now - missingAt >= DECLARED_MISSING_TTL_MS)
    })
    if (!unresolved) return false
    state.declaredRetryAt = now + DECLARED_RETRY_MS
    return true
  }

  /**
   * Claims one chase read, synchronously, so two boards asking at once cannot both spend it. True
   * means the caller must now `read(…, 'chase')`. The attempt is counted HERE, before the read: a
   * chase read that fails still spends one of the twelve. The claim that spends the last one tells
   * the boards at once, so they stop asking.
   */
  claimChase(key: string): boolean {
    const state = this.states.get(key)
    if (!state || state.inFlight || !pullChaseDue(state.chase, this.now())) return false
    state.chase = { ...state.chase!, attempts: state.chase!.attempts + 1, lastReadAt: this.now() }
    if (state.chase.attempts >= PULL_CHASE_MAX) this.options.onChanged(key, [])
    return true
  }

  /**
   * The one-time permission to move a card for a set of merged PRs. The first caller wins, whichever
   * window it comes from, and the claim is persisted PER PR — a card the user dragged back is not
   * moved again for the same merges, even when the linked set later shrinks or grows. Refused unless
   * the set holds a PR that has not moved this card yet and that this card was noted WAITING on while
   * it was open (`noteWaits`): a card that first appeared after the merge never moves.
   */
  async claimMove(key: string, projectId: string, cardId: string, pulls: number[]): Promise<boolean> {
    const state = this.stateFor(key)
    const generation = state.generation
    const memory = await this.memoryFor(key, state)
    if (generation !== state.generation) return false
    const { memory: next, claimed } = claimInMemory(state.memory ?? memory, projectId, cardId, pulls)
    if (!claimed) return false
    state.memory = next
    this.persist(key, state)
    return true
  }

  /**
   * "This card is linked to these PRs, and they are still open." Recorded only for PRs the host
   * itself currently holds as open or a draft — the note is the evidence a later claim rests on, so
   * the host does not take the caller's word for the state. Returns how many notes were new.
   */
  async noteWaits(key: string, projectId: string, cardId: string, pulls: number[]): Promise<number> {
    const state = this.states.get(key)
    if (!state) return 0
    const generation = state.generation
    const memory = await this.memoryFor(key, state)
    if (generation !== state.generation) return 0
    const open = new Set(state.pulls
      .filter((pull) => pull.lifecycle === 'open' || pull.lifecycle === 'draft')
      .map((pull) => pull.number))
    const keys = pulls.filter((pull) => open.has(pull)).map((pull) => waitKey(projectId, cardId, pull))
    const current = state.memory ?? memory
    const next = noteWaitsInMemory(current, keys)
    if (next === current) return 0
    state.memory = next
    this.persist(key, state)
    return next.waits.length - current.waits.length
  }

  /**
   * Drops every repository state for `repository` (a cache clear or revoke). Resolves once any save
   * already under way has finished, so a caller deleting the file afterwards cannot have it written
   * back by a save that started before.
   */
  forgetRepository(repository: string): Promise<void> {
    const pending: Promise<void>[] = []
    for (const [key, state] of this.states) {
      if (!key.endsWith(`\0${repository}`)) continue
      state.generation += 1
      pending.push(state.saving)
      this.states.delete(key)
    }
    return Promise.all(pending).then(() => undefined)
  }

  /**
   * Reads now. `run` performs the GraphQL read (through the coordinator and the caller's epoch
   * checks); `userId` names the identity whose `graphql` budget it spends. Single-flight per key:
   * a read already in flight answers every caller that arrives meanwhile.
   */
  read(
    key: string,
    userId: string,
    reason: PullReadReason,
    run: () => Promise<PullStatusRead>
  ): Promise<void> {
    const state = this.stateFor(key)
    if (state.inFlight) return state.inFlight
    // Background reads (heartbeat, chase) respect the whole budget, including the floor kept for
    // the user's own tools. A read the user asked for respects only a hard limit.
    const throttle = this.options.coordinator.throttle(userId, this.now(), 'graphql')
    if (throttle && (reason !== 'foreground' || throttle.kind === 'rate-limited')) {
      state.owed = true
      return Promise.resolve()
    }
    const generation = state.generation
    const work = this.perform(key, state, generation, userId, run, reason)
    state.inFlight = work
    void work.finally(() => { if (state.inFlight === work) delete state.inFlight })
    return work
  }

  private async perform(
    key: string,
    state: PullRepositoryState,
    generation: number,
    userId: string,
    run: () => Promise<PullStatusRead>,
    reason: PullReadReason
  ): Promise<void> {
    const startedAt = this.now()
    let result: PullStatusRead
    try {
      result = await run()
    } catch (error) {
      if (generation !== state.generation) return
      const code = errorCode(error)
      if (code === 'configuration-changed') return
      if (code === 'rate-limited') {
        // The coordinator has recorded the hold; nothing was learned about the pull requests.
        state.owed = true
        return
      }
      if (code === 'insufficient-permission') {
        await this.publish(key, state, generation, {
          open: [], recent: [], access: { ci: false, merge: false }, truncated: false
        }, userId, startedAt, reason)
        return
      }
      const wasStale = state.stale
      state.stale = true
      // A failed chase read still waits its turn: the next one follows the schedule, not a retry loop.
      if (state.chase) state.chase = { ...state.chase, lastReadAt: this.now() }
      if (!wasStale) this.options.onChanged(key, [])
      return
    }
    if (generation !== state.generation) return
    await this.publish(key, state, generation, result, userId, startedAt, reason)
  }

  private async publish(
    key: string,
    state: PullRepositoryState,
    generation: number,
    result: PullStatusRead,
    userId: string,
    startedAt: number,
    reason: PullReadReason
  ): Promise<void> {
    const memory = await this.memoryFor(key, state)
    if (generation !== state.generation) return
    const now = this.now()
    if (result.rateLimit) {
      // The body's own reading, in case a proxy stripped the headers the client already fed in.
      this.options.coordinator.noteRateSample(userId, {
        resource: 'graphql',
        limit: result.rateLimit.limit,
        remaining: result.rateLimit.remaining,
        resetAt: result.rateLimit.resetAt
      })
    }
    const previous = new Map(state.pulls.map((pull) => [pull.number, pull]))
    const open = result.open.map((facts) => pullStatusFrom(facts, result.access, previous.get(facts.number)))
    const openNumbers = new Set(open.map((pull) => pull.number))
    const finished = result.recent
      .filter((pull) => !openNumbers.has(pull.number))
      .map((pull): GitHubPullStatus => ({
        number: pull.number,
        lifecycle: pull.lifecycle,
        headRefName: pull.headRefName,
        ...(pull.crossRepository ? { crossRepository: true as const } : {}),
        closes: []
      }))
    const listed = [...open, ...finished]
    const pinned = this.options.pinned?.(key) ?? new Set<number>()
    const remembered = rememberPulls(memory.pulls, listed, this.options.harvest?.(key) ?? new Map(), now, pinned)
    if (JSON.stringify(remembered) !== JSON.stringify(memory.pulls)) {
      state.memory = { ...(state.memory ?? memory), pulls: remembered }
      this.persist(key, state)
    }
    const rememberedByNumber = new Map(remembered.map((pull) => [pull.number, pull]))
    const listedNumbers = new Set(listed.map((pull) => pull.number))
    // A declared open PR this pass did not read (the single reads take turns, see `declaredToRead`)
    // keeps the status its last read gave it, unless the memory has since seen it finish.
    const carried = state.pulls.filter((pull) => pinned.has(pull.number) && !listedNumbers.has(pull.number) &&
      (pull.lifecycle === 'open' || pull.lifecycle === 'draft') &&
      (rememberedByNumber.get(pull.number)?.lifecycle ?? pull.lifecycle) === pull.lifecycle)
    for (const pull of carried) listedNumbers.add(pull.number)
    const pulls = [
      ...listed.map((pull) => withObservations(pull, rememberedByNumber.get(pull.number))),
      ...carried,
      ...rememberedForBoard(remembered, listedNumbers, now, pinned)
    ]
    const nextNumbers = new Set(pulls.map((pull) => pull.number))
    const changed = [
      ...pulls.filter((pull) => JSON.stringify(pull) !== JSON.stringify(previous.get(pull.number)))
        .map((pull) => pull.number),
      ...state.pulls.filter((pull) => !nextNumbers.has(pull.number)).map((pull) => pull.number)
    ]
    const accessChanged = state.access.ci !== result.access.ci || state.access.merge !== result.access.merge
    const wasStale = state.stale
    const chaseBefore = state.chase
    state.pulls = pulls
    state.observedAt = now
    state.readStartedAt = startedAt
    state.stale = false
    state.owed = false
    state.access = { ...result.access }
    state.truncated = result.truncated
    state.chase = nextPullChase(state.chase, open, now)
    const chaseChanged = !!chaseBefore !== !!state.chase
    // A FOREGROUND read was asked for (the board's refresh, or a pull request wait that needs a read
    // taken after it was armed): its answer is news even when nothing in it changed.
    if (changed.length || accessChanged || wasStale || chaseChanged || reason === 'foreground') {
      this.options.onChanged(key, changed)
    }
  }

  private memoryFor(key: string, state: PullRepositoryState): Promise<PullMemory> {
    if (state.memory) return Promise.resolve(state.memory)
    if (!state.memoryLoad) {
      const [userId, repository] = splitKey(key)
      state.memoryLoad = (this.options.memory
        ? this.options.memory.load(userId, repository)
        : Promise.resolve(emptyPullMemory())).catch(() => emptyPullMemory())
    }
    return state.memoryLoad.then((loaded) => {
      if (!state.memory) state.memory = loaded
      return state.memory
    })
  }

  private persist(key: string, state: PullRepositoryState): void {
    const save = this.options.memory?.save
    if (!save) return
    const [userId, repository] = splitKey(key)
    const generation = state.generation
    state.saving = state.saving.then(async () => {
      // Written at its turn with the LATEST memory, and never after the repository was forgotten.
      if (generation !== state.generation || !state.memory) return
      await save(userId, repository, state.memory)
    }).catch(() => undefined)
  }

  private stateFor(key: string): PullRepositoryState {
    let state = this.states.get(key)
    if (!state) {
      state = {
        pulls: [], stale: false, access: { ci: true, merge: true }, truncated: false,
        chase: null, owed: false, generation: 0, saving: Promise.resolve(), missing: new Map(),
        declaredPickedAt: new Map()
      }
      this.states.set(key, state)
    }
    return state
  }
}
