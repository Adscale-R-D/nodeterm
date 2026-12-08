import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  recordAgentEvent,
  turnInterruptEvent,
  recordQuestionResult,
  mirrorEntry,
  initAgentStatusMirror,
  _resetForTest
} from '../agent-status-mirror'
import { decidePreProbe } from './agent-message-decide'
import { DeliveryQueue, type DeliveryQueueDeps, type CancelTimer } from './delivery-queue'
import { MANAGED_SCRIPT_REVISION } from './hooks/managed-script'
import type { NormalizedAgentEvent } from '@shared/agents/normalize'
import { testTmpDir } from '../test-tmp'

/**
 * A status event nodeterm made ITSELF — the interrupt read off the transcript, the question answer
 * read off the transcript — carries no hook-script stamp, because no script posted it. It used to
 * overwrite the node's recorded `clientRevision` with `undefined`, so the next message was refused
 * `targetHookScriptStale` ("the session runs an outdated hook script"): a refusal that is final,
 * so the queue's flush on the interrupt's own `done` DROPPED every queued message, and every send
 * after it was refused until the node's next turn (measured on the Server Edition: an Esc at
 * 09:22:25, both queued sink updates refused 09:22:26; on another day 2 h 43 min of refusals).
 */

const NODE = 'node-1'
const SID = 'sess-1'

// What the hook server hands the mirror for a POST from a current, token-presenting script.
const posted = (e: Omit<NormalizedAgentEvent, 'nodeId' | 'agentId'>): NormalizedAgentEvent =>
  ({ nodeId: NODE, agentId: 'claude', sessionId: SID, verified: true, clientRevision: MANAGED_SCRIPT_REVISION, ...e })

const refusalFor = (nodeId: string) =>
  decidePreProbe({ targetLive: true, target: mirrorEntry(nodeId), tokenFilePresent: true })

describe('core-derived status events keep the node hook-script revision', () => {
  let dir: string
  beforeEach(() => {
    _resetForTest()
    dir = testTmpDir('nt-core-derived-')
    initAgentStatusMirror(path.join(dir, 'agent-status.json'))
  })
  afterEach(() => {
    _resetForTest()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('an interrupt read off the transcript is targetStatusStale (retryable), never targetHookScriptStale', () => {
    recordAgentEvent(posted({ kind: 'state', state: 'working', newTurn: true, turnId: 'turn-1' }))
    const ev = turnInterruptEvent(NODE, SID, 'turn-1')
    expect(ev).toBeDefined()
    recordAgentEvent(ev!)
    expect(mirrorEntry(NODE)?.state).toBe('done')
    expect(mirrorEntry(NODE)?.stateVerified).toBe(false)
    expect(mirrorEntry(NODE)?.clientRevision).toBe(MANAGED_SCRIPT_REVISION)
    expect(refusalFor(NODE)?.kind).toBe('targetStatusStale')
  })

  it('a question answer read off the transcript keeps the revision too', () => {
    recordAgentEvent(posted({ kind: 'state', state: 'working', newTurn: true, turnId: 'turn-1' }))
    recordAgentEvent(posted({ kind: 'state', state: 'waiting', askKind: 'question', questionId: 'toolu_q' }))
    expect(mirrorEntry(NODE)?.pendingQuestion).toBeDefined()
    expect(recordQuestionResult(NODE, SID, 'toolu_q')).toBeDefined()
    expect(mirrorEntry(NODE)?.state).toBe('working')
    expect(mirrorEntry(NODE)?.clientRevision).toBe(MANAGED_SCRIPT_REVISION)
    // Unverified (a transcript read is not a hook POST), so retryable and queued, never final.
    expect(refusalFor(NODE)?.kind).toBe('targetStatusStale')
  })

  it('a hook POST with no stamp still clears it: that IS a report of an old script', () => {
    recordAgentEvent(posted({ kind: 'state', state: 'working', newTurn: true, turnId: 'turn-1' }))
    recordAgentEvent({ nodeId: NODE, agentId: 'claude', sessionId: SID, kind: 'state', state: 'done', verified: false, clientRevision: undefined })
    expect(mirrorEntry(NODE)?.clientRevision).toBeUndefined()
    expect(refusalFor(NODE)?.kind).toBe('targetHookScriptStale')
  })

  it('a message queued while the turn ran survives the flush on the interrupt (it is re-queued, not dropped)', async () => {
    const timers: (() => void)[] = []
    const deps: DeliveryQueueDeps = {
      now: () => 1000,
      deliver: async (req) => refusalFor(req.targetNodeId) ?? { kind: 'delivered', traceId: 'd', traced: 'memory', receipt: 'observed', signal: 'newTurn' },
      trace: async () => ({ traceId: 't', traced: 'memory' }),
      schedule: (_ms, fn): CancelTimer => {
        timers.push(fn)
        return () => {}
      }
    }
    const queue = new DeliveryQueue(deps)
    recordAgentEvent(posted({ kind: 'state', state: 'working', newTurn: true, turnId: 'turn-1' }))
    await queue.enqueue({ sourceNodeId: 'integration:sink', sourceTitle: 'sink', targetNodeId: NODE, body: 'PR update' })
    expect(queue.depth(NODE)).toBe(1)
    recordAgentEvent(turnInterruptEvent(NODE, SID, 'turn-1')!)
    await queue.onTargetIdle(NODE)
    expect(queue.depth(NODE)).toBe(1)
  })
})
