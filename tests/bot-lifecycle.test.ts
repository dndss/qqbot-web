import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { restart, restartConnected } from '../src/supervisor.ts'

// Execute the real server functions without its data initialization or HTTP listener.
const source = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8')
const statusSource = source.slice(source.indexOf('function statusPayload('), source.indexOf('function publish('))
const guards = source.slice(source.indexOf('function requireCurrentBot('), source.indexOf('function checkApiInterval('))
const lifecycleSource = source.slice(source.indexOf('async function connectBot()'), source.indexOf('interface SendMessageInput'))
const serverLifecycle = source.slice(source.indexOf('server.listen(port, host,'))
const compiled = stripTypeScriptTypes([statusSource, guards, lifecycleSource, serverLifecycle].join('\n'))

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(args: string[] = []) {
  const instances: FakeBot[] = []
  const errors: unknown[][] = []
  const logs: string[] = []
  const exits: number[] = []
  const account = { id: 'account-fixture', appid: 'test-app', name: '本地名称', secret: 'test-only', avatarUrl: '' }
  const events: { event: string; data: unknown }[] = []
  const process = Object.assign(new EventEmitter(), {
    argv: ['node', 'src/server.ts', ...args],
    exit: (code: number) => exits.push(code),
  })
  let onListening!: () => Promise<void>
  class FakeBot extends EventEmitter {
    stopCalls = 0
    constructor(..._arguments: unknown[]) {
      super()
      instances.push(this)
    }
    start(): Promise<void> { return Promise.resolve() }
    async getSelfInfo(): Promise<{ avatar: string }> { return { avatar: '' } }
    stop(): Promise<void> { this.stopCalls++; return Promise.resolve() }
  }
  const context = {
    URL,
    Bot: FakeBot,
    ReceiverMode: { WEBSOCKET: 'websocket' },
    store: {
      getActiveAccount: (): typeof account | null => account,
      getConfig: async () => ({ appid: 'test-app', secret: 'test-only' }),
      updateBotAvatar: async (id: string, appid: string, url: string) => {
        if (account.id !== id || account.appid !== appid) return false
        account.avatarUrl = url
        return true
      },
    },
    bot: null as FakeBot | null,
    botAppid: '',
    botAccountId: '',
    connectionOperation: 0,
    pendingQrLogin: null as AbortController | null,
    shuttingDown: false,
    shutdownPromise: null as Promise<void> | null,
    botStops: new WeakMap(),
    pendingBotStops: new Set<Promise<void>>(),
    failedBotStops: new Set<FakeBot>(),
    pendingMessages: new Set<Promise<void>>(),
    groupProfileRequests: new Map(),
    groupBotStateRequests: new Map(),
    forwardCacheRequests: new Map(),
    sseClients: new Set<{ end(): void }>(),
    host: '127.0.0.1',
    port: 3210,
    server: {
      listen: (_port: number, _host: string, callback: () => Promise<void>) => { onListening = callback },
      close: (callback: (error?: Error) => void) => callback(),
    },
    state: 'disconnected',
    get connectionState() { return this.state },
    stateError: '',
    get connectionError() { return this.stateError },
    publish: (event: string, data: unknown) => events.push({ event, data }),
    setConnectionState: (state: string, error = '') => { context.state = state; context.stateError = error },
    handleIncoming: async (_event: unknown, _account: string): Promise<void> => {},
    errorMessage: (error: unknown) => String((error as Error)?.message ?? error),
    console: {
      log: (message: string) => logs.push(message),
      warn: (message: string) => logs.push(message),
      error: (...values: unknown[]) => errors.push(values),
    },
    process,
  }
  const api = runInNewContext(`${compiled}\n({ connectBot, disconnectBot, shutdown })`, context) as {
    connectBot(): Promise<void>
    disconnectBot(): Promise<number>
    shutdown(): Promise<void>
  }
  return { context, api, instances, errors, exits, process, FakeBot, logs, onListening, account, events }
}

test('avatar lookup does not delay startup and sends only public profile fields when ready', async () => {
  const { FakeBot, onListening, events, context } = fixture(['--connect'])
  const pending = deferred<{ avatar: string }>()
  FakeBot.prototype.getSelfInfo = () => pending.promise
  await onListening()
  assert.equal(context.state, 'connected')
  assert.equal(events.length, 0)
  const avatar = 'https://thirdqq.qlogo.cn/g?b=oidb&k=demo&s=0'
  pending.resolve({ avatar })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(structuredClone(events), [{
    event: 'status',
    data: {
      state: 'connected', error: '', selfId: null,
      account: { id: 'account-fixture', appid: 'test-app', name: '本地名称', avatarUrl: avatar },
    },
  }])
})

test('late avatar from a previous connection cannot replace a newer one', async () => {
  const { FakeBot, api, account, events } = fixture()
  const first = deferred<{ avatar: string }>()
  FakeBot.prototype.getSelfInfo = () => first.promise
  await api.connectBot()
  FakeBot.prototype.getSelfInfo = async () => ({ avatar: 'https://example.org/new.png' })
  await api.connectBot()
  first.resolve({ avatar: 'https://example.org/old.png' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(account.avatarUrl, 'https://example.org/new.png')
  assert.equal(events.length, 1)
})

test('failed or invalid avatar lookups preserve cached avatar and connection', async () => {
  const { FakeBot, api, account, context, events, logs, errors } = fixture()
  account.avatarUrl = 'https://example.org/cached.png'
  FakeBot.prototype.getSelfInfo = async () => { throw new Error('test-only') }
  await api.connectBot()
  for (const avatar of ['', 'javascript:alert(1)', 'https://test-only@example.org/']) {
    FakeBot.prototype.getSelfInfo = async () => ({ avatar })
    await api.connectBot()
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(context.state, 'connected')
  assert.equal(account.avatarUrl, 'https://example.org/cached.png')
  assert.equal(events.length, 0)
  assert.doesNotMatch(JSON.stringify([logs, errors]), /test-only/)
})

test('startup connects the selected bot only with --connect and after the HTTP listener is ready', async () => {
  const manual = fixture()
  await manual.onListening()
  assert.equal(manual.context.state, 'disconnected')
  assert.equal(manual.instances.length, 0)

  const auto = fixture(['--connect'])
  assert.equal(auto.instances.length, 0)
  await auto.onListening()
  assert.equal(auto.instances.length, 1)
  assert.equal(auto.context.botAccountId, 'account-fixture')
  assert.equal(auto.context.botAppid, 'test-app')
  assert.equal(auto.context.state, 'connected')
  await auto.api.disconnectBot()
  assert.equal(auto.context.state, 'disconnected')
  assert.equal(auto.instances[0].stopCalls, 1)
})

test('startup without an account stays available for login and a failed connection can be retried', async () => {
  const empty = fixture(['--connect'])
  empty.context.store.getActiveAccount = () => null
  await empty.onListening()
  assert.equal(empty.instances.length, 0)
  assert.equal(empty.context.state, 'disconnected')
  assert.match(empty.logs.join(' '), /扫码登录/)

  const failed = fixture(['--connect'])
  failed.FakeBot.prototype.start = async () => { throw new Error('connection failed with test-only') }
  await failed.onListening()
  assert.equal(failed.context.state, 'error')
  assert.equal(failed.instances[0].stopCalls, 1)
  assert.deepEqual(failed.exits, [])
  assert.match(failed.logs.join(' '), /自动连接失败/)
  assert.doesNotMatch(JSON.stringify([failed.logs, failed.errors]), /test-only/)
  failed.FakeBot.prototype.start = async () => {}
  await failed.api.connectBot()
  assert.equal(failed.context.state, 'connected')
})

test('manual disconnect cancels startup connection without reporting a failure', async () => {
  const auto = fixture(['--connect'])
  const config = deferred<{ appid: string; secret: string }>()
  auto.context.store.getConfig = () => config.promise
  const starting = auto.onListening()
  await auto.api.disconnectBot()
  config.resolve({ appid: 'test-app', secret: 'test-only' })
  await starting
  assert.equal(auto.instances.length, 0)
  assert.equal(auto.context.state, 'disconnected')
  assert.doesNotMatch(auto.logs.join(' '), /自动连接失败|已自动连接/)
})

test('both message listeners contain synchronous throws and rejected promises without changing connection state', async () => {
  const { context, api, instances, errors } = fixture()
  await api.connectBot()
  for (const [index, eventType] of ['message.group', 'message.private.friend'].entries()) {
    context.handleIncoming = index === 0
      ? () => { throw new Error('sync failure') }
      : async () => { throw new Error('async failure') }
    instances[0].emit(eventType, { message_id: `message-${index}`, raw_message: 'private message body' })
    await Promise.all([...context.pendingMessages])
  }
  assert.equal(errors.length, 2)
  assert.match(String(errors[0]), /message.group account=account-fixture message=message-0/)
  assert.match(String(errors[1]), /message.private.friend/)
  assert.doesNotMatch(JSON.stringify(errors), /private message body|test-only/)
  assert.equal(context.state, 'connected')
  assert.equal(context.pendingMessages.size, 0)
})

test('constructor failure leaves an error state and start failure stops its instance while retaining the original error', async () => {
  const constructed = fixture()
  const constructorError = new Error('constructor failed')
  constructed.context.Bot = class extends constructed.FakeBot {
    constructor() { super(); throw constructorError }
  }
  await assert.rejects(constructed.api.connectBot(), (error) => error === constructorError)
  assert.equal(constructed.context.state, 'error')
  assert.equal(constructed.context.bot, null)

  const started = fixture()
  const startError = new Error('start failed')
  started.FakeBot.prototype.start = async () => { throw startError }
  started.FakeBot.prototype.stop = async function () { this.stopCalls++; throw new Error('cleanup failed') }
  await assert.rejects(started.api.connectBot(), (error) => error === startError)
  assert.equal(started.instances[0].stopCalls, 1)
  assert.equal(started.context.bot, null)
  assert.equal(started.context.stateError, 'start failed')
  assert.match(String(started.errors[0]), /cleanup failed/)
})

test('disconnect invalidates a connect still loading configuration', async () => {
  const { context, api, instances } = fixture()
  const config = deferred<{ appid: string; secret: string }>()
  context.store.getConfig = () => config.promise
  const connecting = api.connectBot()
  const failed = assert.rejects(connecting, /连接操作已取消/)
  await api.disconnectBot()
  config.resolve({ appid: 'test-app', secret: 'test-only' })
  await failed
  assert.equal(instances.length, 0)
  assert.equal(context.state, 'disconnected')
})

test('new connect wins over an earlier config request', async () => {
  const { context, api, instances } = fixture()
  const config = deferred<{ appid: string; secret: string }>()
  let requests = 0
  context.store.getConfig = () => ++requests === 1 ? config.promise : Promise.resolve({ appid: 'new-app', secret: 'test-only' })
  const first = assert.rejects(api.connectBot(), /连接操作已取消/)
  await api.connectBot()
  config.resolve({ appid: 'old-app', secret: 'test-only' })
  await first
  assert.equal(instances.length, 1)
  assert.equal(context.botAppid, 'new-app')
  assert.equal(context.state, 'connected')
})

test('disconnect during old stop cancels waiting connect and late start cannot overwrite a replacement', async () => {
  const first = fixture()
  await first.api.connectBot()
  const stopping = deferred()
  first.instances[0].stop = () => stopping.promise
  const connecting = first.api.connectBot()
  const cancelled = assert.rejects(connecting, /连接操作已取消/)
  await Promise.resolve()
  const disconnecting = first.api.disconnectBot()
  stopping.resolve()
  await Promise.all([cancelled, disconnecting])
  assert.equal(first.context.state, 'disconnected')
  assert.equal(first.instances.length, 1)

  const second = fixture()
  const starting = deferred()
  second.FakeBot.prototype.start = function () { return second.instances.indexOf(this) === 0 ? starting.promise : Promise.resolve() }
  const oldStart = second.api.connectBot()
  const oldFailure = assert.rejects(oldStart, /连接操作已取消/)
  for (let turn = 0; turn < 10 && !second.context.bot; turn++) await Promise.resolve()
  assert.ok(second.context.bot)
  await second.api.connectBot()
  starting.resolve()
  await oldFailure
  assert.equal(second.context.bot, second.instances[1])
  assert.equal(second.context.state, 'connected')
  assert.equal(second.instances[0].stopCalls, 1)
})

test('an older disconnect cannot clear a replacement connection state', async () => {
  const { context, api, instances } = fixture()
  await api.connectBot()
  const stopping = deferred()
  instances[0].stop = () => stopping.promise
  const disconnecting = api.disconnectBot()
  const reconnecting = api.connectBot()
  stopping.resolve()
  await Promise.all([disconnecting, reconnecting])
  assert.equal(context.bot, instances[1])
  assert.equal(context.state, 'connected')
})

test('disconnect failure is visible and shutdown closes SSE and waits for message work', async () => {
  const failed = fixture()
  await failed.api.connectBot()
  failed.instances[0].stop = async () => { throw new Error('stop failed') }
  await assert.rejects(failed.api.disconnectBot(), /stop failed/)
  assert.equal(failed.context.state, 'error')

  const { context, api, instances } = fixture()
  await api.connectBot()
  const message = deferred()
  context.handleIncoming = () => message.promise
  instances[0].emit('message.group', { id: 'test' })
  await Promise.resolve()
  let ended = 0
  context.sseClients.add({ end: () => { ended++ } })
  let closed = 0
  context.server.close = (callback) => { closed++; callback() }
  const closing = api.shutdown()
  assert.equal(api.shutdown(), closing)
  let settled = false
  void closing.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  await assert.rejects(api.connectBot(), /服务正在关闭/)
  message.resolve()
  await closing
  assert.equal(ended, 1)
  assert.equal(closed, 1)
  assert.equal(instances[0].stopCalls, 1)
  assert.equal(context.sseClients.size, 0)
})

test('restart waits for bot cleanup, preserves the connection choice and excludes updates and duplicate requests', async () => {
  const routes = stripTypeScriptTypes(source.slice(source.indexOf('async function handleApi('), source.indexOf('const mimeTypes:')))
  const { context, api, instances, exits } = fixture()
  await api.connectBot()
  const stopped = deferred()
  instances[0].stop = () => stopped.promise
  const responses: number[] = []
  const scope = Object.assign(context, {
    restart, restartConnected, instanceId: 'test', updatePromise: Promise.resolve() as Promise<void> | null,
    handleMediaRequest: async () => false,
    sendJson: (_response: unknown, status: number) => responses.push(status),
  })
  const handleApi = runInNewContext(routes + '\nhandleApi', scope)
  const request = () => handleApi({ method: 'POST', headers: { 'x-workbench-action': 'restart' } },
    { setHeader() {} }, new URL('http://localhost/api/update/restart'))
  await request()
  assert.equal(context.shuttingDown, false)
  scope.updatePromise = null
  await request()
  await request()
  assert.deepEqual(responses, [409, 202, 409])
  assert.deepEqual(exits, [])
  stopped.resolve()
  await context.shutdownPromise
  assert.deepEqual(exits, [restartConnected])
})

test('registered signal handlers are idempotent and report cleanup failure through a nonzero exit', async () => {
  const failed = fixture()
  await failed.api.connectBot()
  const stopped = deferred()
  failed.instances[0].stop = () => stopped.promise
  failed.process.emit('SIGINT')
  failed.process.emit('SIGTERM')
  assert.deepEqual(failed.exits, [])
  stopped.reject(new Error('stop failed'))
  await failed.context.shutdownPromise!.catch(() => {})
  await Promise.resolve()
  assert.deepEqual(failed.exits, [1])
  assert.equal(failed.errors.length, 1)

  const successful = fixture()
  successful.process.emit('SIGTERM')
  await successful.context.shutdownPromise
  await Promise.resolve()
  assert.deepEqual(successful.exits, [0])
})

test('failed stops retain the old instance, block replacement until cleanup succeeds and can be retried', async () => {
  const { context, api, instances } = fixture()
  await api.connectBot()
  const current = instances[0]
  let fail = true
  let attempts = 0
  current.stop = async () => {
    attempts++
    if (fail) throw new Error('resources still open')
  }
  await assert.rejects(api.disconnectBot(), /resources still open/)
  await assert.rejects(api.connectBot(), /resources still open/)
  assert.equal(instances.length, 1)
  assert.equal(context.failedBotStops.has(current), true)
  assert.equal(context.state, 'error')
  fail = false
  await api.disconnectBot()
  assert.equal(context.failedBotStops.size, 0)
  await api.connectBot()
  assert.equal(context.bot, instances[1])
  assert.equal(context.state, 'connected')
  assert.equal(attempts, 3)
})

test('disconnect and shutdown cancel any pending QR authorization', async () => {
  const { context, api } = fixture()
  context.pendingQrLogin = new AbortController()
  await api.disconnectBot()
  assert.ok(context.pendingQrLogin.signal.aborted)
  context.pendingQrLogin = new AbortController()
  await api.shutdown()
  assert.ok(context.pendingQrLogin.signal.aborted)
})

test('shutdown waits for all started cleanup tasks even if one fails immediately', async () => {
  const { context, FakeBot, process, exits } = fixture()
  const failed = new FakeBot()
  const slow = new FakeBot()
  const stopped = deferred()
  failed.stop = async () => { throw new Error('first stop failed') }
  slow.stop = () => stopped.promise
  context.failedBotStops.add(failed)
  context.failedBotStops.add(slow)
  process.emit('SIGTERM')
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  assert.deepEqual(exits, [])
  assert.equal(context.pendingBotStops.size, 1)
  stopped.resolve()
  await context.shutdownPromise!.catch(() => {})
  await Promise.resolve()
  assert.deepEqual(exits, [1])
  assert.equal(context.pendingBotStops.size, 0)
  assert.equal(context.failedBotStops.has(failed), true)
  assert.equal(context.failedBotStops.has(slow), false)
})

test('shutdown reports every failed instance cleanup without dumping error objects', async () => {
  const { context, FakeBot, process, errors, exits } = fixture()
  for (const message of ['first cleanup failed', 'second cleanup failed']) {
    const current = new FakeBot()
    current.stop = async () => { throw Object.assign(new Error(message), { request: { secret: 'do-not-log' } }) }
    context.failedBotStops.add(current)
  }
  process.emit('SIGTERM')
  await context.shutdownPromise!.catch(() => {})
  await Promise.resolve()
  assert.deepEqual(exits, [1])
  assert.equal(errors.length, 2)
  assert.match(String(errors[0]), /first cleanup failed/)
  assert.match(String(errors[1]), /second cleanup failed/)
  assert.doesNotMatch(JSON.stringify(errors), /do-not-log/)
})
