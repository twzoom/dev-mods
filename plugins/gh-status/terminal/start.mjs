import {
  readFileSync
} from 'node:fs'
import {
  openPane
} from './pane.mjs'

if (process.platform === 'win32') {
  try {
    const event = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''))
    await openPane(event)
  } catch {
    // Missing git, a non-repository directory or an unavailable terminal must not block startup.
  }
}
