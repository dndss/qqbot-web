import { execSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// file: 依赖在版本号不变时可能保留旧文件，甚至漏掉本次新增的模块。
export function sdkMatches(bundled, installed) {
  if (!existsSync(join(bundled, 'index.js'))) {
    throw new Error('缺少内置 SDK 构建产物，请检查 packages/qq-official-bot/lib。')
  }
  return readdirSync(bundled, { recursive: true }).filter(file => file.endsWith('.js') || file.endsWith('.d.ts')).every(file => {
    const target = join(installed, file)
    return existsSync(target) && readFileSync(target).equals(readFileSync(join(bundled, file)))
  })
}

function ensureSdk() {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const bundled = join(root, 'packages', 'qq-official-bot', 'lib')
  const installed = join(root, 'node_modules', 'qq-official-bot', 'lib')
  if (sdkMatches(bundled, installed)) return
  console.log('[SDK] 正在刷新本地 qq-official-bot 依赖…')
  try {
    execSync('pnpm update qq-official-bot --save=false --offline', { cwd: root, stdio: 'inherit', windowsHide: true })
    if (!sdkMatches(bundled, installed)) throw new Error('刷新后与内置 SDK 仍不一致')
  } catch (cause) {
    throw new Error('本地 SDK 刷新失败，请在 Web 项目目录执行 pnpm install 和 pnpm update qq-official-bot --save=false。', { cause })
  }
}

if (import.meta.main) ensureSdk()
