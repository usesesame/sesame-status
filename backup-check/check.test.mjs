import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkFreshness, completeStamps, listConfig, readSettings, runCurl, stampTime, utcDay } from './check.mjs'

const KEY_ID = 'TESTREADKEY000000001'
const SECRET = 'fictionalReadSecret/for+tests=only00000'
const REGION = 'eu-test-1'
const NOW = Date.UTC(2026, 11, 1, 7, 17, 0)

const env = (overrides = {}) => ({
  BACKUP_CHECK_URL: 'https://s3.example.test/sesame-backups/production',
  BACKUP_CHECK_REGION: REGION,
  BACKUP_CHECK_ACCESS_KEY_ID: KEY_ID,
  BACKUP_CHECK_SECRET_ACCESS_KEY: SECRET,
  ...overrides,
})

function listing(keys) {
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>sesame-backups</Name>${keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>`
}

const pair = (stamp, prefix = 'production/') => [`${prefix}sesame-${stamp}.sql.gz.age`, `${prefix}sesame-${stamp}.env.age`]

async function withDirectory(run) {
  const dir = await mkdtemp(join(tmpdir(), 'sesame-backup-check-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('the settings name the bucket, the folder and a read key', () => {
  assert.deepEqual(readSettings(env()), {
    origin: 'https://s3.example.test',
    bucket: 'sesame-backups',
    prefix: 'production/',
    region: REGION,
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
  })
  assert.equal(readSettings(env({ BACKUP_CHECK_URL: 'https://s3.example.test/sesame-backups/' })).prefix, '')
  for (const url of ['', 'http://s3.example.test/b', 'https://s3.example.test/', 'https://u:p@s3.example.test/b', 'https://s3.example.test/b?x=1', 'https://s3.example.test/b/../c', 'https://S3.example.test/b', 'https://s3.example.test/b"\nurl = "https://evil.test']) {
    assert.throws(() => readSettings(env({ BACKUP_CHECK_URL: url })), /BACKUP_CHECK_URL/, url)
  }
  for (const [name, value] of [['BACKUP_CHECK_REGION', 'eu"x'], ['BACKUP_CHECK_ACCESS_KEY_ID', 'KEY"000000'], ['BACKUP_CHECK_SECRET_ACCESS_KEY', 'secret0000000000"\n'], ['BACKUP_CHECK_SECRET_ACCESS_KEY', '']]) {
    assert.throws(() => readSettings(env({ [name]: value })), new RegExp(name), name)
  }
})

test('only a dump with its env copy counts as a complete backup', () => {
  const xml = listing([
    ...pair('20261130T033012Z'),
    'production/sesame-20261201T033005Z.sql.gz.age',
    'production/sesame-20261201T033005Z.sql.gz.age.uploaded',
    'staging/sesame-20261201T040000Z.sql.gz.age',
    'staging/sesame-20261201T040000Z.env.age',
    'productio2/sesame-20261201T050000Z.sql.gz.age',
    'production/sesame-20261201T050000Z.env.age',
    'production/sesame-0.6.0-20261121-104327.sql.gz.age',
  ])
  assert.deepEqual(completeStamps(xml, 'production/'), ['20261130T033012Z'])
  assert.throws(() => completeStamps('<Error><Code>AccessDenied</Code></Error>', 'production/'), /object listing/)
})

test('a backup up to 26 hours old passes and an older or missing one fails', async () => {
  const settings = readSettings(env())
  const days = []
  const run = (keys) => checkFreshness({ settings, now: NOW, list: async (config) => { days.push(config.match(/prefix=([^"]*)"/)[1]); return listing(keys) } })
  const fresh = await run(pair('20261201T033005Z'))
  assert.equal(fresh.ok, true)
  assert.equal(fresh.newest, '20261201T033005Z')
  assert.deepEqual(days, ['production%2Fsesame-20261130', 'production%2Fsesame-20261201'])
  assert.equal((await run(pair('20261130T051800Z'))).ok, true)
  const late = await run(pair('20261130T051600Z'))
  assert.equal(late.ok, false)
  assert.ok(late.ageHours > 26)
  assert.deepEqual(await run([]), { ok: false, newest: null, ageHours: null })
  assert.equal((await run(['production/sesame-20261201T033005Z.sql.gz.age'])).ok, false)
  assert.equal((await run(pair('20261201T093000Z'))).ok, false)
  await assert.rejects(() => checkFreshness({ settings, now: NOW, list: async () => { throw new Error('curl exited with status 22') } }), /status 22/)
})

test('the stamp and the UTC day are read exactly', () => {
  assert.equal(stampTime('20261201T033005Z'), Date.UTC(2026, 11, 1, 3, 30, 5))
  assert.throws(() => stampTime('20261201T0330Z'), /UTC/)
  assert.equal(utcDay(NOW), '20261201')
  assert.throws(() => listConfig(readSettings(env()), '2026-12-01'), /eight digits/)
})

test('curl gets the read key on stdin and never on its command line', async () => {
  await withDirectory(async (dir) => {
    const bin = join(dir, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\nprintf '<ListBucketResult></ListBucketResult>'\n`)
    await chmod(join(bin, 'curl'), 0o755)
    const config = listConfig(readSettings(env()), '20261201')
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      assert.equal(await runCurl(config), '<ListBucketResult></ListBucketResult>')
    } finally {
      process.env.PATH = path
    }
    assert.equal(await readFile(join(dir, 'argv'), 'utf8'), '--disable\n--config\n-\n')
    assert.equal(await readFile(join(dir, 'stdin'), 'utf8'), config)
    assert.match(config, /^proto = "=https"$/m)
    assert.match(config, /^fail$/m)
    assert.match(config, /^header = "x-amz-content-sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"$/m)
  })
})

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const hmac = (key, text) => createHmac('sha256', key).update(text).digest()

function verifySignatureV4(request, body, { keyId, secret, region }) {
  const match = String(request.headers.authorization ?? '').match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/)
  if (!match) return 'no signature'
  const [, credentialKey, date, credentialRegion, signedHeaders, signature] = match
  if (credentialKey !== keyId || credentialRegion !== region) return 'wrong credential scope'
  const signed = signedHeaders.split(';')
  if (!signed.includes('host') || !signed.includes('x-amz-content-sha256') || !signed.includes('x-amz-date')) return 'missing signed headers'
  if (request.headers['x-amz-content-sha256'] !== sha256(body)) return 'body does not match the signed hash'
  const [path, query = ''] = request.url.split('?')
  const canonicalQuery = query === '' ? '' : query.split('&').map((part) => (part.includes('=') ? part : `${part}=`)).sort().join('&')
  const canonicalHeaders = signed.map((name) => `${name}:${String(request.headers[name]).trim().replace(/\s+/g, ' ')}\n`).join('')
  const canonicalRequest = [request.method, path, canonicalQuery, canonicalHeaders, signedHeaders, request.headers['x-amz-content-sha256']].join('\n')
  const scope = `${date}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', request.headers['x-amz-date'], scope, sha256(canonicalRequest)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), 's3'), 'aws4_request')
  return hmac(key, stringToSign).toString('hex') === signature ? null : 'signature mismatch'
}

test('a real curl listing verifies as SigV4 and reaches the right folder', { timeout: 60000 }, async () => {
  assert.equal(spawnSync('openssl', ['version'], { stdio: 'ignore' }).status, 0, 'openssl is required for this test')
  await withDirectory(async (dir) => {
    const certificate = join(dir, 'cert.pem')
    const privateKey = join(dir, 'key.pem')
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', privateKey, '-out', certificate], { encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    const received = []
    let secret = SECRET
    const server = createServer({ cert: await readFile(certificate), key: await readFile(privateKey) }, async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const problem = verifySignatureV4(request, Buffer.concat(chunks), { keyId: KEY_ID, secret, region: REGION })
      received.push({ method: request.method, url: request.url, problem })
      response.statusCode = problem ? 403 : 200
      response.end(problem ? '<Error><Code>SignatureDoesNotMatch</Code></Error>' : listing(pair('20261201T033005Z')))
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const settings = readSettings(env({ BACKUP_CHECK_URL: `https://127.0.0.1:${server.address().port}/sesame-backups/production` }))
      const list = (config) => runCurl(config, ['--cacert', certificate])
      const result = await checkFreshness({ settings, now: NOW, list })
      assert.equal(result.ok, true)
      assert.deepEqual(received.map((entry) => [entry.method, entry.url, entry.problem]), [
        ['GET', '/sesame-backups?list-type=2&prefix=production%2Fsesame-20261130', null],
        ['GET', '/sesame-backups?list-type=2&prefix=production%2Fsesame-20261201', null],
      ])
      secret = 'aDifferentFictionalSecret0000000'
      await assert.rejects(() => checkFreshness({ settings, now: NOW, list }), /status 22/)
      assert.equal(received.at(-1).problem, 'signature mismatch')
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose))
    }
  })
})

test('the workflow runs daily, reads secrets only in the check step and is off until enabled', async () => {
  const workflow = await readFile(new URL('../.github/workflows/backup-freshness.yml', import.meta.url), 'utf8')
  assert.match(workflow, /^ {4}- cron: "17 7 \* \* \*"$/m)
  assert.match(workflow, /^permissions:\n {2}contents: read$/m)
  assert.match(workflow, /^ {4}if: \$\{\{ vars\.BACKUP_CHECK_ENABLED == 'true' \}\}$/m)
  assert.match(workflow, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/)
  assert.match(workflow, /persist-credentials: false/)
  assert.equal((workflow.match(/secrets\./g) ?? []).length, 2)
  assert.doesNotMatch(workflow, /pull_request/)
})
