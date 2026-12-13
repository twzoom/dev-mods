import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

// UUIDv7 encodes creation time. Only open a rollout for this exact thread.
async function locate(home, id) {
  const date = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16))
  const directory = join(home, 'sessions', String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
  const names = (await readdir(directory)).filter(name => name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'))
  if (names.length !== 1) throw Error('Missing or ambiguous rollout')
  return join(directory, names[0])
}

function windowData(value) {
  if (!value || !Number.isSafeInteger(value.window_minutes) || value.window_minutes <= 0 ||
      !Number.isFinite(value.used_percent) || value.used_percent < 0 || value.used_percent > 100) return
  return { windowDurationMins: value.window_minutes, usedPercent: value.used_percent,
    resetsAt: Number.isSafeInteger(value.resets_at) ? value.resets_at : undefined }
}

function update(state, { type, payload, timestamp }) {
  if (type === 'turn_context') {
    if (payload.cwd && relative(state.root, payload.cwd)) throw Error('Checkout changed')
    state.model = /^[a-z0-9._-]{1,80}$/i.test(payload.model) ? payload.model : undefined
  }
  if (type !== 'event_msg' || payload.type !== 'token_count') return
  const { info, rate_limits: limits } = payload
  const tokens = info?.last_token_usage?.total_tokens
  const size = info?.model_context_window
  if (info) state.contextUsed = Number.isSafeInteger(tokens) && tokens >= 0 && Number.isSafeInteger(size) && size > 0
    ? Math.min(100, Math.round(tokens * 100 / size)) : undefined
  if (limits && (!limits.limit_id || limits.limit_id === 'codex')) {
    state.rateLimits = { primary: windowData(limits.primary), secondary: windowData(limits.secondary) }
    state.observedAt = Math.floor(Date.parse(timestamp) / 1000)
  }
  state.lastEvent = Math.floor(Date.parse(timestamp) / 1000)
}

// Serialize reads and retain only normalized metrics and the last complete line offset.
export function usageReader(root, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  let state, pending = Promise.resolve()
  async function read(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return
    const path = state?.id === id ? state.path : await locate(home, id)
    const file = await open(path, 'r')
    try {
      const { ino, size, birthtimeMs } = await file.stat()
      if (state?.id !== id || state.ino !== ino || state.birthtimeMs !== birthtimeMs || size < state.offset)
        state = { id, path, root, ino, birthtimeMs, offset: 0 }
      if (size > state.offset) {
        const stream = file.createReadStream({ start: state.offset, end: size - 1, autoClose: false, encoding: 'utf8' })
        let partial = ''
        for await (const chunk of stream) {
          const lines = (partial + chunk).split('\n')
          partial = lines.pop()
          for (const line of lines) {
            if (!state.offset) {
              const { type, payload } = JSON.parse(line)
              if (type !== 'session_meta' || payload.id !== id || !isAbsolute(payload.cwd) || relative(root, payload.cwd))
                throw Error('Wrong thread or project')
            } else if (line.includes('"turn_context"') || line.includes('"token_count"')) update(state, JSON.parse(line))
            state.offset += Buffer.byteLength(line) + 1
          }
        }
      }
      const { model, contextUsed, rateLimits, observedAt, lastEvent } = state
      if (lastEvent) return { model, contextUsed, rateLimits, observedAt: observedAt ?? lastEvent }
    } finally {
      await file.close()
    }
  }
  return id => {
    pending = pending.then(() => read(id)).catch(() => { state = undefined })
    return pending
  }
}

export function usageLines(usage, now = Math.floor(Date.now() / 1000)) {
  if (!usage) return []
  const lines = []
  const details = [usage.model, usage.contextUsed != null && 'Context ' + usage.contextUsed + '% used'].filter(Boolean)
  if (details.length) lines.push(details.join(' · '))
  for (const limit of [usage.rateLimits?.primary, usage.rateLimits?.secondary]) {
    if (!limit) continue
    const { windowDurationMins: mins, usedPercent: used, resetsAt } = limit
    if (resetsAt != null && resetsAt <= now) continue
    const label = mins % 60 ? mins + 'm' : mins % 1440 ? mins / 60 + 'h' : mins / 1440 + 'd'
    const filled = Math.round(used / 10)
    const seconds = resetsAt - now
    const reset = seconds >= 86400 ? Math.floor(seconds / 86400) + 'd ' + Math.floor(seconds / 3600 % 24) + 'h'
      : seconds >= 3600 ? Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds / 60 % 60) + 'm'
      : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's'
    lines.push(label + ' ' + '█'.repeat(filled) + '░'.repeat(10 - filled) + ' ' + used + '% used' +
      (resetsAt == null ? '' : ' Reset ' + reset))
  }
  if (lines.length && !(now - usage.observedAt < 65)) lines.push('Stale usage')
  return lines
}
