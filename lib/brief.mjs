import { readState, getConversation, MAIN_ID } from './store.mjs'
import { readObservations, activeMemoryKeysFor, preparationMemoryAllowed } from './memory.mjs'
import { deadlineMilestone } from './deadlines.mjs'
import { canDeliverPreparation, isActiveCommitment } from './commitments.mjs'
import { loadConfig } from './config.mjs'
import { loopAgeDays, isFreshLoop } from './dream.mjs'
import { clip, nowIso } from './util.mjs'

/**
 * 回来简报：用户离开一段时间后，把"这期间发生了什么、现在需要什么"聚合成一张卡。
 * 纯确定性聚合，不调用模型、不产生任何状态变更——默认静默，只在用户打开页面时出现。
 */
export async function returnBrief({ since } = {}) {
  const sinceMs = Number.isFinite(Date.parse(since ?? '')) ? Date.parse(since) : 0
  const [state, main, cfg] = await Promise.all([readState(), getConversation(MAIN_ID), loadConfig()])
  const items = []

  const saved = new Map((state.preparations ?? []).map((draft) => [draft.id, draft]))
  const recent = (main?.messages ?? []).filter(m => m.proactive && Date.parse(m.createdAt) > sinceMs)
  const memoryReminders = cfg.memory?.enabled && cfg.memory?.inject !== false && recent.some(m => m.selection?.source === 'memory')
  const observations = sinceMs || memoryReminders ? await readObservations() : undefined
  const activeFacts = memoryReminders ? new Map(observations.filter(f => f.status === 'active').map(f => [f.id, f.text])) : null
  const activeKeys = await activeMemoryKeysFor(state.preparations ?? [], observations)
  const proactive = recent.filter((m) => {
    if (m.selection?.source === 'memory') {
      const source = m.evidence?.find(e => e.origin === 'memory' && e.id === m.selection.anchorId)
      return Boolean(source?.excerpt && activeFacts?.get(source.id) === source.excerpt)
    }
    if (!m.preparationId) return true
    const draft = saved.get(m.preparationId) ?? m
    const goal = state.commitments?.find((g) => g.id === draft.commitmentId)
    return preparationMemoryAllowed(goal, draft, activeKeys)
  })
  if (proactive.length) {
    const latest = proactive.at(-1)
    items.push({ kind: 'proactive', count: proactive.length, latest: { id: latest.id, preview: clip(String(latest.content ?? ''), 80) } })
  }

  const goals = (state.commitments ?? []).filter(isActiveCommitment)
  const due = goals
    .map((goal) => ({ goal, milestone: deadlineMilestone(goal) }))
    .filter((entry) => entry.milestone)
    .map(({ goal, milestone }) => ({ id: goal.id, title: goal.title, deadline: goal.deadline, stage: milestone.stage }))
    .sort((a, b) => a.deadline.localeCompare(b.deadline))
  if (due.length) items.push({ kind: 'due', count: due.length, goals: due })

  // A delivered question can still need an answer. Reviewing it here never consumes a reminder.
  const drafts = []
  const ready = new Map(goals.filter((g) => g.preparation?.state === 'ready').map((g) => [g.preparation.artifactId, g]))
  for (const draft of saved.values()) {
    const goal = ready.get(draft.id)
    if (!goal || goal.id !== draft.commitmentId) continue
    const question = !draft.answer && draft.question?.trim()
    const pending = draft.delivery?.status === 'pending' && Date.parse(draft.delivery.expiresAt) > Date.now()
    if (!pending && !(question && draft.delivery?.status === 'delivered')) continue
    if (!draft.verification?.passed || (draft.outcome?.signal ?? draft.outcome) === 'incorrect' || !canDeliverPreparation(goal, draft, cfg, activeKeys)) continue
    drafts.push({ id: draft.id, title: draft.title, commitmentId: goal.id, ...(question ? { question } : {}) })
  }
  drafts.reverse().sort((a, b) => Number(Boolean(b.question)) - Number(Boolean(a.question)))
  if (drafts.length) items.push({ kind: 'drafts', count: drafts.length, drafts })

  const failed = goals.filter((goal) => goal.preparation?.state === 'failed')
  if (failed.length) items.push({ kind: 'failed', count: failed.length, goals: failed.map((goal) => ({ id: goal.id, title: goal.title, retryAt: goal.preparation?.retryAt ?? null })) })

  const tracked = new Set((state.commitments ?? []).map((g) => g.candidateLoopId).filter(Boolean))
  const loops = (state.dream?.loops ?? []).filter((loop) => loop.status !== 'done' && !tracked.has(loop.id))
  if (loops.length) {
    const ages = loops.map((loop) => loopAgeDays(loop)).filter((age) => age !== null)
    const freshCount = loops.filter((loop) => isFreshLoop(loop)).length
    items.push({
      kind: 'loops', count: loops.length, freshCount,
      // 天数未知只发生在手工/损坏数据上；这时不做"新不新"的断言，交前端按 count 呈现
      ...(ages.length ? { newestDays: Math.min(...ages), oldestDays: Math.max(...ages) } : {}),
    })
  }

  if (sinceMs) {
    const facts = observations.filter((o) => o.status === 'active' && Date.parse(o.created_at ?? '') > sinceMs)
    if (facts.length) items.push({ kind: 'facts', count: facts.length })
  }

  return { at: nowIso(), since: sinceMs ? new Date(sinceMs).toISOString() : null, items }
}
