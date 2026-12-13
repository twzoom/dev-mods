import { previewPane } from './pane.mjs'

// The dashboard is optional. Always let the shell start Codex.
if (process.platform === 'win32') await previewPane().catch(() => {})
