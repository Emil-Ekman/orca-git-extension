// Azure DevOps Services from start to end, against a fake dev.azure.com and a fake Azure CLI (no real account is
// used). First the worker on its own, then the real panel in headless Chrome. Every change is checked as it arrives:
// votes, comments, completing with the strategy the target branch allows, auto-complete, and never a bypassed policy.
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
  sourceRefName: 'refs/heads/feature/x', targetRefName: 'refs/heads/main', reviewers: [], mergeStatus: 'succeeded', lastMergeSourceCommit: { commitId: 'a'.repeat(40) }, repository: { id: 'repo-id', name: 'app', project: { id: 'proj-id', name: 'My Project' } }, ...o
})
const az = {
  calls: [],
  token: 'TESTTOKEN',
  policies: {}, // pull request → its policy evaluations
  contribute: true,
  failMerge: null, // why the merge fails after it was accepted
  polls: 0,
  onVote: null,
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
  { changeTrackingId: 11, changeType: 'edit', item: { path: '/src/a file.txt', objectId: 'new1', originalObjectId: 'old1' } },
  { changeTrackingId: 12, changeType: 'delete', item: { objectId: 'gone1', originalObjectId: 'gone1' }, originalPath: '/gone.txt' },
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
const STRATEGY = (settings) => ({ status: 'rejected', configuration: { isEnabled: true, isBlocking: true, type: { id: 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab', displayName: 'Require a merge strategy' }, settings } })
const BUILD = (status, o = {}) => ({ status, context: { buildId: 5, buildDefinitionName: 'CI' }, configuration: { isEnabled: true, isBlocking: true, type: { id: '0609b952-1397-4640-95ec-e00a01b2c241', displayName: 'Build' }, settings: {} }, ...o })
const REVIEWERS = (status) => ({ status, configuration: { isEnabled: true, isBlocking: true, type: { id: 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd', displayName: 'Minimum number of reviewers' }, settings: {} } })
const server = http.createServer(async (rq, rs) => {
  let text = ''
  for await (const d of rq) text += d
  const body = text ? JSON.parse(text) : null
  const u = new URL(rq.url, 'http://x')
  const p = decodeURIComponent(u.pathname)
  const q = u.searchParams
  az.calls.push({ method: rq.method, path: p, raw: u.pathname, q, body })
  const send = (code, v) => (rs.writeHead(code, { 'Content-Type': 'application/json' }), rs.end(JSON.stringify(v)))
  // as the service does for a token it does not take: a redirect to the sign-in page, not a 401
  if (rq.headers.authorization !== `Bearer ${az.token}`) return rs.writeHead(302, { Location: '/_signin' }), rs.end()
  if (!q.get('api-version')) return send(400, { message: 'no api-version' })
  const list = (value) => send(200, { count: value.length, value })
  if (p === '/acme/_apis/connectionData') return send(200, { authenticatedUser: { id: ME.id, providerDisplayName: ME.displayName, properties: { Account: { $value: ME.uniqueName } } } })
  if (p === '/acme/_apis/git/pullrequests') return list(q.get('searchCriteria.creatorId') === ME.id ? [az.open[0], az.elsewhere] : q.get('searchCriteria.reviewerId') === ME.id ? [az.open[1]] : [])
  if (p === '/acme/proj-id/_apis/policy/evaluations') {
    const id = q.get('artifactId').match(/^vstfs:\/\/\/CodeReview\/CodeReviewId\/proj-id\/(\d+)$/)?.[1]
    if (az.policies[id] === 'down') return send(500, { message: 'down' })
    return id ? list(az.policies[id] || []) : send(400, { message: 'bad artifact' })
  }
  if (p === '/acme/_apis/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/4') return q.get('tokens') === 'repoV2/proj-id/repo-id' ? list([az.contribute]) : send(400, { message: 'bad token' })
  const R = '/acme/My Project/_apis/git/repositories/app'
  if (!p.startsWith(R)) return send(404, { message: 'no such repository' })
  const rest = p.slice(R.length)
  if (rest === '/pullrequests') {
    if (az.down) return send(500, { message: 'Internal boom' })
    if (q.get('searchCriteria.status') === 'completed') return list(az.done.slice(+q.get('$skip'), +q.get('$skip') + +q.get('$top')))
    const from = q.get('searchCriteria.sourceRefName')
    return list(az.open.filter((x) => x.status === 'active' && (!from || x.sourceRefName === from)))
  }
  const one = az.open.find((x) => rest.startsWith(`/pullRequests/${x.pullRequestId}`))
  if (rq.method !== 'GET') {
    if (rq.method === 'PUT' && rest.endsWith(`/reviewers/${ME.id}`)) {
      one.reviewers = [...one.reviewers.filter((r) => r.id !== ME.id), { ...ME, vote: body.vote }]
      az.onVote?.(one, body.vote)
      return send(200, body)
    }
    if (rq.method === 'POST' && rest.endsWith('/threads')) return send(200, { id: 1 })
    if (rq.method === 'PATCH' && rest === `/pullRequests/${one?.pullRequestId}`) {
      if (body.status === 'completed') {
        const strategy = (az.policies[one.pullRequestId] || []).find((e) => /strategy/.test(e.configuration.type.displayName))
        if (strategy && body.completionOptions.mergeStrategy !== 'squash') return send(409, { message: 'TF401179: a policy refuses this strategy' })
        // as the service does: accepted at once, merged (or opened again with the reason) a little later
        Object.assign(one, { status: 'completed', mergeStatus: 'queued' })
        az.polls = 2
      } else Object.assign(one, { autoCompleteSetBy: body.autoCompleteSetBy })
      return send(200, one)
    }
    return send(405, { message: `must not be asked: ${rq.method} ${rest}` })
  }
  if (/^\/pullRequests\/\d+$/.test(rest)) {
    if (one.mergeStatus === 'queued' && one.status === 'completed' && --az.polls <= 0) Object.assign(one, az.failMerge ? { status: 'active', mergeStatus: 'failure', mergeFailureMessage: az.failMerge } : { mergeStatus: 'succeeded' })
    return send(200, { ...one, description: 'The **whole** description' })
  }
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
  GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GITX_NO_BROWSER: '1', GITX_QUEUE_POLL: '20', GITX_API_BASE: `http://127.0.0.1:${server.address().port}`,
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
  same([d.canApprove, d.myApproved, d.merge], [true, false, { ready: true, canAuto: false, autoSet: false, reason: null, ci: null, squash: false, removeSource: false }], 'detail: no policies: can be approved and merged')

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

  // ---------- votes and comments ----------
  const sent = () => az.calls.filter((c) => c.method !== 'GET')
  const act = async (item, action, o = {}) => ((az.calls.length = 0), await call('reviews.act', { ...item, action, ...o }), sent().map((c) => [c.method, c.path.split('/app')[1], c.body]))
  same(await act(it, 'approve'), [['PUT', '/pullRequests/32/reviewers/id-me', { id: 'id-me', vote: 10 }]], 'approve')
  same((await call('reviews.detail', it)).myApproved, true, 'approve: shown as mine')
  same(await act(it, 'unapprove'), [['PUT', '/pullRequests/32/reviewers/id-me', { id: 'id-me', vote: 0 }]], 'take the approval back')
  const thread = (content, status) => ['POST', '/pullRequests/32/threads', { comments: [{ parentCommentId: 0, content, commentType: 'text' }], status }]
  same(await act(it, 'comment', { body: 'Hm' }), [thread('Hm', 'active')], 'comment')
  same(await act(it, 'changes', { body: 'Fix' }), [thread('Fix', 'active'), ['PUT', '/pullRequests/32/reviewers/id-me', { id: 'id-me', vote: -5 }]], 'request changes: a comment and "Wait for author"')
  same((await act(it, 'approve', { body: 'Nice' }))[0], thread('Nice', 'closed'), "an approval's comment does not hold up the merge")
  az.calls.length = 0
  await call('reviews.lineComment', { item: it, path: 'src/a file.txt', line: 2, side: 'new', body: 'Here', headSha: HEAD })
  await call('reviews.lineComment', { item: it, path: 'gone.txt', line: 1, side: 'old', body: 'There', headSha: HEAD })
  const at = (line) => ({ line, offset: 1 })
  same(sent().map((c) => [c.body.threadContext, c.body.pullRequestThreadContext]), [
    [{ filePath: '/src/a file.txt', rightFileStart: at(2), rightFileEnd: at(2) }, { changeTrackingId: 11, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } }],
    [{ filePath: '/gone.txt', leftFileStart: at(1), leftFileEnd: at(1) }, { changeTrackingId: 12, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } }]
  ], 'line comments on the new and the old side')
  az.calls.length = 0
  ok(/New commits arrived/.test((await refused('reviews.lineComment', { item: it, path: 'add.txt', line: 1, side: 'new', body: 'x', headSha: BASE }))?.message) && !sent().length, 'a line comment on an older push is not sent')

  // ---------- policies ----------
  const P32 = az.open.find((x) => x.pullRequestId === 32)
  const mergeOf = async (policies, o = {}) => {
    az.policies[32] = policies
    const keep = { ...P32 }
    Object.assign(P32, o)
    const m = (await call('reviews.detail', it)).merge
    for (const k of Object.keys(P32)) if (!(k in keep)) delete P32[k]
    Object.assign(P32, keep)
    return m
  }
  let m = await mergeOf([STRATEGY({ allowSquash: true }), BUILD('approved'), REVIEWERS('approved')])
  same([m.ready, m.squash, m.ci], [true, true, 'passed'], 'a squash-only branch: ready, squash picked')
  m = await mergeOf([REVIEWERS('queued'), BUILD('running')])
  same([m.ready, m.canAuto, m.ci, m.reason], [false, true, 'running', 'Waiting for: Minimum number of reviewers, CI'], 'policies not met yet: named, auto-complete offered')
  m = await mergeOf([BUILD('queued', { context: null, configuration: { ...BUILD('queued').configuration, isBlocking: false } })])
  same([m.ready, m.ci], [true, null], 'an optional build nobody started is neither running nor in the way')
  m = await mergeOf([], { mergeStatus: 'conflicts' })
  same([m.ready, m.canAuto, /conflicts/.test(m.reason)], [false, false, true], 'conflicts')
  m = await mergeOf('down')
  same([m.ready, m.canAuto, /could not be read/.test(m.reason)], [false, false, true], 'policies that cannot be read: not called ready')
  m = await mergeOf([], { isDraft: true })
  same([m.ready, /draft/.test(m.reason)], [false, true], 'a draft')
  m = await mergeOf([REVIEWERS('queued')], { autoCompleteSetBy: ME })
  same([m.autoSet, m.ready], [true, false], 'auto-complete already set')
  az.policies[32] = [BUILD('rejected')]
  r = await call('reviews.list', { repo: REPO, fresh: true })
  same([r.items.find((x) => x.number === 32).ci, r.items.find((x) => x.number === 32).canMerge], ['failed', true], 'the list shows the build and that I may merge')

  // ---------- merging ----------
  const reset = (o = {}) => { for (const k of ['autoCompleteSetBy', 'completionOptions', 'mergeFailureMessage']) delete P32[k]; Object.assign(P32, { status: 'active', mergeStatus: 'succeeded' }, o) }
  const patch = (o) => ['PATCH', '/pullRequests/32', o]
  az.policies[32] = [STRATEGY({ allowSquash: true })]
  reset({ completionOptions: { mergeCommitMessage: 'Kept', transitionWorkItems: true, bypassPolicy: true, bypassReason: 'no', deleteSourceBranch: true } })
  same(await act(it, 'merge', { options: { squash: false, removeSource: false } }), [patch({ status: 'completed', lastMergeSourceCommit: { commitId: HEAD }, completionOptions: { mergeCommitMessage: 'Kept', transitionWorkItems: true, mergeStrategy: 'squash', deleteSourceBranch: false, bypassPolicy: false } })], 'merge: the strategy the branch allows, the choices kept, a saved bypass dropped')
  same(P32.mergeStatus, 'succeeded', 'merge: followed until it is done')
  az.policies[32] = []
  reset()
  same((await act(it, 'merge', { options: { squash: false, removeSource: true } }))[0][2].completionOptions, { mergeStrategy: 'noFastForward', deleteSourceBranch: true, bypassPolicy: false }, 'merge: a merge commit, deleting the branch')
  reset()
  az.failMerge = 'Conflict in a.txt'
  ok(/Conflict in a\.txt/.test((await refused('reviews.act', { ...it, action: 'merge', options: {} }))?.message), 'a merge that fails afterwards: the reason')
  az.failMerge = null
  az.policies[32] = [STRATEGY({ allowNoFastForward: true })]
  reset()
  az.calls.length = 0
  ok(/does not allow a squash merge/.test((await refused('reviews.act', { ...it, action: 'merge', options: { squash: true } }))?.message) && !sent().length, 'squash where it is not allowed: said, nothing sent')
  az.policies[32] = [REVIEWERS('queued')]
  same(await act(it, 'merge', { options: { squash: true, removeSource: true, auto: true } }), [patch({ autoCompleteSetBy: { id: 'id-me' }, completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: true, bypassPolicy: false } })], 'auto-complete: set, not completed')
  const queue = async (item, approve) => {
    az.calls.length = 0
    await call('reviews.queue', { approve, items: [{ ...item, wantApprove: approve }] })
    for (let i = 0; i < 200; i++, await sleep(25)) {
      const j = (await call('reviews.queueState')).jobs.find((x) => x.url === item.url)
      if (['merged', 'failed', 'auto'].includes(j?.state)) return [j.state, j.error]
    }
  }
  reset()
  az.onVote = (_, vote) => vote === 10 && setTimeout(() => (az.policies[32] = [REVIEWERS('approved')]), 40)
  same(await queue(it, true), ['merged', null], 'Approve & merge: waits for the vote to count, then merges')
  same(sent().map((c) => c.method), ['PUT', 'PATCH'], 'Approve & merge: one vote, one merge, no auto-complete')
  az.onVote = null
  az.policies[33] = [REVIEWERS('queued')]
  const P33 = az.open.find((x) => x.pullRequestId === 33)
  P33.isDraft = false
  same(await queue(r.items.find((x) => x.number === 33), false), ['auto', null], 'Merge with a review missing: left to auto-complete')
  P33.isDraft = true
  delete P33.autoCompleteSetBy
  az.policies = {}
  reset()
  P32.reviewers = P32.reviewers.map((x) => (x.id === ME.id ? { ...x, vote: 0 } : x))
  az.calls.length = 0
  ok(await refused('mr.create', { repo: REPO, target: 'main', title: 'x' }), 'Create now is refused')
  same(sent(), [], 'nothing was sent for it')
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
    same([(await count('.rv-approve')) > 0, (await count('.rv-merge')) > 0, (await count('.rv-check')) > 1], [true, true, true], 'UI: a row offers approve, merge and selection')
    await shot('list')
  })
  await step('UI: a pull request', async () => {
    await page.evaluate(() => document.querySelector('.review-row').click())
    await until(async () => (await textOf('.mrd-side')).includes('Reviewers'), 'detail')
    const side = await textOf('.mrd-side')
    ok(!side.includes('Assignees'), 'UI: no assignees', side)
    ok((await textOf('.mrw-merge')).includes('Ready to merge'), 'UI: ready to merge', await textOf('.mrw-merge'))
    const bar = await textOf('.mrd-bar')
    ok(bar.includes('Comment') && bar.includes('Request changes'), 'UI: comment and request changes offered', bar)
    az.calls.length = 0
    await click('.mrw-approve', 'Approve')
    await until(async () => (await count('.mrw-revoke')) > 0, 'approved')
    same(az.calls.filter((c) => c.method !== 'GET').map((c) => c.body), [{ id: 'id-me', vote: 10 }], 'UI: Approve casts the vote')
    az.policies[32] = [REVIEWERS('queued')]
    await click('.mrd-refresh', 'Refresh')
    await until(async () => (await textOf('.mrw-merge')).includes('Set auto-complete'), 'auto-complete offered')
    ok((await textOf('.mrw-merge')).includes('Waiting for: Minimum number of reviewers'), 'UI: says what it waits for', await textOf('.mrw-merge'))
    await shot('detail')
    await page.evaluate(() => [...document.querySelectorAll('.mrd-tabs button, [role=tab]')].find((e) => /^Changes/.test(e.textContent.trim()))?.click())
    await until(async () => (await textOf('body')).includes('add.txt'), 'the changes')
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
