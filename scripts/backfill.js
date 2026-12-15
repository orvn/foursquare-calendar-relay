#!/usr/bin/env bun
// Find and backfill missing checkins over n days
// `bun run backfill n` (backfills the last n days, add --dry for dry run)

import { fetchCheckins } from '../src/foursquare.js'
import { accessToken, insertEvent } from '../src/google.js'
import { toEvent } from '../src/event.js'

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const days = Number(args.find(arg => arg !== '--dry'))
if (!days) {
  console.error('usage: bun scripts/backfill.js <days> [--dry]')
  process.exit(1)
}

const env = process.env
const since = Math.floor(Date.now() / 1000) - days * 86400

const color = env.FORCE_COLOR || (process.stdout.isTTY && !env.NO_COLOR)
const paint = code => text => color ? `\x1b[${code}m${text}\x1b[0m` : text
const bold = paint(1), dim = paint(2), red = paint(31), green = paint(32), yellow = paint(33), cyan = paint(36)
const pad = n => String(n).padStart(2, '0')
const when = date => {
  const d = new Date(date)
  return `${d.toLocaleString('en-US', { month: 'short' })} ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const row = (mark, date, text) => console.log(`  ${mark} ${dim(when(date))}  ${text}`)

// paginate because foursquare returns max 250
async function allCheckins(after) {
  const seen = new Map()
  for (;;) {
    const page = await fetchCheckins(env, after)
    const fresh = page.filter(checkin => !seen.has(checkin.id))
    for (const checkin of fresh) seen.set(checkin.id, checkin)
    if (page.length < 250 || !fresh.length) return [...seen.values()]
    after = page.at(-1).createdAt - 1
  }
}

// every event in window, keyed by id
async function calendarEvents(token) {
  const events = new Map()
  let pageToken
  do {
    const params = new URLSearchParams({ timeMin: new Date(since * 1000).toISOString(), timeMax: new Date().toISOString(), singleEvents: true, orderBy: 'startTime', maxResults: 2500, fields: 'items(id,summary,start),nextPageToken' })
    if (pageToken) params.set('pageToken', pageToken)
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.GOOGLE_CALENDAR_ID)}/events?${params}`, { headers: { authorization: `Bearer ${token}` } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`google list ${res.status}: ${body.error?.message ?? 'no json body'}`)
    for (const event of body.items) events.set(event.id, event)
    pageToken = body.nextPageToken
  } while (pageToken)
  return events
}

const [checkins, token] = await Promise.all([allCheckins(since), accessToken(env)])
const synced = await calendarEvents(token)
const ids = new Set(checkins.map(checkin => checkin.id))
const orphans = [...synced.values()].filter(event => !ids.has(event.id))

console.log(`\n${bold(`${checkins.length} checkins found in the last ${days} days`)}`)

let added = 0
let failed = 0
for (const checkin of checkins) {
  const at = checkin.createdAt * 1000
  const name = checkin.venue?.name
  if (!name) {
    row(dim('-'), at, dim('no venue, skipped'))
    continue
  }
  if (synced.has(checkin.id)) {
    row(dim('·'), at, dim(name))
    continue
  }
  if (dry) {
    row(cyan('~'), at, `${cyan(name)} ${dim('would add')}`)
    added++
    continue
  }
  try {
    const result = await insertEvent(env, token, toEvent(checkin, env.EVENT_MINUTES ?? 30))
    if (result === 'added') {
      row(green('+'), at, green(name))
      added++
    } else {
      row(dim('·'), at, dim(`${name} already existed`))
    }
  } catch (err) {
    row(red('x'), at, `${red(name)} ${dim(err.message)}`)
    failed++
  }
}

if (orphans.length) {
  console.log(`\n${bold(`${orphans.length} on the calendar with no matching checkin`)}`)
  for (const event of orphans) row(yellow('?'), event.start.dateTime ?? `${event.start.date}T00:00`, yellow(event.summary ?? '(untitled)'))
}

const summary = [`${bold(checkins.length)} found`, `${green(added)} ${dry ? 'would add' : 'added'}`, `${yellow(orphans.length)} on calendar only`]
if (failed) summary.push(`${red(failed)} failed`)
console.log(`\n${summary.map(line => `- ${line}`).join('\n')}\n`)
if (dry && added) console.log(dim('dry run, nothing written, run without --dry to add them\n'))
if (failed) process.exit(1)
