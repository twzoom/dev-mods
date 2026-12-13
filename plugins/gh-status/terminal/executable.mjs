import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

// On Windows, avoid implicit executable lookup in the checkout.
export function executable(name) {
  if (process.platform !== 'win32') return name
  if (name === 'wt') return join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe')
  for (const dir of process.env.PATH.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const file = join(dir, name + '.exe')
    if (existsSync(file)) return file
  }
  throw Error('Missing executable: ' + name)
}
