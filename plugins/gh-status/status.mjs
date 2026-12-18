import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { fetchSnapshot, workState, PR_ROWS_DRAWN } from './hooks/gh.ts'
import { executable } from './terminal/executable.mjs'

const execute = promisify(execFile)
const sections = { repo: 'repo', status: 'branch', branch: 'branches', run: 'runs', pr: 'prs', api: 'issues' }

export async function repositoryStatus(directory = '.', invoke = execute) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(env)) {
    if (/^(GH_REPO|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR)$/i.test(key)) delete env[key]
  }
  const options = { cwd: resolve(directory), env, timeout: 30000, windowsHide: true, maxBuffer: 8388608 }
  const errors = []
  let repo
  async function run([command, ...args]) {
    const section = sections[args[0]]
    try {
      if (section === 'runs' || section === 'prs') args.push('--repo', 'github.com/' + repo)
      const { stdout } = await invoke(executable(command), args, options)
      if (section === 'repo') {
        const view = JSON.parse(stdout)
        repo = view.nameWithOwner
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || view.url !== 'https://github.com/' + repo)
          throw Error('Invalid repository')
      }
      if ((section === 'runs' || section === 'prs') && !Array.isArray(JSON.parse(stdout)))
        throw Error('Invalid list')
      if (section === 'issues') {
        for (const line of stdout.split('\n')) {
          if (line.trim() && !Number.isInteger(JSON.parse(line).number)) throw Error('Invalid issue')
        }
      }
      return { stdout, stderr: '', exitCode: 0 }
    } catch {
      // Process errors can include command output and credentials.
      errors.push(section)
      return { stdout: '', stderr: section, exitCode: 1 }
    }
  }
  const snap = await fetchSnapshot(run, Date.now())
  const { fetchedAt, branch, ahead, behind, dirty, runs, prs, open } = snap
  return {
    version: 1, repo: snap.repo, fetchedAt, branch, ahead, behind, dirty, runs, prs: prs.slice(0, PR_ROWS_DRAWN),
    issues: open.map(issue => ({ ...issue, ...workState(issue, snap) })),
    errors: errors.sort(),
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length > 3) throw Error('Expected one checkout')
    const status = await repositoryStatus(process.argv[2])
    console.log(JSON.stringify(status))
    if (status.errors.length) process.exitCode = 1
  } catch {
    console.log(JSON.stringify({ version: 1, errors: ['snapshot'] }))
    process.exitCode = 1
  }
}
