import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import test from 'node:test'
import { MIN_DAYS, TARGETS, certificateFor, daysLeft, verdict } from './check.mjs'

const NOW = Date.UTC(2026, 11, 1, 6, 41, 0)

async function withCertificate(days, run) {
  assert.equal(spawnSync('openssl', ['version'], { stdio: 'ignore' }).status, 0, 'openssl is required for this test')
  const dir = await mkdtemp(join(tmpdir(), 'sesame-certificate-check-'))
  try {
    const cert = join(dir, 'cert.pem')
    const key = join(dir, 'key.pem')
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', String(days), '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    return await run({ cert: await readFile(cert), key: await readFile(key) })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function listen(server) {
  return new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(server.address().port)))
}

function close(server) {
  return new Promise((resolveClose) => server.close(resolveClose))
}

function fakeSmtp({ cert, key }, { offerStartTLS = true, banner = '220 mail.example.test ESMTP fictional' } = {}) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.write(`${banner}\r\n`)
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk.toString('latin1')
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n')
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (/^EHLO /i.test(line)) socket.write(`250-mail.example.test\r\n${offerStartTLS ? '250-STARTTLS\r\n' : ''}250 SIZE 1000000\r\n`)
        else if (/^STARTTLS$/i.test(line)) {
          socket.off('data', onData)
          socket.write('220 ready\r\n', () => {
            const secure = new tls.TLSSocket(socket, { isServer: true, cert, key })
            secure.on('error', () => {})
          })
        } else socket.write('502 unknown\r\n')
      }
    }
    socket.on('data', onData)
  })
  server.closeAll = () => { for (const socket of sockets) socket.destroy() }
  return server
}

test('the targets are the public hosts and the mail relay with STARTTLS', () => {
  assert.deepEqual(TARGETS.map((target) => `${target.host}:${target.port}${target.starttls ? ` ${target.starttls}` : ''}`), [
    'usesesame.app:443', 'www.usesesame.app:443', 'api.usesesame.app:443', 'account.usesesame.app:443', 'mail.usesesame.app:587 smtp',
  ])
  assert.equal(MIN_DAYS, 10)
})

test('days left are counted from the certificate end date', () => {
  assert.equal(daysLeft('Dec 11 06:41:00 2026 GMT', NOW), 10)
  assert.ok(daysLeft('Nov 30 06:41:00 2026 GMT', NOW) < 0)
  assert.throws(() => daysLeft('soon', NOW), /cannot be read/)
})

test('the verdict fails on an error, an expired certificate or one near its end', () => {
  const target = { host: 'example.test', port: 443 }
  assert.equal(verdict([{ target, validTo: 'Jan 15 07:23:20 2027 GMT' }], NOW).ok, true)
  assert.equal(verdict([{ target, validTo: 'Dec 11 06:41:00 2026 GMT' }], NOW).ok, true)
  assert.equal(verdict([{ target, validTo: 'Dec 11 06:40:00 2026 GMT' }], NOW).ok, false)
  assert.equal(verdict([{ target, validTo: 'Nov 20 00:00:00 2026 GMT' }], NOW).ok, false)
  const failed = verdict([{ target, validTo: 'Jan 15 07:23:20 2027 GMT' }, { target, error: 'certificate has expired' }], NOW)
  assert.equal(failed.ok, false)
  assert.match(failed.lines[1], /example\.test:443 failed: certificate has expired/)
  assert.match(verdict([{ target, validTo: 'Dec 5 06:41:00 2026 GMT' }], NOW).lines[0], /expires soon: 4\.0 days left/)
})

test('a direct TLS server gives its end date, and an untrusted one is refused', { timeout: 30000 }, async () => {
  await withCertificate(30, async (pair) => {
    const server = tls.createServer(pair, (socket) => socket.end())
    const port = await listen(server)
    try {
      const target = { host: 'localhost', port }
      const result = await certificateFor(target, { ca: pair.cert })
      assert.ok(Math.round(daysLeft(result.validTo, Date.now())) === 30, result.validTo)
      await assert.rejects(() => certificateFor(target), /self.signed|unable to verify|certificate/i)
    } finally {
      await close(server)
    }
  })
})

test('the mail relay is read after STARTTLS, and a relay without STARTTLS fails', { timeout: 30000 }, async () => {
  await withCertificate(12, async (pair) => {
    const server = fakeSmtp(pair)
    const port = await listen(server)
    try {
      const result = await certificateFor({ host: 'localhost', port, starttls: 'smtp' }, { ca: pair.cert })
      assert.ok(Math.round(daysLeft(result.validTo, Date.now())) === 12, result.validTo)
    } finally {
      server.closeAll()
      await close(server)
    }
    const plain = fakeSmtp(pair, { offerStartTLS: false })
    const plainPort = await listen(plain)
    try {
      await assert.rejects(() => certificateFor({ host: 'localhost', port: plainPort, starttls: 'smtp' }, { ca: pair.cert }), /does not offer STARTTLS/)
    } finally {
      plain.closeAll()
      await close(plain)
    }
    const refusing = fakeSmtp(pair, { banner: '554 no service' })
    const refusingPort = await listen(refusing)
    try {
      await assert.rejects(() => certificateFor({ host: 'localhost', port: refusingPort, starttls: 'smtp' }, { ca: pair.cert }), /SMTP banner was 554/)
    } finally {
      refusing.closeAll()
      await close(refusing)
    }
  })
})

test('the workflow runs daily with no secrets and no write access', async () => {
  const workflow = await readFile(new URL('../.github/workflows/certificate-expiry.yml', import.meta.url), 'utf8')
  assert.match(workflow, /^ {4}- cron: "41 6 \* \* \*"$/m)
  assert.match(workflow, /^permissions:\n {2}contents: read$/m)
  assert.match(workflow, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/)
  assert.match(workflow, /persist-credentials: false/)
  assert.doesNotMatch(workflow, /secrets\.|pull_request/)
})
