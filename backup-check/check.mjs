import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const MAX_AGE_HOURS = 26
export const MIN_RETENTION_DAYS = 89
export const BACKUP_SUFFIXES = ['.sql.gz.age', '.env.age']
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const BUCKET_URL_CHARACTERS = /^[A-Za-z0-9._~:/-]+$/
const REGION = /^[a-z0-9-]{1,64}$/
const ACCESS_KEY_ID = /^[A-Za-z0-9]{8,128}$/
const SECRET_ACCESS_KEY = /^[A-Za-z0-9/+=_-]{16,256}$/
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/

export function readSettings(env) {
  const value = (name) => String(env[name] ?? '').trim()
  const url = value('BACKUP_CHECK_URL')
  const region = value('BACKUP_CHECK_REGION')
  const accessKeyId = value('BACKUP_CHECK_ACCESS_KEY_ID')
  const secretAccessKey = value('BACKUP_CHECK_SECRET_ACCESS_KEY')
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('BACKUP_CHECK_URL must be the https address of the backup folder in the bucket.')
  }
  const path = url.startsWith(parsed.origin) ? url.slice(parsed.origin.length) : null
  if (!BUCKET_URL_CHARACTERS.test(url) || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || path === null || path.includes(':') || path.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error('BACKUP_CHECK_URL must be a plain https address with a lowercase host, no query and no dot segments.')
  }
  const segments = path.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) throw new Error('BACKUP_CHECK_URL must name the bucket in its path.')
  if (!REGION.test(region)) throw new Error('BACKUP_CHECK_REGION must use lowercase letters, digits and hyphens.')
  if (!ACCESS_KEY_ID.test(accessKeyId)) throw new Error('BACKUP_CHECK_ACCESS_KEY_ID must be 8 to 128 letters and digits.')
  if (!SECRET_ACCESS_KEY.test(secretAccessKey)) throw new Error('BACKUP_CHECK_SECRET_ACCESS_KEY must be 16 to 256 characters of letters, digits and / + = _ -.')
  const [bucket, ...rest] = segments
  return { origin: parsed.origin, bucket, prefix: rest.length > 0 ? `${rest.join('/')}/` : '', region, accessKeyId, secretAccessKey }
}

export function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10).replaceAll('-', '')
}

export function listConfig(settings, day) {
  if (!/^\d{8}$/.test(day)) throw new Error('The day must be eight digits.')
  const prefix = encodeURIComponent(`${settings.prefix}sesame-${day}`)
  return curlConfig(settings, `${settings.origin}/${settings.bucket}?list-type=2&prefix=${prefix}`)
}

export function backupKey(settings, stamp, suffix) {
  if (!STAMP.test(stamp)) throw new Error('The backup name does not carry a UTC time.')
  if (!BACKUP_SUFFIXES.includes(suffix)) throw new Error('The backup suffix is not one the check knows.')
  return `${settings.prefix}sesame-${stamp}${suffix}`
}

export function retentionConfig(settings, stamp, suffix) {
  return curlConfig(settings, `${settings.origin}/${settings.bucket}/${backupKey(settings, stamp, suffix)}?retention`)
}

function curlConfig(settings, url) {
  return [
    `url = "${url}"`,
    `user = "${settings.accessKeyId}:${settings.secretAccessKey}"`,
    `aws-sigv4 = "aws:amz:${settings.region}:s3"`,
    `header = "x-amz-content-sha256: ${EMPTY_SHA256}"`,
    'proto = "=https"',
    'tlsv1.2',
    'fail',
    'silent',
    'show-error',
    'connect-timeout = 20',
    'max-time = 60',
    'retry = 3',
    'retry-max-time = 180',
    '',
  ].join('\n')
}

export function runCurl(config, extraArguments = []) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('curl', ['--disable', ...extraArguments, '--config', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []
    let size = 0
    let stderr = ''
    child.on('error', (error) => rejectRun(new Error(`curl could not start: ${error.message}`)))
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size <= 4 * 1024 * 1024) chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4096) })
    child.on('close', (code) => {
      if (code !== 0) return rejectRun(new Error(`curl exited with status ${code}: ${stderr.trim().split('\n').pop() || 'no diagnostics'}`))
      if (size > 4 * 1024 * 1024) return rejectRun(new Error('The bucket listing was larger than 4 MiB.'))
      resolveRun(Buffer.concat(chunks).toString('utf8'))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(config)
  })
}

export function completeStamps(xml, prefix) {
  if (!/<ListBucketResult[\s>]/.test(xml)) throw new Error('The bucket did not answer with an object listing.')
  const keys = new Set([...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => match[1]))
  const stamps = []
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue
    const match = key.slice(prefix.length).match(/^sesame-(\d{8}T\d{6}Z)\.sql\.gz\.age$/)
    if (match && keys.has(`${prefix}sesame-${match[1]}.env.age`)) stamps.push(match[1])
  }
  return stamps.sort()
}

export function stampTime(stamp) {
  const match = stamp.match(STAMP)
  if (!match) throw new Error('The backup name does not carry a UTC time.')
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]))
}

export async function checkFreshness({ settings, now, list, maxAgeHours = MAX_AGE_HOURS }) {
  const days = [utcDay(now - 86400000), utcDay(now)]
  const stamps = []
  for (const day of days) stamps.push(...completeStamps(await list(listConfig(settings, day)), settings.prefix))
  const newest = stamps.sort().at(-1) ?? null
  if (newest === null) return { ok: false, newest: null, ageHours: null }
  const ageHours = (now - stampTime(newest)) / 3600000
  return { ok: ageHours >= -1 && ageHours <= maxAgeHours, newest, ageHours }
}

export function readRetention(xml) {
  const text = String(xml).replace(/^\uFEFF?\s*<\?xml[^>]*\?>/, '').trim()
  const unreadable = new Error('The bucket did not answer with one readable retention setting.')
  const mode = '<Mode>\\s*([^<]*?)\\s*</Mode>'
  const date = '<RetainUntilDate>\\s*([^<]*?)\\s*</RetainUntilDate>'
  const match = text.match(new RegExp(`^<Retention(?:\\s[^>]*)?>\\s*(?:${mode}\\s*${date}|${date}\\s*${mode})\\s*</Retention>$`))
  if (!match) throw unreadable
  const [modeValue, dateValue] = match[1] !== undefined ? [match[1], match[2]] : [match[4], match[3]]
  const parts = dateValue.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/)
  if (!parts) throw unreadable
  const retainUntil = Date.parse(dateValue)
  if (!Number.isFinite(retainUntil) || new Date(retainUntil).toISOString().slice(0, 19) !== parts[1]) throw unreadable
  return { mode: modeValue, retainUntil }
}

export async function checkRetention({ settings, stamp, now, read, minDays = MIN_RETENTION_DAYS }) {
  const required = Math.max(stampTime(stamp) + minDays * 86400000, now + (minDays - 1) * 86400000)
  const objects = []
  for (const suffix of BACKUP_SUFFIXES) {
    const key = backupKey(settings, stamp, suffix)
    let answer
    try {
      answer = await read(retentionConfig(settings, stamp, suffix))
    } catch (error) {
      throw new Error(`Reading the retention of ${key} failed, so the file may have no lock or the check key may lack readFileRetentions: ${error instanceof Error ? error.message : error}`)
    }
    const { mode, retainUntil } = readRetention(answer)
    objects.push({ key, mode, retainUntil, ok: mode === 'COMPLIANCE' && retainUntil >= required })
  }
  return { ok: objects.every((object) => object.ok), objects }
}

export async function runCheck({ settings, now, read }) {
  const result = await checkFreshness({ settings, now, list: read })
  if (result.newest === null) {
    throw new Error('No complete off-site backup from today or yesterday is in the bucket.')
  }
  const age = `${result.ageHours.toFixed(1)} hours`
  if (!result.ok) throw new Error(`The newest complete off-site backup is ${age} old, which is more than ${MAX_AGE_HOURS} hours.`)
  const retention = await checkRetention({ settings, stamp: result.newest, now, read })
  const unlocked = retention.objects.filter((object) => !object.ok)
  if (unlocked.length > 0) {
    throw new Error(`The newest off-site backup is not locked in compliance mode for ${MIN_RETENTION_DAYS} days: ${unlocked.map((object) => `${object.key} is ${object.mode} until ${new Date(object.retainUntil).toISOString()}`).join(', ')}.`)
  }
  const lockedUntil = new Date(Math.min(...retention.objects.map((object) => object.retainUntil))).toISOString().slice(0, 10)
  return `The newest complete off-site backup is ${age} old, and both of its files are locked in compliance mode until ${lockedUntil} or later.`
}

async function main() {
  const message = await runCheck({ settings: readSettings(process.env), now: Date.now(), read: (config) => runCurl(config) })
  process.stdout.write(`${message}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`)
    process.exitCode = 1
  })
}
