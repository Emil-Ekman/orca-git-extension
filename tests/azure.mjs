// Azure DevOps Services from start to end, against a fake dev.azure.com and a fake Azure CLI (no real account is
// used). First the worker on its own, then the real panel in headless Chrome. Pull requests are read only there:
// nothing but GET may arrive, and nothing that would change one may be offered.
// node tests/azure.mjs <plugin folder> <shots folder>
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer-core'

const PLUGIN = path.resolve(process.argv[2] || '..')
const SHOTS = path.resolve(process.argv[3] || '../.orca/e2e')
mkdirSync(SHOTS, { recursive: true })
const CHROME = process.env.CHROME || { win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe', darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }[process.platform] || '/usr/bin/google-chrome'

let fails = 0
const ok = (cond, name, extra = '') => {
  if (!cond) fails++
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra && !cond ? ' :: ' + String(extra).slice(0, 700) : ''}`)
}
const same = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, JSON.stringify(a))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- the fake Azure DevOps ----------
const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const ME = { id: 'id-me', displayName: 'Sam Smith', uniqueName: 'sam@example.test' }
const NAMESAKE = { id: 'id-other', displayName: 'Sam Smith', uniqueName: 'sam2@example.test' }
const ANN = { id: 'id-ann', displayName: 'Ann Reviewer' }
const BOB = { id: 'id-bob', displayName: 'Bob Builder' }
const TEAM = { id: 'id-team', displayName: 'The Team', isContainer: true }
const pr = (id, o = {}) => ({
  pullRequestId: id, title: `PR ${id}`, status: 'active', isDraft: false, createdBy: BOB, creationDate: '2026-01-02T00:00:00Z', description: 'Short',
  sourceRefName: 'refs/heads/feature/x', targetRefName: 'refs/heads/main', reviewers: [], repository: { name: 'app', project: { name: 'My Project' } }, ...o
})
const az = {
  calls: [],
  token: 'TESTTOKEN',
  down: null, // a repository whose list answers 500
  open: [
    pr(31, { createdBy: ME }),
    pr(32, { reviewers: [{ ...ME, vote: 0 }, { ...ANN, vote: 10 }, { ...TEAM, vote: 10 }, { ...BOB, vote: -10 }] }),
    pr(33, { createdBy: NAMESAKE, isDraft: true }),
    pr(34, { forkSource: { name: 'refs/heads/feature/x' } })
  ],
  done: Array.from({ length: 25 }, (_, i) => pr(i + 1, { status: 'completed', closedDate: '2026-01-03T00:00:00Z' })),
  elsewhere: pr(90, { createdBy: ME, repository: { name: 'far', project: { name: 'Other' } } })
}
const BLOBS = {
  old1: 'one\ntwo\n', new1: 'one\n2\n', gone1: 'bye\n', add1: 'hello\n', move1: 'a\nb\nc\nd\ne\nf\n', odd1: 'x\n', bin0: Buffer.from([0, 1, 2]), bin1: Buffer.from([0, 1, 3]), big1: Buffer.alloc(3 * 1024 * 1024, 97)
}
const CHANGES = [
  { changeType: 'edit', item: { path: '/src/a file.txt', objectId: 'new1', originalObjectId: 'old1' } },
  { changeType: 'delete', item: { objectId: 'gone1', originalObjectId: 'gone1' }, originalPath: '/gone.txt' },
  { changeType: 'add', item: { path: '/add.txt', objectId: 'add1' } },
  { changeType: 'rename', item: { path: '/new name.txt', objectId: 'move1', originalObjectId: 'move1' }, originalPath: '/old name.txt' },
  { changeType: 'add', item: { path: '/å "q".txt', objectId: 'odd1' } },
  { changeType: 'edit', item: { path: '/pic.bin', objectId: 'bin1', originalObjectId: 'bin0' } },
  { changeType: 'add', item: { path: '/big.txt', objectId: 'big1' } }
]
const THREADS = [
  { comments: [{ commentType: 'system', content: 'Bob joined as a reviewer', author: BOB, publishedDate: '2026-01-02T01:00:00Z' }] },
  { threadContext: { filePath: '/src/a file.txt', rightFileStart: { line: 2 } }, comments: [{ commentType: 'text', content: 'Why 2?', author: ANN, publishedDate: '2026-01-02T03:00:00Z' }, { commentType: 'text', isDeleted: true, content: 'oops', author: ANN }] },
  { isDeleted: true, comments: [{ commentType: 'text', content: 'deleted thread', author: ANN }] },
  { comments: [{ commentType: 'text', content: 'Looks fine', author: BOB, publishedDate: '2026-01-02T02:00:00Z' }] }
]
const server = http.createServer((rq, rs) => {
  const u = new URL(rq.url, 'http://x')
  const p = decodeURIComponent(u.pathname)
  const q = u.searchParams
  az.calls.push({ method: rq.method, path: p, raw: u.pathname, q })
  const send = (code, v) => (rs.writeHead(code, { 'Content-Type': 'application/json' }), rs.end(JSON.stringify(v)))
  // as the service does for a token it does not take: a redirect to the sign-in page, not a 401
  if (rq.headers.authorization !== `Bearer ${az.token}`) return rs.writeHead(302, { Location: '/_signin' }), rs.end()
  if (!q.get('api-version')) return send(400, { message: 'no api-version' })
  if (rq.method !== 'GET') return send(500, { message: 'must not be asked to change anything' })
  const list = (value) => send(200, { count: value.length, value })
  if (p === '/acme/_apis/connectionData') return send(200, { authenticatedUser: { id: ME.id, providerDisplayName: ME.displayName, properties: { Account: { $value: ME.uniqueName } } } })
  if (p === '/acme/_apis/git/pullrequests') return list(q.get('searchCriteria.creatorId') === ME.id ? [az.open[0], az.elsewhere] : q.get('searchCriteria.reviewerId') === ME.id ? [az.open[1]] : [])
  const R = '/acme/My Project/_apis/git/repositories/app'
  if (!p.startsWith(R)) return send(404, { message: 'no such repository' })
  const rest = p.slice(R.length)
  if (rest === '/pullrequests') {
    if (az.down) return send(500, { message: 'Internal boom' })
    if (q.get('searchCriteria.status') === 'completed') return list(az.done.slice(+q.get('$skip'), +q.get('$skip') + +q.get('$top')))
    const from = q.get('searchCriteria.sourceRefName')
    return list(from ? az.open.filter((x) => x.sourceRefName === from) : az.open)
  }
  if (/^\/pullRequests\/\d+$/.test(rest)) return send(200, { ...az.open.find((x) => rest.endsWith(x.pullRequestId)), description: 'The **whole** description' })
  if (rest.endsWith('/threads')) return list(THREADS)
  if (rest.endsWith('/commits')) return list([{ commitId: HEAD, comment: 'Do it\n\nbody', author: { name: 'Bob', date: '2026-01-02T00:00:00Z' } }])
  if (rest.endsWith('/iterations')) return list([{ id: 1, sourceRefCommit: { commitId: 'c'.repeat(40) }, commonRefCommit: { commitId: BASE } }, { id: 2, sourceRefCommit: { commitId: HEAD }, commonRefCommit: { commitId: BASE } }])
  if (rest.endsWith('/iterations/2/changes')) {
    const skip = +q.get('$skip')
    return send(200, skip ? { changeEntries: CHANGES.slice(4) } : { changeEntries: CHANGES.slice(0, 4), nextSkip: 4 })
  }
  const blob = rest.match(/^\/blobs\/(\w+)$/)?.[1]
  if (blob && q.get('$format') === 'octetStream') return rs.writeHead(200, { 'Content-Type': 'application/octet-stream' }), rs.end(BLOBS[blob])
  if (rest === '/items' && q.get('path') === '/src/a file.txt' && q.get('versionDescriptor.version') === HEAD) return rs.writeHead(200, { 'Content-Type': 'application/octet-stream' }), rs.end(BLOBS.new1)
  send(404, { message: 'not here: ' + rest })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))

// ---------- a repository whose remote is on Azure DevOps ----------
const root = mkdtempSync(path.join(tmpdir(), 'gitx-az-'))
const tokenFile = path.join(root, 'token')
const azLog = path.join(root, 'az.log')
const cliLog = path.join(root, 'cli.log')
writeFileSync(tokenFile, 'TESTTOKEN'), writeFileSync(azLog, ''), writeFileSync(cliLog, '')
const noCli = path.join(root, 'no-cli.mjs') // gh and glab: noted, never signed in
writeFileSync(noCli, `import fs from 'node:fs'\nfs.appendFileSync(${JSON.stringify(cliLog)}, process.argv.slice(2).join(' ') + '\\n')\nprocess.exit(1)\n`)
const cfg = path.join(root, 'global.gitconfig')
writeFileSync(cfg, '[user]\n\tname = T\n\temail = t@e2e.test\n[init]\n\tdefaultBranch = main\n[diff]\n\tnoprefix = true\n')
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GITX_NO_BROWSER: '1', GITX_API_BASE: `http://127.0.0.1:${server.address().port}`,
  GIT_CONTROL_ORCA_BIN: fileURLToPath(new URL('./fake-orca.mjs', import.meta.url)), GIT_CONTROL_AZ_BIN: fileURLToPath(new URL('./fake-az.mjs', import.meta.url)),
  GIT_CONTROL_GH_BIN: noCli, GIT_CONTROL_GLAB_BIN: noCli, FAKE_AZ_TOKEN: tokenFile, FAKE_AZ_LOG: azLog, FAKE_ORCA_HOSTS: '[]'
})
const repo = path.join(root, 'app')
const bare = path.join(root, 'origin.git')
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
execFileSync('git', ['init', '-q', '-b', 'main', repo])
writeFileSync(path.join(repo, 'a.txt'), 'a\n')
g('add', '.'), g('commit', '-qm', 'First'), g('remote', 'add', 'origin', bare), g('push', '-q', '-u', 'origin', 'main')
g('switch', '-qc', 'feature/x')
writeFileSync(path.join(repo, 'b.txt'), 'b\n')
g('add', '.'), g('commit', '-qm', 'Add b'), g('push', '-q', '-u', 'origin', 'feature/x')
g('remote', 'set-url', 'origin', 'https://acme@dev.azure.com/acme/My%20Project/_git/app')
const REPO = repo.replace(/\\/g, '/')
const PATH = 'acme/My Project/app'
const WEB = 'https://dev.azure.com/acme/My%20Project/_git/app'

const handlers = {}
handlers['test.sign'] = async (d) => ({ ...d, sig: await signTab(d) })
const { default: activate, signTab, parseRemote } = await import(pathToFileURL(path.join(PLUGIN, 'worker/main.mjs')).href)
activate({
  api: { major: 1, minor: 3 }, log() {},
  panels: { handle: (n, f) => (handlers[n] = f), post() {} },
  commands: { register: () => ({ dispose() {} }) },
  events: { on: () => ({ dispose() {} }) },
  host: { has: (m) => ['settings.get', 'settings.set', 'workspace.list'].includes(m), call: async (m) => (m === 'settings.get' ? { settings: {} } : m === 'workspace.list' ? { workspaces: [], truncated: false } : {}) }
})
const call = async (n, a) => {
  const out = await handlers[n](a)
  if (!out?.__parts) return out
  let text = out.part
  for (let index = 1; index < out.__parts.count; index++) text += (await handlers['answer.part']({ id: out.__parts.id, index })).part
  return JSON.parse(text)
}
const refused = (n, a) => call(n, a).then(() => null, (e) => e)
const prov = (r) => r.providers.find((x) => x.host === 'dev.azure.com')

let browser = null
try {
  // ---------- addresses ----------
  for (const [url, name] of [
    ['https://dev.azure.com/acme/My%20Project/_git/app', 'https'],
    ['https://acme@dev.azure.com/acme/My%20Project/_git/app', 'https with a user name'],
    ['git@ssh.dev.azure.com:v3/acme/My%20Project/app', 'ssh'],
    ['https://acme.visualstudio.com/My%20Project/_git/app', 'visualstudio.com'],
    ['https://acme.visualstudio.com/DefaultCollection/My%20Project/_git/app', 'visualstudio.com with a collection'],
    ['acme@vs-ssh.visualstudio.com:v3/acme/My%20Project/app', 'visualstudio.com over ssh']
  ]) {
    const w = parseRemote(url)
    same([w?.kind, w?.host, w?.path, w?.web, w?.protocol], ['azure', 'dev.azure.com', PATH, WEB, 'https'], `address: ${name}`)
  }
  same(parseRemote('https://dev.azure.com/acme/_git/app')?.path, 'acme/app/app', 'address without a project: named as the repository')
  for (const bad of ['https://dev.azure.com/acme', 'https://dev.azure.com/acme/p/_git/..%2Fx', 'https://dev.azure.com/acme/p/_git/%2E%2E', 'https://dev.azure.com/acme/%ZZ/_git/r']) same(parseRemote(bad), null, `not a repository address: ${bad}`)
  same([parseRemote('https://dev.azure.com.evil.test/acme/p/_git/r').kind, parseRemote('https://git.corp/acme/p/_git/r').kind], ['gitlab', 'gitlab'], 'only the hosted service counts as Azure DevOps')

  // ---------- the list ----------
  let r = await call('reviews.list', { repo: REPO, fresh: true })
  same([prov(r)?.provider, prov(r)?.cli, prov(r)?.signedIn], ['azure', 'az', true], 'signed in through the Azure CLI')
  same(r.errors, [], 'no errors')
  const by = (n) => r.items.find((x) => x.number === n && x.state === 'open')
  same(r.items.filter((x) => x.state === 'open').map((x) => x.number).sort(), [31, 32, 33, 34, 90], 'open ones of this repository, and mine elsewhere in the organization')
  same([by(31).repo, by(31).url, by(31).source, by(31).target], [PATH, `${WEB}/pullrequest/31`, 'feature/x', 'main'], 'item fields')
  ok(by(31).repo === r.repoPath, 'its repository is named as the panel names this one')
  same([by(31).roles.sort(), by(32).roles.sort(), by(33).roles, by(90).roles], [['mine', 'repo'], ['repo', 'review'], ['repo'], ['mine']], 'roles')
  ok(by(31).me === by(31).author && by(33).me !== by(33).author, 'someone with my name is not me', JSON.stringify([by(33).me, by(33).author]))
  same([by(32).approvedCount, by(32).myApproved, by(33).draft, by(32).ci], [1, false, true, null], "votes without the group's copy, draft, no CI claimed")
  const m1 = await call('reviews.moreMerged', { repo: REPO, page: 1 })
  const m2 = await call('reviews.moreMerged', { repo: REPO, page: 2 })
  same([m1.items.length, m1.moreMerged, m2.items.length, m2.moreMerged, m2.items[0].state], [20, true, 5, false, 'merged'], 'completed ones page by page')
  az.down = true
  r = await call('reviews.list', { repo: REPO, fresh: true })
  ok(r.errors.some((e) => e.includes(PATH) && /Internal boom/.test(e)) && r.items.some((x) => x.number === 90), 'a repository that fails: said, the rest still listed', JSON.stringify(r.errors))
  az.down = false

  // ---------- the branch row ----------
  const b = await call('mr.branch', { repo: REPO })
  same([b.eligible, b.kind, b.failed, b.items.map((x) => x.number).sort()], [true, 'azure', false, [31, 32, 33]], "the branch's pull requests, without a fork's")
  const web = await call('mr.create', { repo: REPO, target: 'main', web: true })
  same(web.url, `${WEB}/pullrequestcreate?sourceRef=feature%2Fx&targetRef=main`, 'Open link: the web form with both branches')

  // ---------- one pull request ----------
  const it = (await call('reviews.list', { repo: REPO, fresh: true })).items.find((x) => x.number === 32)
  const d = await call('reviews.detail', it)
  same([d.body, d.headSha, d.stats.files, d.source, d.target], ['The **whole** description', HEAD, 7, 'feature/x', 'main'], 'detail: whole description, newest push, every file')
  same(d.reviewers.map((x) => x.state), ['pending', 'approved', 'approved', 'changes'], 'detail: votes')
  same(d.approvals, { given: 1, required: null, names: ['Ann Reviewer'] }, "detail: a group's vote is not another approval")
  same(d.comments.map((c) => [c.body, c.file, c.line]), [['Looks fine', null, null], ['Why 2?', 'src/a file.txt', 2]], 'detail: comments in order, without system and deleted ones')
  same(d.commits.map((c) => [c.sha, c.subject]), [[HEAD, 'Do it']], 'detail: commits')
  same([d.canApprove, d.canUnapprove, d.merge.ready, d.merge.canAuto], [false, false, false, false], 'detail: nothing to approve or merge here')

  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('git-control-azure-')).length
  const x = await call('reviews.diff', it)
  const has = (s) => x.diff.includes(s)
  ok(has('--- a/src/a file.txt') && has('-two\n+2\n'), 'diff: an edit', x.diff)
  ok(has('deleted file mode') && has('--- a/gone.txt') && has('new file mode') && has('+++ b/add.txt'), 'diff: a deleted and an added file', x.diff)
  ok(has('rename from old name.txt\nrename to new name.txt'), 'diff: a rename', x.diff)
  ok(has('å \\"q\\".txt'), 'diff: an odd file name', x.diff)
  ok(has('Binary files a/pic.bin and b/pic.bin differ'), 'diff: a binary file', x.diff)
  same([x.cutFiles, x.cut, x.head], [['big.txt'], false, { sha: HEAD, repo: null, pinned: false }], 'diff: a file that is too large is named')
  ok(readdirSync(tmpdir()).filter((n) => n.startsWith('git-control-azure-')).length <= before, 'diff: the throwaway repository is removed')
  same((await call('reviews.fileText', { ...it, path: 'src/a file.txt', head: x.head })).text, 'one\n2\n', 'a whole file at the head commit')
  ok(/invalid/.test((await refused('reviews.fileText', { ...it, path: '../x', head: x.head }))?.message), 'a path outside the repository is refused')
  ok(/not an Azure DevOps pull request link/.test((await refused('reviews.detail', { ...it, url: 'https://evil.test/acme/p/_git/r/pullrequest/1' }))?.message), 'a link to another host is refused')

  // ---------- read only ----------
  for (const action of ['approve', 'unapprove', 'merge']) ok(/only reads/.test((await refused('reviews.act', { ...it, action }))?.message), `${action} is refused`)
  for (const action of ['changes', 'comment']) ok(/only reads/.test((await refused('reviews.act', { ...it, action, body: 'x' }))?.message), `${action} is refused`)
  ok(/only reads/.test((await refused('reviews.queue', { items: [it] }))?.message), 'the merge queue is refused')
  ok(/only reads/.test((await refused('reviews.lineComment', { item: it, path: 'a', line: 1, side: 'new', body: 'x' }))?.message), 'a line comment is refused')
  ok(await refused('mr.create', { repo: REPO, target: 'main', title: 'x' }), 'Create now is refused')
  ok(/not shown here yet/.test((await refused('git', { op: 'pipelines', repo: REPO, args: { all: true } }))?.message), 'Pipelines says it is not there yet')

  // ---------- sign-in ----------
  const asked = () => readFileSync(azLog, 'utf8').split('\n').filter((l) => l.includes('get-access-token')).length
  same(asked(), 1, 'the Azure CLI is asked for a token once')
  az.token = 'NEWTOKEN'
  r = await call('reviews.list', { repo: REPO, fresh: true })
  ok(prov(r)?.signedIn === false && /az login/.test(prov(r)?.problem || ''), 'a token that is not accepted: the Connect card says why', JSON.stringify([prov(r), r.errors]))
  writeFileSync(tokenFile, 'NEWTOKEN')
  r = await call('reviews.list', { repo: REPO, fresh: true })
  ok(prov(r)?.signedIn && r.items.length > 0, 'a new sign-in is picked up', JSON.stringify([prov(r), r.errors]))
  const login = (await call('reviews.setup', { host: 'dev.azure.com', step: 'az-login' })).command
  ok(/\baz(\.cmd)?"? login --allow-no-subscriptions$/.test(login), 'the sign-in step', login) // by its full path where az is installed
  writeFileSync(tokenFile, '')
  r = await call('reviews.list', { repo: REPO, fresh: true })
  same([prov(r)?.installed, prov(r)?.signedIn], [true, false], 'signed out: said so')
  await call('reviews.setup', { host: 'dev.azure.com', step: 'az-login' })
  g('config', 'gitcontrol.provider', 'azure'), g('remote', 'set-url', 'origin', 'https://git.corp/acme/p/_git/r')
  same((await call('mr.info', { repo: REPO, target: 'main' })).kind, 'gitlab', 'a host cannot be declared Azure DevOps by a setting (its token stays with the service)')
  g('config', '--unset', 'gitcontrol.provider'), g('remote', 'set-url', 'origin', WEB)

  // ---------- the panel ----------
  if (!existsSync(CHROME)) throw new Error(`no browser at ${CHROME}: set CHROME`)
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--window-size=1500,950'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1500, height: 950 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.exposeFunction('__orcaRequest', async (name, input) => handlers[name](input).then((out) => ({ out }), (e) => ({ error: e.message, code: e.code })))
  await page.evaluateOnNewDocument((repoPath) => {
    document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
    window.orca = Object.freeze({
      api: { major: 1, minor: 3 }, locale: 'en',
      plugin: {
        request: async (name, input) => {
          const r = await window.__orcaRequest(name, input ?? null)
          if (r.error) throw Object.assign(new Error(r.error), { code: r.code || 'action_failed' })
          return r.out
        }
      },
      document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: JSON.stringify((await window.__orcaRequest('test.sign', { repo: repoPath })).out) } }), onDidChange() {} },
      host: { has: () => false, call: async () => ({}) },
      on: () => ({ dispose() {} })
    })
  }, REPO)
  await page.setRequestInterception(true)
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
  page.on('request', (req) => {
    const u = new URL(req.url())
    const file = path.join(PLUGIN, 'panel', u.pathname.slice(1))
    if (u.hostname !== 'gitx.test' || !existsSync(file)) return req.respond({ status: 404, body: '' })
    req.respond({ status: 200, contentType: TYPES[path.extname(file)] || 'text/plain', body: readFileSync(file) })
  })
  const until = async (fn, label, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(120)) {
      const v = await fn().catch(() => null)
      if (v) return v
    }
    throw new Error(`timed out: ${label}`)
  }
  const click = (sel, text) => until(() => page.evaluate((sel, text) => { const el = [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(text) && !e.disabled); el?.click(); return !!el }, sel, text), `click "${text}" in ${sel}`)
  const textOf = (sel) => page.evaluate((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent).join('\n'), sel)
  const count = (sel) => page.evaluate((sel) => document.querySelectorAll(sel).length, sel)
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `azure-${name}.png`) })
  const step = async (name, fn) => {
    try {
      await fn()
    } catch (e) {
      ok(false, name, e.message)
      await shot('fail-' + name.replace(/\W+/g, '-').slice(0, 40)).catch(() => {})
    }
  }
  process.env.GITX_REVIEWS_POLL = '1'
  await page.goto('http://gitx.test/tab.html', { waitUntil: 'domcontentloaded' })
  await until(() => page.$$eval('.commit-row', (x) => x.length >= 2), 'graph rows')

  await step('UI: signed out', async () => {
    await click('.tab', 'MR / PR')
    await until(async () => (await textOf('.setup-card')).includes('dev.azure.com'), 'Connect card')
    const card = await textOf('.setup-card')
    ok(card.includes('Azure CLI (az)') && card.includes('Sign in') && !/glab|merge request/.test(card), 'UI: the Connect card asks for the Azure CLI, not glab', card)
    await shot('connect')
  })
  await step('UI: the list', async () => {
    writeFileSync(tokenFile, 'NEWTOKEN')
    await call('reviews.setup', { host: 'dev.azure.com', step: 'az-login' })
    await click('.setup-card button', 'Check again')
    await until(() => count('.review-row').then((n) => n > 0), 'rows')
    await page.evaluate(() => [...document.querySelectorAll('button, .chip')].find((e) => /^(Everyone|All open|Anyone)/.test(e.textContent))?.click())
    ok(!(await count('.setup-card')), 'UI: no Connect card once signed in')
    same([await count('.rv-approve'), await count('.rv-merge'), await count('.rv-check')], [0, 0, 0], 'UI: a row offers no approve, merge or selection')
    await shot('list')
  })
  await step('UI: a pull request', async () => {
    await page.evaluate(() => document.querySelector('.review-row').click())
    await until(async () => (await textOf('.mrd-side')).includes('Reviewers'), 'detail')
    const side = await textOf('.mrd-side')
    ok(!side.includes('Assignees'), 'UI: no assignees', side)
    ok(!(await count('.mrw-approve')) && (await textOf('.mrw-merge')).includes('only reads pull requests on Azure DevOps'), 'UI: says merging is for the web page', await textOf('.mrw-merge'))
    const bar = await textOf('.mrd-bar')
    ok(bar.includes('AI review') && !/Comment|Request changes|Approve/.test(bar) && !(await textOf('.mrw-merge')).includes('blocked'), 'UI: no comment or change request offered, and nothing called blocked', bar)
    await shot('detail')
    await page.evaluate(() => [...document.querySelectorAll('.mrd-tabs button, [role=tab]')].find((e) => /^Changes/.test(e.textContent.trim()))?.click())
    await until(async () => (await textOf('body')).includes('add.txt'), 'the changes')
    ok(!(await count('.commentable')), 'UI: lines of the diff take no comment')
    await shot('changes')
  })
  await step('UI: Create PR', async () => {
    az.open = az.open.filter((p) => p.pullRequestId === 34)
    await page.goto('http://gitx.test/tab.html', { waitUntil: 'domcontentloaded' })
    await click('.mr-create-btn', 'Create PR')
    await until(async () => (await textOf('.mr-dialog')).includes('Open link'), 'dialog')
    const dlg = await textOf('.mr-dialog')
    ok(dlg.includes('New pull request') && dlg.includes('opens Azure DevOps with both branches') && !/Create now|Set up & create|glab|Assignees|Title|Description/.test(dlg), 'UI: the dialog offers the web form only', dlg)
    await shot('create')
  })
  same(pageErrors, [], 'no page errors')

  ok(az.calls.every((c) => c.method === 'GET'), 'only GET ever arrived', JSON.stringify(az.calls.filter((c) => c.method !== 'GET')))
  ok(!/dev\.azure\.com.*api|api .*azure/.test(readFileSync(cliLog, 'utf8')), 'gh and glab were never asked about Azure DevOps', readFileSync(cliLog, 'utf8'))
} catch (e) {
  fails++
  console.log('CRASH', e.stack)
} finally {
  await browser?.close()
  server.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
console.log(`azure: ${fails ? fails + ' failed' : 'all passed'}`)
process.exit(fails ? 1 : 0)
