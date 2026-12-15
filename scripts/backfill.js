#!/usr/bin/env bun
// Find and backfill missing checkins over n days
// `bun run backfill n` (backfills the last n days)

import { fetchCheckins } from '../src/foursquare.js'
import { accessToken, insertEvent } from '../src/google.js'
import { toEvent } from '../src/event.js'

const days = Number(process.argv[2])
if (!days) {
  console.error('usage: bun scripts/backfill.js <days>')
  process.exit(1)
}

const env = process.env
const since = Math.floor(Date.now() / 1000) - days * 86400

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

// ids of every event in window
async function eventIds(token) {
  const ids = new Set()
  let pageToken
  do {
    const params = new URLSearchParams({ timeMin: new Date(since * 1000).toISOString(), singleEvents: true, maxResults: 2500, fields: 'items/id,nextPageToken' })
    if (pageToken) params.set('pageToken', pageToken)
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.GOOGLE_CALENDAR_ID)}/events?${params}`, { headers: { authorization: `Bearer ${token}` } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`google list ${res.status}: ${body.error?.message ?? 'no json body'}`)
    for (const event of body.items) ids.add(event.id)
    pageToken = body.nextPageToken
  } while (pageToken)
  return ids
}

const [checkins, token] = await Promise.all([allCheckins(since), accessToken(env)])
const synced = await eventIds(token)
const missing = checkins.filter(checkin => checkin.venue && !synced.has(checkin.id))
console.log(`${checkins.length} checkins in the last ${days} days, ${missing.length} not on the calendar`)

for (const checkin of missing) {
  const event = toEvent(checkin, env.EVENT_MINUTES ?? 30)
  if (env.DRY_RUN) {
    console.log('dry run', event.summary, event.start.dateTime)
    continue
  }
  const result = await insertEvent(env, token, event)
  console.log(result, event.summary, event.start.dateTime)
}
