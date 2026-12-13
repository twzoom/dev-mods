import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { usageReader, usageLines } from './usage.mjs'

test('read only the bound rollout, handle appends, partial records and switches', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gh-status-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const id = '01941f29-7c00-7000-8000-000000000001'
  const date = new Date(0x01941f297c00)
  const dir = join(home, 'sessions', String(date.getFullYear()), String(date.getMonth()+1).padStart(2,'0'),
    String(date.getDate()).padStart(2,'0'))
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'rollout-test-' + id + '.jsonl')
  const read = usageReader(home, home)
  const line = (type, payload) => JSON.stringify({ type, payload, timestamp: date.toISOString() }) + '\n'
  const meta = line('session_meta', { id, cwd: home })
  const event = line('event_msg', { type: 'token_count',
    info: { last_token_usage: { total_tokens: 34 }, model_context_window: 100 },
    rate_limits: { limit_id: 'codex', primary: { used_percent: 100, window_minutes: 300, resets_at: 110 },
      secondary: { used_percent: 0, window_minutes: 10080, resets_at: 200 } } })
  await writeFile(path, meta + line('turn_context', { model: 'test-model' }) +
    line('response_item', { text: 'private 🐈' }) + event.slice(0, 20))
  assert.equal(await read(id), undefined)
  await appendFile(path, event.slice(20))
  const usage = await read(id)
  assert.deepEqual(usageLines(usage, 100), ['test-model · Context 34% used',
    '5h ██████████ 100% used Reset 0m 10s', '7d ░░░░░░░░░░ 0% used Reset 1m 40s'])
  assert.equal(usageLines(usage, 110).length, 2)
  assert.equal(usageLines(usage, usage.observedAt + 65).at(-1), 'Stale usage')
  assert.equal(await read(id.slice(0, -1) + '2'), undefined)
  assert.equal(await read(undefined), undefined)
  assert.equal(await usageReader(dir, home)(id), undefined)
  await appendFile(path, line('event_msg', { type:'token_count', rate_limits: { primary: { window_minutes: 300 } } }))
  assert.equal(usageLines(await read(id), 100).length, 1)
  await writeFile(path, meta.replace(id, 'wrong') + event)
  assert.equal(await read(id), undefined)
})
