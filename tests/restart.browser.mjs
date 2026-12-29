import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const browser = await chromium.launch({ headless: true, ...(existsSync(edge) ? { executablePath: edge } : {}) })
// A fresh server with empty storage. Never run updates or restart the user's instance.
const directory = await mkdtemp(fileURLToPath(new URL('./.restart-', import.meta.url)))
let server
try {
  for (const name of ['src', 'public']) {
    await cp(new URL('../' + name, import.meta.url), join(directory, name), {
      recursive: true, filter: path => !path.endsWith('qface'),
    })
  }
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  server = fork(join(directory, 'src/server.ts'), ['--connect'], {
    cwd: directory, env: { ...process.env, WEB_QQ_HOST: '127.0.0.1', WEB_QQ_PORT: String(port) },
    silent: true,
  })
  let output = ''
  server.stdout.on('data', chunk => { output += chunk })
  server.stderr.on('data', chunk => { output += chunk })
  for (let i = 0; i < 100 && !output.includes(origin) && server.exitCode === null; i++) await delay(100)
  assert.ok(output.includes(origin), output)
  const restart = origin + '/api/update/restart'
  const status = async () => (await fetch(origin + '/api/update/status')).json()
  const before = await status()
  assert.ok(before.instanceId)
  assert.equal((await fetch(restart, { method: 'POST' })).status, 403)
  assert.equal((await fetch(restart, { method: 'POST', headers: {
    'X-Workbench-Action': 'restart', 'Sec-Fetch-Site': 'cross-site',
  } })).status, 403)
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/update/check', route => route.fulfill({ json: { ok: true, canUpdate: true, behind: 1 } }))
  await page.route('**/api/update', route => route.fulfill({ json: { ok: true, message: '更新完成' } }))
  await page.goto(origin)
  await page.locator('#empty-settings-button').click()
  const button = page.locator('#restart-service-button')
  page.once('dialog', dialog => dialog.dismiss())
  await button.click()
  assert.equal((await status()).instanceId, before.instanceId)
  page.on('dialog', dialog => dialog.accept())
  await page.route('**/api/update/restart', route => route.fulfill({ status: 404, json: {} }), { times: 1 })
  await button.click()
  await page.getByText(/请先在终端手动重启一次/).waitFor()
  assert.ok(await button.isEnabled())
  await page.locator('#apply-update-button').click()
  await page.getByText('等待重启', { exact: true }).waitFor()
  let last = before.instanceId
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 740 })
    if (width === 320) {
      await page.locator('#add-account-button').click()
      assert.ok(await page.locator('#settings-form').evaluate(form => form.scrollWidth <= form.clientWidth))
    }
    const navigation = page.waitForEvent('load', { timeout: 20000 })
    await button.click()
    await page.getByText('重启中…', { exact: true }).waitFor()
    assert.ok(await button.isDisabled())
    await navigation
    const after = await status()
    assert.ok(after.instanceId && after.instanceId !== last)
    last = after.instanceId
  }
  assert.equal(output.match(/已跳过自动连接/g)?.length, 1, 'a disconnected bot stays disconnected')
  assert.deepEqual(errors, [])
  console.log('Restart passed: confirmation, two server replacements, desktop/mobile reload and disconnected state')
} finally {
  await browser.close()
  if (server?.connected) {
    server.disconnect()
    await once(server, 'exit', { signal: AbortSignal.timeout(10000) })
  }
  await rm(directory, { recursive: true, force: true })
}
