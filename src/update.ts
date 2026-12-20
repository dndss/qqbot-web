import { spawn } from 'node:child_process'

const commandTimeout = 10 * 60_000
const outputLimit = 512 * 1024

export interface UpdateCommandResult {
  command: string
  code: number
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface UpdateCheckResult {
  ok: boolean
  checkedAt: number
  branch: string | null
  upstream: string | null
  localCommit: string | null
  remoteCommit: string | null
  ahead: number
  behind: number
  dirty: boolean
  available: boolean
  canUpdate: boolean
  message: string
  error?: string
}

export interface UpdateStep {
  name: 'git-pull' | 'pnpm-install'
  command: string
  ok: boolean
  code: number
  output: string
  timedOut: boolean
}

export interface UpdateResult {
  ok: boolean
  startedAt: number
  finishedAt: number
  steps: UpdateStep[]
  message: string
}

export interface UpdateProgress {
  phase: 'git-pull' | 'pnpm-install'
  message: string
}

function executable(command: string): string {
  // Windows resolves pnpm through its .cmd shim when it is launched without a shell.
  return process.platform === 'win32' && command === 'pnpm' ? 'pnpm.cmd' : command
}

function appendOutput(current: string, chunk: unknown): string {
  const next = current + String(chunk)
  return next.length > outputLimit ? `${next.slice(0, outputLimit)}\n[输出已截断]` : next
}

export function runUpdateCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = commandTimeout,
): Promise<UpdateCommandResult> {
  return new Promise((resolve) => {
    const rendered = [command, ...args].join(' ')
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let child
    try {
      child = spawn(executable(command), args, {
        cwd,
        shell: false,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    } catch (error) {
      resolve({ command: rendered, code: -1, signal: null, stdout, stderr: String(error), timedOut })
      return
    }

    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: unknown) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) stderr = appendOutput(stderr, error instanceof Error ? error.message : error)
      resolve({ command: rendered, code: code ?? -1, signal, stdout, stderr, timedOut })
    }
    child.stdout?.on('data', (chunk) => { stdout = appendOutput(stdout, chunk) })
    child.stderr?.on('data', (chunk) => { stderr = appendOutput(stderr, chunk) })
    child.once('error', (error) => finish(-1, null, error))
    child.once('close', (code, signal) => finish(code, signal))
    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
  })
}

function commandOutput(result: UpdateCommandResult): string {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').trim()
}

function failedCheck(checkedAt: number, message: string): UpdateCheckResult {
  return {
    ok: false,
    checkedAt,
    branch: null,
    upstream: null,
    localCommit: null,
    remoteCommit: null,
    ahead: 0,
    behind: 0,
    dirty: false,
    available: false,
    canUpdate: false,
    message,
    error: message,
  }
}

export function parseAheadBehind(value: string): { ahead: number; behind: number } | null {
  const parts = value.trim().split(/\s+/).map(Number)
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null
  return { ahead: parts[0], behind: parts[1] }
}

export async function checkForUpdates(cwd: string): Promise<UpdateCheckResult> {
  const checkedAt = Date.now()
  const inside = await runUpdateCommand('git', ['rev-parse', '--is-inside-work-tree'], cwd)
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return failedCheck(checkedAt, `当前目录不是 Git 仓库：${commandOutput(inside) || 'git rev-parse 失败'}`)
  }

  const branchResult = await runUpdateCommand('git', ['branch', '--show-current'], cwd)
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null
  const upstreamResult = await runUpdateCommand('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], cwd)
  const upstream = upstreamResult.code === 0 ? upstreamResult.stdout.trim() || null : null
  if (!upstream) {
    const [local, status] = await Promise.all([
      runUpdateCommand('git', ['rev-parse', '--short', 'HEAD'], cwd),
      runUpdateCommand('git', ['status', '--porcelain=v1'], cwd),
    ])
    return {
      ...failedCheck(checkedAt, '当前分支没有远程跟踪分支，无法检查更新。'),
      branch,
      localCommit: local.code === 0 ? local.stdout.trim() || null : null,
      dirty: status.code === 0 && status.stdout.trim().length > 0,
      message: '当前分支没有远程跟踪分支，无法检查更新。',
      error: undefined,
    }
  }

  const fetch = await runUpdateCommand('git', ['fetch', '--prune', '--quiet'], cwd)
  if (fetch.code !== 0) {
    return {
      ...failedCheck(checkedAt, `获取远程更新失败：${commandOutput(fetch) || 'git fetch 失败'}`),
      branch,
      upstream,
    }
  }

  const [comparison, local, remote, status] = await Promise.all([
    runUpdateCommand('git', ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], cwd),
    runUpdateCommand('git', ['rev-parse', '--short', 'HEAD'], cwd),
    runUpdateCommand('git', ['rev-parse', '--short', '@{upstream}'], cwd),
    runUpdateCommand('git', ['status', '--porcelain=v1'], cwd),
  ])
  const counts = comparison.code === 0 ? parseAheadBehind(comparison.stdout) : null
  if (!counts) {
    return {
      ...failedCheck(checkedAt, `无法比较本地和远程版本：${commandOutput(comparison) || 'git rev-list 失败'}`),
      branch,
      upstream,
    }
  }
  const dirty = status.code === 0 && status.stdout.trim().length > 0
  const available = counts.behind > 0
  return {
    ok: true,
    checkedAt,
    branch,
    upstream,
    localCommit: local.code === 0 ? local.stdout.trim() || null : null,
    remoteCommit: remote.code === 0 ? remote.stdout.trim() || null : null,
    ahead: counts.ahead,
    behind: counts.behind,
    dirty,
    available,
    canUpdate: available,
    message: available
      ? `发现 ${counts.behind} 个可用更新。`
      : '当前已经是最新版本。',
  }
}

function makeStep(name: UpdateStep['name'], result: UpdateCommandResult): UpdateStep {
  const output = commandOutput(result)
  return {
    name,
    command: result.command,
    ok: result.code === 0 && !result.timedOut,
    code: result.code,
    output: output || (result.timedOut ? '命令执行超时。' : '命令没有输出。'),
    timedOut: result.timedOut,
  }
}

export async function performUpdate(cwd: string, onProgress?: (progress: UpdateProgress) => void): Promise<UpdateResult> {
  const startedAt = Date.now()
  onProgress?.({ phase: 'git-pull', message: '正在拉取 Git 更新…' })
  // Fast-forward only keeps a manual update from creating an unexpected merge commit.
  const pull = makeStep('git-pull', await runUpdateCommand('git', ['pull', '--ff-only'], cwd))
  const steps = [pull]
  if (!pull.ok) {
    return {
      ok: false,
      startedAt,
      finishedAt: Date.now(),
      steps,
      message: pull.timedOut ? 'Git 更新超时，已停止后续依赖安装。' : 'Git 更新失败，已停止后续依赖安装。',
    }
  }

  onProgress?.({ phase: 'pnpm-install', message: '正在安装 pnpm 依赖…' })
  const install = makeStep('pnpm-install', await runUpdateCommand('pnpm', ['install'], cwd))
  steps.push(install)
  return {
    ok: install.ok,
    startedAt,
    finishedAt: Date.now(),
    steps,
    message: install.ok ? '更新完成，请重启 Web 服务使新代码生效。' : '依赖安装失败，请查看更新日志。',
  }
}
