import { usageReader } from './usage.mjs'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'
import { fetchSnapshot, workState } from '../hooks/gh.ts'

const execute = promisify(execFile)
const [checkout, expected] = process.argv.slice(2)
async function run([command, ...args]) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }
  delete env.GH_REPO
  const { stdout, stderr } = await execute(command, args, {
    cwd: checkout, env, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  })
  if (command === 'gh' && args[0] === 'repo') {
    const view = JSON.parse(stdout)
    if (view.nameWithOwner !== expected || view.url !== 'https://github.com/' + expected)
      throw new Error('Unexpected project')
  }
  return { stdout, stderr, exitCode: 0 }
}

const uri = 'ui://gh-status/panel.html'
const resource = { uri, name: 'GitHub', mimeType: 'text/html;profile=mcp-app' }
const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
const tool = {
  name: 'github_panel', title: 'GitHub', description: 'Show GitHub status for the configured project.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: {
    ui: { resourceUri: uri, visibility: ['app'] },
    'openai/ui': { entrypoints: [{ type: 'thread' }] },
  },
}

// Keep the simulated reset deadlines fixed across refreshes.
const epoch = Math.floor(Date.now() / 1000)
const sampleUsage = {
  model: 'GPT-5', contextUsed: 38,
  rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 42, resetsAt: epoch + 7500 },
    secondary: { windowDurationMins: 10080, usedPercent: 71, resetsAt: epoch + 298800 },
  },
}

const readUsage = usageReader(checkout)
async function snapshot(threadId) {
  if (checkout !== '--sample') {
    if (!checkout || !isAbsolute(checkout) || !/^[\w.-]+\/[\w.-]+$/.test(expected ?? ''))
      throw new Error('Supply an absolute checkout and owner/repo')
    const snap = await fetchSnapshot(run, Date.now())
    if (snap.error || snap.repo !== expected) throw new Error('Refresh failed')
    const { repo, branch, ahead, behind, dirty } = snap
    return {
      repo, branch, ahead, behind, dirty, usage: await readUsage(threadId),
      runs: snap.runs.map(({ workflow, branch, state }) => ({ workflow, branch, state })),
      prs: snap.prs.map(({ number, title, checks }) => ({ number, title, checks })),
      issues: snap.issues.map(issue => ({
        number: issue.number, title: issue.title, inWork: workState(issue, snap).inWork,
      })),
    }
  }
  return { sample: true, usage: sampleUsage, repo: 'example/orchard', branch: 'main', ahead: 0, behind: 0, dirty: 0,
    runs: [], prs: [], issues: [{ number: 42, title: 'Preserve filters on reload', inWork: false },
      { number: 39, title: 'Fix keyboard navigation', inWork: true }] }
}

async function request(method, params) {
  switch (method) {
    case 'initialize': return { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'gh-status', version: '0.15.0' } }
    case 'ping': return {}
    case 'tools/list': return { tools: [tool] }
    case 'resources/list': return { resources: [resource] }
    case 'resources/templates/list': return { resourceTemplates: [] }
    case 'resources/read':
      if (params?.uri === uri) return { contents: [{ ...resource, text: html }] }
      break
    case 'tools/call':
      if (params?.name !== tool.name) break
      try {
        return { content: [], structuredContent: await snapshot(params._meta?.threadId) }
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Check project, git and gh auth status.' }] }
      }
    default: throw Object.assign(new Error('Unknown method'), { code: -32601 })
  }
  throw Object.assign(new Error('Invalid parameters'), { code: -32602 })
}

for await (const line of createInterface({ input: process.stdin })) {
  const reply = { jsonrpc: '2.0', id: null }
  try {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    reply.id = id
    reply.result = await request(method, params)
  } catch (e) {
    reply.error = { code: e.code ?? -32700, message: e.code ? e.message : 'Invalid request' }
  }
  console.log(JSON.stringify(reply))
}
