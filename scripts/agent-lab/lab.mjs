#!/usr/bin/env node
// Runs real agents against fixture scenarios through an isolated bro and
// browser, and records what each run did. The fixture server's state decides
// success; tool calls and tool errors come from each agent's own event stream.
//
//   node scripts/agent-lab/lab.mjs --extension DIR --bro BIN --chrome BIN \
//     --agents claude:haiku,claude:sonnet,codex --scenarios text,select --runs 3 \
//     --out DIR [--concurrency 3] [--port 3610]
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { scenarios } from './scenarios.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
if (argv.includes('--mint-codex-auth')) {
  // For remote.sh's $(...): the access token must not land on a terminal.
  if (process.stdout.isTTY) throw new Error('--mint-codex-auth writes a token; pipe or capture its output')
  process.stdout.write(JSON.stringify(await mintCodexAuth()) + '\n')
  process.exit(0)
}
const extension = resolve(opt('--extension'))
const broBinary = resolve(opt('--bro'))
const chromeBinary = opt('--chrome')
const out = resolve(opt('--out'))
const agents = opt('--agents', 'claude:haiku').split(',')
const scenarioNames = opt('--scenarios', Object.keys(scenarios).join(',')).split(',')
const runs = Number(opt('--runs', '1'))
const concurrency = Number(opt('--concurrency', '3'))
const port = Number(opt('--port', '3610'))
const runTimeoutMs = Number(opt('--timeout', '360000'))
for (const name of scenarioNames) if (!scenarios[name]) throw new Error(`unknown scenario ${name}`)

await mkdir(out, { recursive: true, mode: 0o700 })
const home = resolve(out, 'bro-home')
const profile = resolve(out, 'chrome-profile')
await rm(profile, { recursive: true, force: true })
await mkdir(home, { recursive: true, mode: 0o700 })
const log = await (await import('node:fs/promises')).open(resolve(out, 'processes.log'), 'a')
const children = []
const launch = (bin, args, env = {}) => {
  const p = spawn(bin, args, { stdio: ['ignore', log.fd, log.fd], detached: true, env: { ...process.env, ...env } })
  children.push(p)
  return p
}
const cleanup = () => { for (const c of children) { try { process.kill(-c.pid, 'SIGKILL') } catch {} } }
process.on('exit', cleanup)
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130))
const until = async (test, label, ms = 20000) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((r) => setTimeout(r, 200))) {
    const value = await test().catch(() => false)
    if (value) return value
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ---- fixture server ----
const states = new Map() // run id -> { scenario, state }
const fixtures = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const [, name, ...rest] = url.pathname.split('/')
    const entry = states.get(url.searchParams.get('run') ?? '')
    const scenario = scenarios[name]
    if (!scenario || !entry || entry.scenario !== name) return res.writeHead(404).end('not found')
    const path = '/' + rest.join('/')
    const route = scenario.routes[`${req.method} ${path}`] ?? (req.method === 'GET' ? scenario.routes[path] : undefined)
    if (!route) return res.writeHead(404).end('not found')
    let result
    try {
      result = route(entry.state, body, url)
    } catch (error) {
      // A bad request body from an agent fails that request, not the lab.
      return res.writeHead(400, { 'content-type': 'text/plain' }).end(String(error))
    }
    if (typeof result === 'string') return res.writeHead(200, { 'content-type': 'text/html' }).end(result)
    if (result.json) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result.json))
    res.writeHead(200, { 'content-type': 'text/plain' }).end(result.text)
  })
})
fixtures.listen(0, '127.0.0.1')
await once(fixtures, 'listening')
const fixtureRoot = `http://127.0.0.1:${fixtures.address().port}`

// ---- isolated bro and browser (pairing as in scripts/live-refs.mjs) ----
launch(broBinary, ['serve', '--port', String(port)], { HOME: home })
await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok, 'isolated bro')
const token = JSON.parse(await readFile(resolve(home, '.bro/settings.json'), 'utf8')).token
const nativeHost = resolve(out, 'native-host.sh')
const q = (v) => `'${v.replaceAll("'", `'\\''`)}'`
await writeFile(nativeHost, `#!/bin/sh\nHOME=${q(home)} exec ${q(broBinary)} "$@"\n`, { mode: 0o755 })
await mkdir(resolve(profile, 'NativeMessagingHosts'), { recursive: true, mode: 0o700 })
const { key } = JSON.parse(await readFile(resolve(extension, 'manifest.json'), 'utf8'))
const extensionId = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)))
await writeFile(resolve(profile, 'NativeMessagingHosts', 'com.xiaotianxt.bro.json'), JSON.stringify({
  name: 'com.xiaotianxt.bro', description: 'bro agent lab', path: nativeHost, type: 'stdio',
  allowed_origins: [`chrome-extension://${extensionId}/`],
}))
launch(chromeBinary, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', `--load-extension=${extension}`,
  `--disable-extensions-except=${extension}`, '--use-mock-keychain', '--no-first-run',
  '--no-default-browser-check', '--window-size=1280,1000', 'about:blank'])
// Point the extension at this bro; it gets the token by pairing.
{
  const [devPort, devPath] = await until(async () => (await readFile(resolve(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n'), 'browser')
  const ws = new WebSocket(`ws://127.0.0.1:${devPort}${devPath}`)
  await once(ws, 'open')
  let id = 0
  const cdp = (method, params = {}, sessionId) => new Promise((ok, fail) => {
    const mine = ++id
    ws.addEventListener('message', function on(e) {
      const m = JSON.parse(e.data)
      if (m.id !== mine) return
      ws.removeEventListener('message', on)
      m.error ? fail(new Error(m.error.message)) : ok(m.result)
    })
    ws.send(JSON.stringify({ id: mine, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  const worker = await until(async () => (await cdp('Target.getTargets')).targetInfos.find((t) =>
    t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extensionId}/`)), 'extension worker')
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true })
  await until(async () => (await cdp('Runtime.evaluate', { expression: 'typeof chrome !== "undefined" && !!chrome.storage', returnByValue: true }, sessionId)).result?.value === true, 'extension APIs')
  const set = await cdp('Runtime.evaluate', { expression: `chrome.storage.sync.set({serverUrl:'ws://127.0.0.1:${port}/ws'})`, awaitPromise: true }, sessionId)
  if (set.exceptionDetails) throw new Error(`could not configure the extension: ${set.exceptionDetails.text}`)
  await cdp('Target.detachFromTarget', { sessionId })
  ws.close()
}
await until(async () => (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).extensionCount > 0, 'extension', 40000)

// Agents reach bro through a timing proxy at /<run id>/mcp, so each run
// records how long bro itself took per tool call, apart from model time.
const toolTimes = new Map() // run id -> [{ tool, ms }]
const proxy = createServer((req, res) => {
  const [, run] = req.url.split('/')
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    let tool
    try {
      const m = JSON.parse(body.toString())
      if (m.method === 'tools/call') tool = m.params?.name
    } catch {}
    const started = performance.now()
    const upstream = httpRequest({ host: '127.0.0.1', port, path: '/mcp', method: req.method, headers: { ...req.headers, host: `127.0.0.1:${port}` } }, (up) => {
      res.writeHead(up.statusCode, up.headers)
      up.pipe(res)
      up.on('end', () => {
        if (tool) toolTimes.set(run, [...(toolTimes.get(run) ?? []), { tool, ms: Math.round(performance.now() - started) }])
      })
    })
    upstream.on('error', (error) => res.destroy(error))
    upstream.end(body)
  })
})
proxy.listen(0, '127.0.0.1')
await once(proxy, 'listening')
const mcpUrlFor = (run) => `http://127.0.0.1:${proxy.address().port}/${run}/mcp`

// Codex runs from an empty CODEX_HOME, so the user's config (other MCP
// servers, their real bro) never loads into an experiment.
// Its access token comes from Pi's Codex pool (account "default", the Pro
// plan): the Keychain secret is exchanged at the pool endpoint for a
// short-lived access token, held in memory and passed through the environment.
// On another machine (scripts/agent-lab/remote.sh) the pool secret is not in
// its Keychain, so the minted token arrives on stdin as BRO_LAB_CODEX_AUTH.
async function mintCodexAuth() {
  const pool = JSON.parse(await readFile(resolve(process.env.HOME, '.pi/agent/codex-pool.json'), 'utf8'))
  const account = pool.accounts.find((a) => a.id === 'default')
  const secret = await new Promise((ok, fail) => {
    const p = spawn('secret', ['get', 'pi-codex-pool', account.id], { stdio: ['ignore', 'pipe', 'inherit'] })
    let v = ''
    p.stdout.on('data', (c) => (v += c))
    p.on('close', (code) => (code === 0 ? ok(v.trim()) : fail(new Error('secret get failed'))))
  })
  const r = await fetch(pool.endpoint, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', originator: 'pi' },
    body: JSON.stringify({ client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', grant_type: 'refresh_token', refresh_token: secret }) })
  if (!r.ok) throw new Error(`codex pool refresh HTTP ${r.status}`)
  return { token: (await r.json()).access_token, accountId: account.accountId }
}
const codexHome = resolve(out, 'codex-home')
let codexAuth
if (agents.some((a) => a.startsWith('codex'))) {
  await mkdir(codexHome, { recursive: true, mode: 0o700 })
  codexAuth = process.env.BRO_LAB_CODEX_AUTH ? JSON.parse(process.env.BRO_LAB_CODEX_AUTH) : await mintCodexAuth()
}
// Every child (bro, the browser, each agent) inherits process.env: the token
// goes only to codex, through its own variable.
delete process.env.BRO_LAB_CODEX_AUTH

// ---- agents ----
// Each adapter starts one headless agent with only bro's tools and returns its
// final answer plus the bro calls it made and which of them returned errors.
async function runAgent(agent, prompt, transcript, run) {
  const [kind, model] = agent.split(':')
  let bin, args, env = {}
  const mcpUrl = mcpUrlFor(run)
  const claudeConfig = resolve(out, `mcp-${run}.json`)
  if (kind === 'claude' || kind === 'claudenew')
    await writeFile(claudeConfig, JSON.stringify({ mcpServers: { bro: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 })
  if (kind === 'claude' || kind === 'claudenew') {
    // claudenew is the Claude Code build the desktop app ships, which can
    // differ from the CLI in how it fills schema defaults.
    bin = kind === 'claude' ? 'claude' : opt('--claude-new-bin')
    args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      '--mcp-config', claudeConfig, '--strict-mcp-config', '--allowedTools', 'mcp__bro',
      '--disallowedTools', 'Bash', 'WebFetch', 'WebSearch', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Agent', 'Task', 'NotebookEdit',
      ...(model ? ['--model', model] : [])]
  } else if (kind === 'codex') {
    bin = 'codex'
    env = { BRO_LAB_TOKEN: token, CODEX_HOME: codexHome, BRO_LAB_CODEX_TOKEN: codexAuth.token }
    args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only',
      // The isolated bro, over HTTP. Its shell sees only core variables, so a
      // command the agent runs cannot print either token into the transcript.
      '-c', 'shell_environment_policy.inherit="core"',
      '-c', `mcp_servers.bro.url="${mcpUrl}"`, '-c', 'mcp_servers.bro.bearer_token_env_var="BRO_LAB_TOKEN"',
      '-c', 'approval_policy="never"', '-c', 'mcp_servers.bro.default_tools_approval_mode="approve"',
      '-c', 'model_provider="pool"', '-c', 'model_providers.pool.name="pool"',
      '-c', 'model_providers.pool.base_url="https://chatgpt.com/backend-api/codex"',
      '-c', 'model_providers.pool.wire_api="responses"', '-c', 'model_providers.pool.env_key="BRO_LAB_CODEX_TOKEN"',
      '-c', `model_providers.pool.http_headers={"chatgpt-account-id"="${codexAuth.accountId}"}`, ...(model ? ['-m', model] : []), prompt]
  } else throw new Error(`unknown agent ${agent}`)
  return new Promise((done) => {
    const started = Date.now()
    // Its own process group, in children: a timeout or the lab's exit kills
    // the agent's subprocesses too, so none keeps spending model calls.
    const p = spawn(bin, args, { cwd: out, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    children.push(p)
    let raw = ''
    p.stdout.on('data', (c) => (raw += c))
    p.stderr.on('data', (c) => (raw += c))
    const timer = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL') } catch {} }, runTimeoutMs)
    p.on('close', async (code) => {
      clearTimeout(timer)
      children.splice(children.indexOf(p), 1)
      let redacted = raw.replaceAll(token, '[redacted]')
      if (codexAuth) redacted = redacted.replaceAll(codexAuth.token, '[redacted]')
      await writeFile(transcript, redacted)
      done({ code, ms: Date.now() - started, ...(kind === 'codex' ? parseCodex(raw) : parseClaude(raw)) })
    })
  })
}

function lines(raw) {
  return raw.split('\n').flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
}

function parseClaude(raw) {
  const calls = new Map(), errors = []
  let answer = '', cost = 0, turns = 0
  for (const m of lines(raw)) {
    if (m.type === 'result') { answer = m.result ?? ''; cost = m.total_cost_usd ?? 0; turns = m.num_turns ?? 0 }
    for (const b of m.message?.content ?? []) {
      if (b.type === 'tool_use') calls.set(b.id, { tool: b.name.replace('mcp__bro__', ''), input: b.input })
      if (b.type === 'tool_result' && calls.has(b.tool_use_id)) {
        const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((x) => x.text ?? '').join(' ')
        Object.assign(calls.get(b.tool_use_id), { error: Boolean(b.is_error), output: text.slice(0, 400) })
        if (b.is_error) errors.push(`${calls.get(b.tool_use_id).tool}: ${text.slice(0, 200)}`)
      }
    }
  }
  return { answer, cost, turns, calls: [...calls.values()], errors }
}

function parseCodex(raw) {
  const calls = [], errors = []
  let answer = ''
  for (const m of lines(raw)) {
    const item = m.item ?? m.msg ?? {}
    if (item.type === 'agent_message' && item.text) answer = item.text
    if (item.type === 'mcp_tool_call' && m.type === 'item.completed') {
      const failed = item.status === 'failed' || item.result?.isError || Boolean(item.error)
      const text = JSON.stringify(item.error ?? item.result?.content ?? '').slice(0, 400)
      calls.push({ tool: item.tool, input: item.arguments, error: failed, output: text })
      if (failed) errors.push(`${item.tool}: ${text.slice(0, 200)}`)
    }
  }
  return { answer, cost: 0, turns: 0, calls, errors }
}

// ---- matrix ----
const jobs = []
for (let i = 0; i < runs; i++) for (const agent of agents) for (const name of scenarioNames) jobs.push({ agent, name, i })
const results = []
let next = 0
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < jobs.length) {
    const { agent, name, i } = jobs[next++]
    const id = `${name}-${agent.replace(/[^a-z0-9]/gi, '')}-${i}-${Date.now().toString(36)}`
    const scenario = scenarios[name]
    const entry = { scenario: name, state: scenario.init() }
    states.set(id, entry)
    const prompt = scenario.prompt(`${fixtureRoot}/${name}/?run=${id}`)
    const r = await runAgent(agent, prompt, resolve(out, `${id}.jsonl`), id)
    const times = toolTimes.get(id) ?? []
    const pass = Boolean(scenario.verify(entry.state, r.answer))
    const row = { id, agent, scenario: name, pass, ms: r.ms, broMs: times.reduce((t, c) => t + c.ms, 0), toolTimes: times, code: r.code, calls: r.calls.length,
      errors: r.errors.length, cost: r.cost, turns: r.turns, answer: r.answer.slice(0, 200), errorTexts: r.errors, state: entry.state }
    results.push(row)
    await writeFile(resolve(out, 'results.json'), JSON.stringify(results, null, 2))
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name.padEnd(7)} ${agent.padEnd(14)} calls=${row.calls} errors=${row.errors} ${Math.round(r.ms / 1000)}s bro=${(row.broMs / 1000).toFixed(1)}s ${r.errors.map((e) => e.slice(0, 90)).join(' | ')}`)
  }
}))

// ---- summary ----
const key2 = (r) => `${r.scenario}\t${r.agent}`
const groups = new Map()
for (const r of results) groups.set(key2(r), [...(groups.get(key2(r)) ?? []), r])
console.log('\nscenario\tagent\tpass\tcalls(avg)\terrors(avg)\tms(avg)\tbroMs(avg)')
for (const [k, rs] of [...groups].sort()) {
  const avg = (f) => (rs.reduce((s, r) => s + f(r), 0) / rs.length).toFixed(1)
  console.log(`${k}\t${rs.filter((r) => r.pass).length}/${rs.length}\t${avg((r) => r.calls)}\t${avg((r) => r.errors)}\t${avg((r) => r.ms)}\t${avg((r) => r.broMs)}`)
}

fixtures.close()
proxy.close()
for (const c of children.reverse()) { try { process.kill(-c.pid, 'SIGTERM') } catch {} }
await new Promise((r) => setTimeout(r, 1500))
for (const c of children) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
await log.close()
await rm(profile, { recursive: true, force: true })
