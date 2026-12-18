import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'
import { coding, tierText, optionsFor, failedIssue, fetchSnapshot, runTiming, workState } from '../hooks/gh.ts'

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
  name: 'github_panel', title: 'GitHub', description: 'Show GitHub status and clean merged py-flow issue branches and worktrees.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  _meta: {
    ui: { resourceUri: uri, visibility: ['app'] },
    'openai/ui': { entrypoints: [{ type: 'thread' }] },
  },
}

const launchTool = {
  name: 'github_coding', description: 'Preview or confirm an interactive coding launch for an issue.',
  inputSchema: { type:'object', required:['number','action'], additionalProperties:false, properties:{
    number:{ type:'integer', minimum:1 }, action:{ enum:['work','resume'] },
    key:{ type:'string' }, choice:{ type:'integer', minimum:0 }
  } },
  annotations: { readOnlyHint:false, destructiveHint:true, openWorldHint:true },
  _meta: { ui: { visibility:['app'] } },
}
let confirmation
async function launch({ number, action, key, choice }) {
  if (!checkout || !isAbsolute(checkout) || !['work','resume'].includes(action)) throw Error()
  await run(['gh','repo','view','--json','nameWithOwner,url'])
  if (key === undefined) {
    const p = await coding(run, expected, number, 'codex')
    confirmation = { number, action, key:p.key }
    return { key:p.key, options:optionsFor(p), status:p.status }
  }
  if (confirmation?.number !== number || confirmation.action !== action || confirmation.key !== key) throw Error()
  confirmation = undefined
  return coding(run, expected, number, 'codex', { key, action, choice })
}

let cleanup = []
async function snapshot() {
  if (checkout !== '--sample') {
    if (!checkout || !isAbsolute(checkout) || !/^[\w.-]+\/[\w.-]+$/.test(expected ?? ''))
      throw new Error('Supply an absolute checkout and owner/repo')
    const snap = await fetchSnapshot(run, Date.now(), { pane: { previous: cleanup } })
    if (snap.error || snap.repo !== expected) throw new Error('Refresh failed')
    const { repo, branch, ahead, behind, dirty } = snap
    cleanup = snap.cleanup ?? cleanup
    return {
      repo, branch, ahead, behind, dirty, cleanup,
      runs: snap.runs.map(run => ({ workflow: run.workflow, branch: run.branch, state: run.state, timing: runTiming(run, Date.now()) })),
      prs: snap.prs.map(pr => ({
        number: pr.number, updatedAt: pr.updatedAt, title: pr.title, checks: pr.checks, failures: pr.failures,
        issue: failedIssue(pr, snap)?.number,
      })),
      issues: snap.issues.map(issue => ({
        number: issue.number, updatedAt: issue.updatedAt, title: issue.title, tier: tierText(issue), inWork: workState(issue, snap).inWork,
      })),
    }
  }
  return { sample: true, repo: 'example/orchard', branch: 'main', ahead: 0, behind: 0, dirty: 0,
    runs: [], prs: [], issues: [{ number: 42, title: 'Preserve filters on reload', inWork: false },
      { number: 39, title: 'Fix keyboard navigation', inWork: true }] }
}

async function request(method, params) {
  switch (method) {
    case 'initialize': return { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'gh-status', version: '0.24.0' } }
    case 'ping': return {}
    case 'tools/list': return { tools: [tool, launchTool] }
    case 'resources/list': return { resources: [resource] }
    case 'resources/templates/list': return { resourceTemplates: [] }
    case 'resources/read':
      if (params?.uri === uri) return { contents: [{ ...resource, text: html }] }
      break
    case 'tools/call':
      if (![tool.name,launchTool.name].includes(params?.name)) break
      try {
        if (params.name === launchTool.name) return { content:[], structuredContent:await launch(params.arguments) }
        return { content: [], structuredContent: await snapshot() }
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
