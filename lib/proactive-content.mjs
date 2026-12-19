import { languageText } from './language.mjs'
import { domainText } from './domain-language.mjs'
import { createHash } from 'node:crypto'
import { contentFeedback, contentFeedbackIndex, contentTopicKey } from './agency.mjs'
import { interventionKeys, localDate } from './attention.mjs'
import { LOOP_FRESH_DAYS } from './dream.mjs'
import { deadlineMilestone } from './deadlines.mjs'
import { matchesBlocklist } from './screen.mjs'
import { tokenize } from './util.mjs'

const DAY = 86400000
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const scoreOf = (value) => Number(Math.min(1, Math.max(0, value)).toFixed(3))
const decreasingScore = (a, b) => b.selection.score - a.selection.score ||
  (a.selection.anchorId < b.selection.anchorId ? -1 : a.selection.anchorId > b.selection.anchorId ? 1 : 0)

export function evidenceAgeDays(value, now = Date.now()) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00') : Date.parse(value)
  return Number.isFinite(at) && at <= now + 30000 ? Math.max(0, (now - at) / DAY) : Infinity
}

const common = new Set(['the', 'this', 'that', 'and', 'for', 'with', 'what', 'can', 'you', 'please', 'my', 'to', 'of', 'is', 'it', '之前', '一个', '可以', '需要', '帮我', '这个', '一下'])
function usefulTokens(value) {
  const tokens = tokenize(String(value ?? '').normalize('NFKC')).map(token => token.replace(/^[._-]+|[._-]+$/g, ''))
  return new Set(tokens.filter(token => token.length >= 2 && !common.has(token)))
}

// Index a bounded set of user turns once. Words from unrelated turns cannot combine into a match.
function topicSupport(turns, frame, now, memories) {
  const index = new Map(), entries = []
  function add(text, entry) {
    const i = entries.push(entry) - 1
    for (const token of usefulTokens(text)) {
      if (!index.has(token)) index.set(token, [])
      index.get(token).push(i)
    }
  }
  for (const turn of turns) {
    const age = evidenceAgeDays(turn.createdAt, now)
    if (age <= 14) add(turn.text, { day: localDate(turn.createdAt), weight: 0.5 ** (age / 5), other: turn.other, turn })
  }
  if (frame) add(frame.excerpt, { screen: true })
  if (!entries.length) return () => ({})
  // A distinctive word carries more information than one shared by every saved project.
  const memoryWords = new Map(), frequency = new Map()
  for (const { fact } of memories) {
    const words = usefulTokens(fact.text)
    memoryWords.set(fact.text, words)
    for (const word of words) if (index.has(word)) frequency.set(word, (frequency.get(word) ?? 0) + 1)
  }
  const weights = new Map()
  if (memories.length > 1) {
    const scale = 0.5 / Math.log(memories.length)
    for (const [word, count] of frequency) weights.set(word, 1 - scale * Math.log(count))
  }
  const counts = new Uint16Array(entries.length), specificity = new Float64Array(entries.length)
  return (label, source, matchedTurns) => {
    const words = memoryWords.get(label) ?? usefulTokens(label)
    if (!words.size) return {}
    const required = Math.max(Math.min(2, words.size), Math.ceil(words.size / 5))
    counts.fill(0)
    specificity.fill(0)
    for (const word of words) {
      const matches = index.get(word)
      if (!matches) continue
      const weight = source === 'memory' ? weights.get(word) ?? 1 : 1
      for (const i of matches) {
        counts[i]++
        specificity[i] = Math.max(specificity[i], weight)
      }
    }
    const days = new Map()
    let screenId, screenWeight
    for (let i = 0; i < entries.length; i++) {
      if (counts[i] < required) continue
      const entry = entries[i]
      if (entry.screen) {
        if (source !== 'screen') { screenId = frame.id; screenWeight = specificity[i] }
        continue
      }
      matchedTurns?.push(entry.turn)
      const weight = entry.weight * specificity[i]
      if (weight > (days.get(entry.day)?.weight ?? 0)) days.set(entry.day, { weight, other: entry.other })
    }
    const [first, second] = [...days.values()].sort((a, b) => b.weight - a.weight)
    return { first, second, screenId, screenWeight }
  }
}

const actionEn = /(?:^|[.:;!?]\s*|\b(?:needs? to|plans? to|wants? to|has to|have to|going to|must|should|will|please|to-do:?)\s+)(?:draft|compose|write|send|email|reply|respond|follow up|contact|ask|invite|confirm|book|reserve|schedule|prepare|finish|submit|review|revise|update|plan|organize|compare|register|apply|renew|arrange|call|share|request|check)\s+\S/i
const inProgress = /(?:^|\b(?:am|are|is)\s+|['’](?:m|s|re)\s+)(?:drafting|writing|preparing|revising|organizing|scheduling|arranging)\s+\S/i
const actionZh = /(?:^|[：，。；]|需要|计划|打算|还要|待办|准备|要|得|应该|还没|帮我).{0,16}(?:起草|草拟|撰写|写一封|写邮件|写信|发邮件|发一封|发消息|回邮件|回消息|回复|回信|联系|跟进|邀请|确认|预订|预约|安排|准备|整理|提交|申请|报名|修改|更新|续订|核对|对比|发送|完成)/u
// "Draft an email" can describe hundreds of unrelated tasks. Match the subject instead.
const generic = /\b(?:an|needs?|draft|write|compose|send|email|message|reply|respond|prepare|follow up|confirm|team)\b|撰写|起草|回复|邮件|发送|一封|需要|确认|团队/giu
const closed = /\b(?:sent|done|finished|completed|cancel(?:l?ed)?|resolved|submitted|blocked|paused?|on hold|hold off|abandoned|no longer|no need|not needed|not going to|do not|don['’]t|never mind|called off|already (?:replied|booked|confirmed))\b|取消|不用|不必|不再|不要|别再|先别|无需|暂缓|暂停|受阻|搁置|算了|(?:已(?:经)?|刚刚)(?:发|写|回|处理|提交|完成|解决|确认|订|安排)|(?:发|写|回|做|完成|解决|提交|确认)了/iu

function isClosed(text) {
  // “Not sent yet” is open, but “not sent yet, cancel it” is still a veto.
  return closed.test(String(text ?? '').replace(/\b(?:not|ha(?:ve|s)n['’]t)(?: yet)? (?:sent|done|finished|completed|resolved|submitted)\b/giu, ''))
}

/** Select one project locally. Matching activity and chat text never become draft inputs. */
export function selectAhead({ cfg, state, facts = [], screen = {}, turns = [], now = Date.now(), exclude = new Set(), reviewScreenId }) {
  if (!cfg.memory?.enabled || cfg.memory.inject === false) return null
  const projects = facts.filter(f => f.kind === 'project' && !f.tags?.includes('screen') &&
    ![f.source, ...(f.sources ?? [])].some(source => /^screen:/.test(source)) &&
    (actionEn.test(f.text) || inProgress.test(f.text) || actionZh.test(f.text)) && !isClosed(f.text))
  if (!projects.length) return null
  const research = cfg.proactive?.research
  const since = research?.enabled && research.discoverChats !== false ? Math.max(Date.parse(research.enabledAt), now - 7 * DAY) : NaN
  const chat = turns.filter(t => (!t.role || t.role === 'user') && (!t.other || Date.parse(t.createdAt) >= since))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  const last = screen.evidence?.at(-1)
  const allowed = row => row?.id && !row.blocked && !row.sensitive && !matchesBlocklist(cfg, {
    app: [row === last && screen.app, row.source?.replace(/^screen:/, ''), row.label].filter(Boolean).join(' '),
    title: row.title, text: row.excerpt,
  })
  // Keep a ready draft across app switches while its evidence remains available.
  const anchor = reviewScreenId ? screen.evidence?.find(row => row.id === reviewScreenId) : last
  const active = cfg.screen?.enabled && (screen.freshness === 'fresh' || reviewScreenId) && allowed(anchor)
  const traces = active ? screen.evidence.filter(allowed).map(row => ({
    text: row.excerpt, frame: row.id, createdAt: row.observedAt ?? (row === last ? screen.observedAt ?? new Date(now).toISOString() : null),
  })) : []
  const match = topicSupport([...chat, ...traces], null, now, [])
  // Reuse the normal order, opt-outs and duplicate checks. Corroboration replaces the interruption threshold.
  const { options } = rankProactiveContent({ cfg, state: { ...state, dream: null }, facts: projects, turns: chat,
    screen: active ? screen : {}, now, preview: true, minScore: 0 })
  const byId = new Map(projects.map(f => [f.id, f]))
  for (const { selection, reason } of options) {
    if (reason !== 'ok' || selection.source !== 'memory' || exclude.has(selection.materialKey)) continue
    const fact = byId.get(selection.anchorId)
    const matches = []
    match(fact.text.replace(generic, ' '), 'memory', matches)
    const messages = matches.filter(m => !m.frame)
    const latest = matches.find(m => m.frame && m.frame === anchor?.id)
    if (isClosed(messages[0]?.text) || isClosed(matches.findLast(m => m.frame)?.text)) continue
    const recent = evidenceAgeDays(messages[0]?.createdAt, now) <= 3
    const result = { key: selection.materialKey, anchorId: fact.id, text: fact.text }
    if (recent && messages.some(m => localDate(m.createdAt) !== localDate(messages[0].createdAt))) return { ...result, reason: 'recurring' }
    if (latest && (recent || matches.some(m => {
      const gap = Date.parse(latest.createdAt) - Date.parse(m.createdAt)
      return m.frame && m.frame !== latest.frame && gap >= 2 * 60000 && gap <= 30 * 60000 && normalize(m.text) !== normalize(latest.text)
    }))) return { ...result, reason: 'activity', screenId: latest.frame }
  }
  return null
}

function anchorKeyFor(item) {
  if (!item.anchorKey && item.evidence) {
    const { anchorId, source } = item.selection
    const evidence = item.dreamItem ? [{ ...item.evidence[0], excerpt: dreamEvidenceExcerpt(item.dreamItem, source, 'zh-CN') }] : item.evidence
    item.anchorKey = interventionKeys({ anchorId, evidence }).anchorKey
  }
  return item.anchorKey
}

function scoreMaterial(state, { source, anchorId, kind, label, topic, base, reasons, now }, feedback) {
  const topicKey = contentTopicKey('proactive', topic ?? label)
  const preference = contentFeedback(state, { anchorId, topicKey, kind, now }, feedback)
  if (preference.kindAdjustment) reasons.push(preference.kindAdjustment > 0 ? domainText('proactive-content.kindHelpful') : domainText('proactive-content.kindUnhelpful'))
  if (preference.topicAdjustment) reasons.push(preference.topicAdjustment > 0 ? domainText('proactive-content.topicHelpful') : domainText('proactive-content.topicUnhelpful'))
  const selection = { source, anchorId, kind, topicKey, label: String(label).slice(0, 160),
    baseScore: base, score: scoreOf(base + preference.kindAdjustment + preference.topicAdjustment), reasons }
  return { selection, dismissed: preference.dismissed }
}

// Older profiles hashed the original Chinese separators into delivered-reminder keys.
// Keep those keys stable when the same underlying facts are displayed in English.
export function dreamEvidenceExcerpt(item, kind, language) {
  const separator = languageText('；', '; ', language)
  if (kind === 'nudge') return item.topic + separator + (item.why || item.angle || '')
  const deadline = item.due ?? languageText('未知', 'unknown', language)
  return item.topic + separator + (item.why ?? '') + languageText('；截止 ', '; due ', language) + deadline
}

function preparationContent(state, goal, artifact, trigger, now, feedback) {
  const requested = trigger === 'requested_goal'
  const due = Boolean(artifact.milestone || artifact.trigger === 'deadline_approaching' || deadlineMilestone(goal, new Date(now)))
  const label = goal.title || artifact.title
  if (requested) return { dismissed: false, selection: {
    source: 'preparation', anchorId: goal.id, preparationId: artifact.id, topicKey: contentTopicKey('proactive', label),
    kind: 'brief', label, score: due ? 1 : 0.96, reasons: [domainText('proactive-content.requested'), ...(due ? [domainText('proactive-content.deadline')] : [])],
  } }
  const result = scoreMaterial(state, { source: 'preparation', anchorId: goal.id, kind: 'brief', label,
    base: due ? 0.77 : 0.72, reasons: [domainText('proactive-content.ready'), ...(due ? [domainText('proactive-content.deadline')] : [])], now }, feedback)
  result.selection.preparationId = artifact.id
  return result
}

/** Rank observed material locally. Only one selected passage can reach the wording model. */
export function rankProactiveContent({ cfg, state, facts = [], screen = {}, turns = [], queue = [], allowRequested = true, now = Date.now(), minScore = 0.62, preview = false, holdAhead = false }) {
  const items = []
  const feedback = contentFeedbackIndex(state, { now })
  const latest = screen.evidence?.at(-1)
  const frame = cfg.screen?.enabled && screen.freshness === 'fresh' && latest &&
    !matchesBlocklist(cfg, { app: screen.app, text: latest.excerpt }) ? latest : null
  const memories = []
  if (cfg.memory?.enabled && cfg.memory?.inject !== false) for (const fact of facts) {
    if (fact.status !== 'active' || !['project', 'reference'].includes(fact.kind)) continue
    const observedAt = fact.last_seen ?? fact.created_at
    const age = evidenceAgeDays(observedAt, now)
    if (age <= 30) memories.push({ fact, observedAt, age })
  }
  const support = topicSupport(turns, frame, now, memories)
  const goals = state.commitments ?? []
  const tracked = new Set(goals.map((goal) => goal.candidateLoopId).filter(Boolean))
  const goalTopics = new Set(goals.map((goal) => normalize(goal.title)).filter(Boolean))
  function add({ source, anchorId, kind, label, base, reasons, evidence, loop, dreamItem }) {
    if (!anchorId || !label?.trim() || !evidence.excerpt?.trim() || goalTopics.has(normalize(label))) return
    const { first, second, screenId, screenWeight } = support(label, source)
    if (source === 'memory' && kind === 'guide' && !first) return
    if (first) {
      base += 0.08 * first.weight + 0.05 * (second?.weight ?? 0)
      reasons.push(domainText(second ? 'proactive-content.recurring' : 'proactive-content.related'))
    }
    if (screenId) {
      base += 0.035 * screenWeight
      reasons.push(domainText('proactive-content.currentWork'))
    }
    const result = scoreMaterial(state, { source, anchorId, kind, label, base, reasons, now }, feedback)
    if (first || screenId) result.support = { chat: Boolean(first), other: Boolean(first?.other || second?.other), screenId }
    const canonical = dreamItem ? { ...evidence, excerpt: dreamEvidenceExcerpt(dreamItem, source, 'zh-CN') } : evidence
    const materialKey = createHash('sha256').update(result.selection.topicKey + ':' + normalize(canonical.excerpt)).digest('hex').slice(0, 24)
    result.selection.materialKey = materialKey
    items.push({ ...result, evidence: [evidence], loop, dreamItem })
  }
  for (const loop of state.dream?.loops ?? []) {
    const observedAt = loop.touched_at ?? loop.opened_at ?? state.dream.at
    const age = evidenceAgeDays(observedAt, now)
    if (loop.status === 'done' || tracked.has(loop.id) || Math.floor(age) > LOOP_FRESH_DAYS || !loop.why?.trim()) continue
    const remaining = Date.parse(loop.due + 'T23:59:59') - now
    const near = remaining >= -DAY && remaining <= 3 * DAY
    const confidence = Number.isFinite(loop.confidence) ? Math.max(0, Math.min(1, loop.confidence)) : 0.6
    add({ source: 'loop', kind: loop.status === 'waiting_user' ? 'ask' : 'follow_up', anchorId: loop.id, label: loop.topic, loop, dreamItem: loop,
      base: 0.53 + 0.17 * confidence + (age <= 2 ? 0.045 : 0) + (near ? 0.12 : 0) - Math.min(0.18, (loop.raised ?? 0) * 0.04),
      reasons: [domainText('proactive-content.openQuestion'), ...(near ? [domainText('proactive-content.nearDeadline')] : [])],
      evidence: { id: loop.id, label: domainText('proactive-content.unconfirmed'), source: 'dream:' + loop.id, observedAt, excerpt: dreamEvidenceExcerpt(loop, 'loop') } })
  }
  for (const nudge of state.dream?.nudges ?? []) {
    const observedAt = nudge.at ?? state.dream.at
    if (evidenceAgeDays(observedAt, now) > 7 || !(nudge.why || nudge.angle)?.trim()) continue
    const urgency = Number.isFinite(nudge.urgency) ? Math.min(5, Math.max(1, nudge.urgency)) : 3
    add({ source: 'nudge', anchorId: nudge.id, kind: 'suggest', label: nudge.topic, dreamItem: nudge, base: 0.52 + urgency * 0.036,
      reasons: [domainText('proactive-content.recentTopic'), ...(urgency >= 4 ? [domainText('proactive-content.urgent')] : [])],
      evidence: { id: nudge.id, label: domainText('proactive-content.candidate'), source: 'dream:' + nudge.id, observedAt, excerpt: dreamEvidenceExcerpt(nudge, 'nudge') } })
  }
  for (const { fact, observedAt, age } of memories) {
    add({ source: 'memory', anchorId: fact.id, kind: fact.kind === 'project' ? 'follow_up' : 'guide', label: fact.text,
      base: 0.52 + Math.min(5, Math.max(0, Number(fact.importance) || 0)) * 0.032 - 0.05 * (1 - 0.5 ** (age / 7)), reasons: [domainText('proactive-content.recentProject')],
      evidence: { id: fact.id, origin: 'memory', label: domainText('proactive-content.memory'), source: fact.source || 'memory:' + fact.id, observedAt, excerpt: fact.text } })
  }
  if (frame && /失败|报错|截止|遇到问题|\b(error|failed|blocked|deadline)\b/i.test(frame.excerpt)) {
    add({ source: 'screen', anchorId: frame.id, kind: 'guide', label: frame.excerpt, base: 0.64, reasons: [domainText('proactive-content.screenCue')], evidence: frame })
  }

  const history = (state.attention?.history ?? []).filter((item) => item && (item.status !== 'reserved' || now - Date.parse(item.at) < 60000))
  const delivered = new Set(history.map((item) => item.anchorKey).filter(Boolean))
  const fingerprints = new Set(history.map((item) => item.fingerprint).filter(Boolean))
  const priorMaterial = new Set((state.proactive?.history ?? []).map((item) => item.selection?.materialKey))
  const abstained = new Set((state.proactive?.composerAttempts ?? []).filter((item) => Date.parse(item.until) > now).map((item) => item.key))
  if (holdAhead) for (const a of state.ahead?.attempts ?? []) if (a.prepared && now - a.at < DAY) abstained.add(a.key)
  // Reuse a saved draft only when its source still matches a current eligible item.
  const byAnchor = queue.length ? new Map(items.map((item) => [item.selection.anchorId, item])) : null
  const liveMaterial = new Set(items.map((item) => item.selection.materialKey))
  const staleQueueIds = []
  for (const candidate of queue) {
    if (candidate.preparationId) {
      if (candidate.trigger === 'requested_goal' && !allowRequested) continue
      const goal = goals.find((goal) => goal.id === candidate.commitmentId)
      const artifact = (state.preparations ?? []).find((prep) => prep.id === candidate.preparationId)
      if (!goal || !artifact) continue
      const result = preparationContent(state, goal, artifact, candidate.trigger, now, feedback)
      items.push({ ...result, candidate: { ...candidate, selection: result.selection, reason: result.selection.reasons.join(languageText('；', '; ')) },
        anchorKey: candidate.anchorKey, requested: candidate.trigger === 'requested_goal' })
      continue
    }
    if ((candidate.wordingLanguage ?? 'zh-CN') !== (cfg.language ?? 'zh-CN')) {
      staleQueueIds.push(candidate.id)
      continue
    }
    const live = byAnchor.get(candidate.anchorId)
    let evidence = candidate.evidence ?? []
    if (live?.dreamItem && evidence.length === 1 && evidence[0].excerpt === dreamEvidenceExcerpt(live.dreamItem, live.selection.source, 'en')) {
      evidence = [{ ...evidence[0], excerpt: dreamEvidenceExcerpt(live.dreamItem, live.selection.source, 'zh-CN') }]
    }
    const key = interventionKeys({ anchorId: candidate.anchorId, evidence }).anchorKey
    if (!live || key !== anchorKeyFor(live) || candidate.kind !== live.selection.kind ||
      (candidate.selection && candidate.selection.materialKey !== live.selection.materialKey)) { staleQueueIds.push(candidate.id); continue }
    live.candidate ??= { ...candidate, trigger: 'suggestion', ...interventionKeys({ content: candidate.content }), anchorKey: live.anchorKey,
      evidence: live.evidence, selection: live.selection, reason: live.selection.reasons.join(languageText('；', '; ')) }
  }
  // Tie order does not depend on file order, wall-clock IDs generated for the queue, or a model.
  const ranked = items.sort((a, b) => Number(Boolean(b.requested)) - Number(Boolean(a.requested)) || decreasingScore(a, b) ||
    String(a.candidate?.preparationId ?? '').localeCompare(String(b.candidate?.preparationId ?? '')))
  let bestHeld, chosen
  const options = []
  for (const item of ranked) {
    let reason = null
    if (!item.requested && state.agency?.mutedTopics?.[item.selection.topicKey]) reason = 'topic_muted'
    else if (item.dismissed) reason = 'feedback_suppressed'
    else if (item.candidate?.fingerprint && fingerprints.has(item.candidate.fingerprint)) reason = 'duplicate'
    else if ((delivered.size && delivered.has(anchorKeyFor(item))) || (item.selection.materialKey && priorMaterial.has(item.selection.materialKey))) reason = 'unchanged_evidence'
    else if (abstained.has(item.selection.materialKey)) reason = 'unchanged_context'
    else if (!item.requested && item.selection.score < minScore) reason = 'below_threshold'
    if (preview) options.push({ selection: item.selection, reason: reason ?? 'ok', requested: Boolean(item.requested) })
    if (!reason) {
      chosen ??= item
      if (!preview) break
    } else bestHeld ??= { reason, selection: item.selection }
  }
  if (chosen) anchorKeyFor(chosen)
  const decision = chosen ? { reason: 'ok', selection: chosen.selection } : bestHeld ?? { reason: 'no_material', selection: null }
  return { chosen: chosen ?? null, liveMaterial, staleQueueIds, count: ranked.length, options, ...decision }
}
