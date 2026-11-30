import net from 'node:net'
import tls from 'node:tls'
import { pathToFileURL } from 'node:url'

export const MIN_DAYS = 10
export const TARGETS = [
  { host: 'usesesame.app', port: 443 },
  { host: 'www.usesesame.app', port: 443 },
  { host: 'api.usesesame.app', port: 443 },
  { host: 'account.usesesame.app', port: 443 },
  { host: 'mail.usesesame.app', port: 587, starttls: 'smtp' },
]

export function daysLeft(validTo, now) {
  const end = Date.parse(validTo)
  if (!Number.isFinite(end)) throw new Error(`the certificate end date ${validTo} cannot be read`)
  return (end - now) / 86400000
}

function readReply(socket, timeout) {
  return new Promise((resolveReply, rejectReply) => {
    let buffer = ''
    const done = (error, value) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      if (error) rejectReply(error)
      else resolveReply(value)
    }
    const onData = (chunk) => {
      buffer += chunk.toString('latin1')
      if (buffer.length > 16384) return done(new Error('the SMTP reply was too long'))
      const lines = buffer.split('\r\n')
      for (const line of lines.slice(0, -1)) {
        if (/^\d{3} /.test(line)) return done(null, { code: Number(line.slice(0, 3)), text: buffer })
        if (!/^\d{3}-/.test(line)) return done(new Error('the server did not answer in SMTP'))
      }
    }
    const onError = (error) => done(error)
    const onClose = () => done(new Error('the SMTP connection closed early'))
    const timer = setTimeout(() => done(new Error('the SMTP server did not answer in time')), timeout)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

async function smtpStartTLS(target, timeout) {
  const socket = net.connect({ host: target.host, port: target.port })
  socket.setTimeout(timeout, () => socket.destroy(new Error('the SMTP connection timed out')))
  try {
    const banner = await readReply(socket, timeout)
    if (banner.code !== 220) throw new Error(`the SMTP banner was ${banner.code}`)
    socket.write('EHLO certificate-check.invalid\r\n')
    const hello = await readReply(socket, timeout)
    if (hello.code !== 250 || !/^250[ -]STARTTLS\b/im.test(hello.text)) throw new Error('the SMTP server does not offer STARTTLS')
    socket.write('STARTTLS\r\n')
    const ready = await readReply(socket, timeout)
    if (ready.code !== 220) throw new Error(`STARTTLS was answered with ${ready.code}`)
    socket.setTimeout(0)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function certificateFor(target, { timeout = 15000, ca } = {}) {
  const plain = target.starttls === 'smtp' ? await smtpStartTLS(target, timeout) : undefined
  return new Promise((resolveCertificate, rejectCertificate) => {
    const options = { host: target.host, port: target.port, servername: target.host, rejectUnauthorized: true, timeout }
    if (plain) options.socket = plain
    if (ca) options.ca = ca
    const socket = tls.connect(options, () => {
      const certificate = socket.getPeerCertificate()
      socket.end()
      if (!certificate?.valid_to) return rejectCertificate(new Error('the server sent no certificate'))
      resolveCertificate({ validTo: certificate.valid_to, issuer: certificate.issuer?.CN ?? '' })
    })
    socket.setTimeout(timeout, () => socket.destroy(new Error('the TLS handshake timed out')))
    socket.on('error', (error) => {
      plain?.destroy()
      rejectCertificate(error)
    })
  })
}

export function verdict(results, now, minDays = MIN_DAYS) {
  const lines = []
  let ok = true
  for (const result of results) {
    const label = `${result.target.host}:${result.target.port}`
    if (result.error) {
      ok = false
      lines.push(`${label} failed: ${result.error}`)
      continue
    }
    const days = daysLeft(result.validTo, now)
    if (days < minDays) ok = false
    lines.push(`${label} ${days < minDays ? 'expires soon' : 'is fine'}: ${days.toFixed(1)} days left, until ${new Date(Date.parse(result.validTo)).toISOString()}`)
  }
  return { ok, lines }
}

async function main() {
  const results = []
  for (const target of TARGETS) {
    try {
      results.push({ target, ...(await certificateFor(target)) })
    } catch (error) {
      results.push({ target, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const outcome = verdict(results, Date.now())
  for (const line of outcome.lines) process.stdout.write(`${line}\n`)
  if (!outcome.ok) {
    process.stderr.write(`A certificate is missing, invalid or has fewer than ${MIN_DAYS} days left.\n`)
    process.exitCode = 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`)
    process.exitCode = 1
  })
}
