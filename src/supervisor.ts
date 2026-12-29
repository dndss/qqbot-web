import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'

// Only explicit restart requests should launch a replacement. Normal stops
// and startup failures must return control to the original terminal.
export const restart = 75
export const restartConnected = 76

export async function supervise(entry: URL, args: string[]): Promise<number> {
  let child: ChildProcess | undefined
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    if (child?.connected) child.disconnect()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('disconnect', stop)
  try {
    while (!stopping) {
      child = fork(entry, args, {
        env: { ...process.env, WEB_QQ_SUPERVISED: '1' },
        stdio: 'inherit',
      })
      const [code] = await once(child, 'exit')
      if (stopping) return 0
      if (code !== restart && code !== restartConnected) return code ?? 1
      args = args.filter(arg => arg !== '--connect')
      if (code === restartConnected) args.push('--connect')
      console.log('[Web] 正在重启工作台…')
    }
    return 0
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    process.off('disconnect', stop)
  }
}
