// Retrieval diagnostic only. Never load a user profile or send benchmark data to a model.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

const [file, split = 'all'] = process.argv.slice(2)
assert.ok(file && ['dev', 'test', 'all'].includes(split), 'Usage: node benchmarks/longmemeval.mjs FILE [dev|test|all]')
const sha = createHash('sha256')
for await (const chunk of createReadStream(file)) sha.update(chunk)
const digest = sha.digest('hex')
assert.equal(digest, 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442', 'Expected the pinned LongMemEval_S file')

// The pinned JSON array is pretty-printed. Keep just one of its 500 histories in memory.
async function* examples() {
  let lines
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (line === '    {') lines = []
    if (!lines) continue
    lines.push(line)
    if (line === '    },' || line === '    }') {
      yield JSON.parse(lines.join('\n').replace(/,$/, ''))
      lines = undefined
    }
  }
}

const root = await mkdtemp(path.join(tmpdir(), 'echo-longmem-'))
process.env.ECHO_DATA_DIR = root
process.env.ECHO_CONFIG = path.join(root, 'config.json')
globalThis.fetch = () => { throw new Error('Benchmark must stay offline') }
try {
  const { retrieve } = await import('../lib/memory.mjs')
  const { P } = await import('../lib/config.mjs')
  await mkdir(path.dirname(P.memoryObs), { recursive: true })
  let excluded = 0
  const ids = new Set(), results = []
  for await (const row of examples()) {
    const id = row.question_id
    assert.ok(!ids.has(id))
    ids.add(id)
    const dev = createHash('sha256').update(id).digest()[0] % 5 === 0
    if (split !== 'all' && dev !== (split === 'dev')) continue
    if (id.endsWith('_abs') || !row.answer_session_ids.length) { excluded++; continue }
    const turns = [], sessions = [], evidence = new Set()
    for (const [i, session] of row.haystack_sessions.entries()) {
      for (const turn of session) {
        const index = turns.length
        sessions.push(row.haystack_session_ids[i])
        if (turn.has_answer === true) evidence.add(index)
        // Equal age and importance isolate text matching. Never include answer labels in the index.
        turns.push(JSON.stringify({ id: String(index), text: turn.content.replace(/\s+/g, ' ').trim().slice(0, 400),
          kind: 'fact', importance: 2, status: 'active', created_at: '2000-01-01T00:00:00Z' }))
      }
    }
    await writeFile(P.memoryObs, turns.join('\n'), { mode: 0o600 })
    const gold = new Set(row.answer_session_ids)
    assert.ok([...gold].every(s => sessions.includes(s)), id)
    const hits = (await retrieve(row.question, { topK: 6 })).map(hit => Number(hit.id))
    const found = new Set(hits.map(n => sessions[n]).filter(s => gold.has(s)))
    results.push({ type: row.question_type, first: hits.length > 0 && gold.has(sessions[hits[0]]),
      any: found.size > 0, all: found.size === gold.size, recall: found.size / gold.size,
      turn: evidence.size ? hits.some(n => evidence.has(n)) : null })
  }
  assert.equal(ids.size, 500)
  function summary(rows) {
    const count = key => rows.filter(r => r[key]).length
    return { n: rows.length, sessionHit1: count('first'), sessionHit6: count('any'), allSessions6: count('all'),
      meanSessionRecall6: Number((rows.reduce((n, r) => n + r.recall, 0) / rows.length).toFixed(4)),
      annotated: rows.filter(r => r.turn !== null).length, evidenceTurnHit6: count('turn') }
  }
  const types = Object.groupBy(results, r => r.type)
  console.log(JSON.stringify({ split, digest, excluded, ...summary(results),
    byType: Object.fromEntries(Object.entries(types).map(([key, rows]) => [key, summary(rows)])) }, null, 2))
} finally {
  await rm(root, { recursive: true, force: true })
}
