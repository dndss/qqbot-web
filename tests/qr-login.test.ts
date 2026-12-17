import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { QrConnectCallbacks } from '@tencent-connect/qqbot-connector'
import { QrLoginError, waitForQrLogin } from '../src/qr-login.ts'
import { JsonStore } from '../src/store.ts'

test('QR images are generated locally, expire, and never include credentials in updates', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  const updates: unknown[] = []
  let stopped = false
  let callbacks!: QrConnectCallbacks
  const result = waitForQrLogin(controller.signal, (event) => {
    updates.push(event)
    if (event.type === 'qr') callbacks.onSuccess([{ appId: '123', appSecret: 'private', userOpenid: 'unused' }])
  }, (handlers, options) => {
    assert.equal(options?.displayQrCodeToConsole, false)
    assert.equal(options?.signal, controller.signal)
    callbacks = handlers
    handlers.onQrDisplayed!('https://example.invalid/old')
    handlers.onQrExpired!()
    handlers.onQrDisplayed!('https://example.invalid/new')
    return () => { stopped = true }
  })
  assert.deepEqual(await result, { appid: '123', secret: 'private' })
  assert.equal(stopped, true)
  assert.equal(updates.length, 2)
  assert.deepEqual(updates[0], { type: 'refreshing' })
  assert.match((updates[1] as { image: string }).image, /^data:image\/png;base64,iVBOR/)
  assert.doesNotMatch(JSON.stringify(updates), /private|unused|example\.invalid/)
})

// Run the production route without starting the application or accessing real accounts.
const source = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8')
const route = stripTypeScriptTypes(source.slice(source.indexOf('async function handleQrLogin('), source.indexOf('async function handleApi(')))

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'web-qq-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new JsonStore(directory)
  await store.initialize()
  const broadcasts: unknown[] = []
  const connections: unknown[] = []
  const connector = new EventEmitter()
  const context = {
    store, AbortController, AbortSignal, QrLoginError, shuttingDown: false, pendingQrLogin: null, connectionOperation: 0,
    readJson: async (request: { body: object }) => request.body,
    waitForQrLogin(signal: AbortSignal, update: Parameters<typeof waitForQrLogin>[1]) {
      return waitForQrLogin(signal, update, (handlers) => {
        connector.emit('start', handlers)
        return () => {}
      })
    },
    disconnectBot: async () => ++context.connectionOperation,
    connectBot: async () => { connections.push(await store.getConfig()) },
    statusPayload: () => ({ state: 'connected' }),
    publish: (_name: string, data: unknown) => broadcasts.push(data),
  }
  const handle = runInNewContext(route + '\nhandleQrLogin', context)
  async function start(accountId = '') {
    const events: Array<{ type: string; message?: string }> = []
    const response = Object.assign(new EventEmitter(), {
      writeHead(status: number, headers: Record<string, string>) {
        assert.equal(status, 200)
        assert.equal(headers['Cache-Control'], 'no-store')
      },
      write(line: string) { events.push(JSON.parse(line)) },
      end() {},
    })
    const ready = once(connector, 'start')
    const done = handle({ headers: { 'content-type': 'application/json' }, body: { accountId } }, response)
    const [callbacks] = await Promise.race([ready, done.then(() => assert.fail('Login ended before starting the connector'))])
    return { events, response, done, callbacks }
  }
  return { store, context, broadcasts, connections, start }
}

test('approved login adds or updates the matching account without exposing secrets or changing its ID', async (t) => {
  const { store, start, broadcasts, connections } = await fixture(t)
  const first = await start()
  first.callbacks.onSuccess([{ appId: 'a', appSecret: 'secret-one' }])
  await first.done
  assert.deepEqual(first.events.map((event) => event.type), ['starting', 'authorized', 'saved', 'connected'])
  const original = store.getActiveAccount()!
  await store.saveAccount({ ...original, name: 'My Bot' }, original.id)
  await store.saveAccount({ appid: 'b', secret: 'b-key', name: 'Other' })
  const again = await start()
  again.callbacks.onSuccess([{ appId: 'a', appSecret: 'secret-two', userOpenid: 'not-for-web' }])
  await again.done
  assert.equal(store.listAccounts().length, 2)
  assert.deepEqual(store.getActiveAccount(), { ...original, name: 'My Bot', secret: 'secret-two' })
  assert.deepEqual(connections, [{ appid: 'a', secret: 'secret-one' }, { appid: 'a', secret: 'secret-two' }])
  assert.doesNotMatch(JSON.stringify([first.events, again.events, broadcasts]), /secret-one|secret-two|b-key|not-for-web/)
})

test('mismatch, invalid credentials, and upstream errors leave the current connection alone', async (t) => {
  const { store, start, context, broadcasts } = await fixture(t)
  const original = await store.saveAccount({ appid: 'a', name: 'Alpha', secret: 'keep' })
  for (const fail of [
    (job: QrConnectCallbacks) => job.onSuccess([{ appId: 'b', appSecret: 'wrong' }]),
    (job: QrConnectCallbacks) => job.onSuccess([{ appId: 'a', appSecret: '' }]),
    (job: QrConnectCallbacks) => job.onFailure(new Error('sensitive upstream response')),
  ]) {
    const login = await start(original.id)
    fail(login.callbacks)
    await login.done
    assert.equal(login.events.at(-1)?.type, 'error')
    assert.doesNotMatch(JSON.stringify(login.events), /sensitive|wrong/)
  }
  assert.deepEqual(store.getActiveAccount(), original)
  assert.equal(context.connectionOperation, 0)
  assert.deepEqual(broadcasts, [])
})

test('refresh and close discard late approvals, and a failed gateway connection keeps the saved account', async (t) => {
  const { store, start, context } = await fixture(t)
  const old = await start()
  const next = await start()
  await old.done
  next.response.emit('close')
  await next.done
  for (const login of [old, next]) login.callbacks.onSuccess([{ appId: 'stale', appSecret: 'ignored' }])
  assert.deepEqual(store.listAccounts(), [])
  assert.equal(context.connectionOperation, 0)
  context.connectBot = async () => { throw new Error('sensitive connection failure') }
  const retry = await start()
  retry.callbacks.onSuccess([{ appId: 'a', appSecret: 'key' }])
  await retry.done
  assert.deepEqual(retry.events.map((event) => event.type), ['starting', 'authorized', 'saved', 'error'])
  assert.doesNotMatch(JSON.stringify(retry.events), /sensitive/)
  assert.equal(store.getActiveAccount()?.appid, 'a')
})
