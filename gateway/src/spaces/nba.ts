import type { Db } from '../db.js'
import type { Hub } from '../hub.js'
import type { ToolDef } from '../llm.js'
import { decodeEntities, readBoundedText, type FetchLike } from '../web-research.js'
import { createSpace, upsertSpaceItem } from './store.js'
import { buildTemplateSchema, defaultIconForTemplate } from './templates.js'
import type { SpaceToolResult } from './tools.js'
import type { SpaceItemData } from './types.js'

const SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard'
const STANDINGS_URL = 'https://www.nbaschedule.info/standings'
const LOGO_ROOT = 'https://a.espncdn.com/i/teamlogos/nba/500/'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

export const CREATE_NBA_SPACE_TOOL_NAME = 'create_nba_space'
export const CREATE_NBA_SPACE_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: CREATE_NBA_SPACE_TOOL_NAME,
    description: 'Use this directly when the operator asks to create an NBA schedule, scores, or standings Space. Fetches real public NBA data and saves verified matchups with both logos, zoned tipoff times, and separate Eastern and Western Conference rankings into an interactive Space. Requires no URLs from the operator.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title shown in the app, in the operator’s language.' },
        results_date: { type: 'string', description: 'Date of completed games (YYYY-MM-DD, in time_zone). Default: yesterday.' },
        results_count: { type: 'integer', minimum: 0, maximum: 15, description: 'Number of completed games, default 2. Set 0 to omit.' },
        schedule_date: { type: 'string', description: 'Date of upcoming games (YYYY-MM-DD, in time_zone). Default: tomorrow.' },
        schedule_count: { type: 'integer', minimum: 0, maximum: 15, description: 'Number of upcoming games, default 2. Set 0 to omit.' },
        time_zone: { type: 'string', description: 'IANA time zone for selecting and displaying games, e.g. America/Los_Angeles for Pacific Time.' },
        conference_limit: { type: 'integer', minimum: 0, maximum: 15, description: 'Teams per Eastern and Western Conference, not per division. Default 3. Set 0 to omit standings.' },
        standings_as_of: { type: 'string', description: 'Optional YYYY-MM-DD. If specified, the publisher’s current standings snapshot must match this date in time_zone.' },
      },
      required: ['title'],
    },
  },
}

type RecordInput = { title: string; status?: 'final' | 'scheduled'; data: SpaceItemData }
type EspnCompetitor = {
  homeAway?: string
  team?: { displayName?: string; abbreviation?: string }
  score?: string | number
}
type EspnEvent = {
  id?: string
  date?: string
  competitions?: { competitors?: EspnCompetitor[] }[]
  status?: { type?: { state?: string; completed?: boolean } }
}

function offsetDate(date: string, days: number): string {
  const shifted = new Date(date + 'T00:00:00Z')
  shifted.setUTCDate(shifted.getUTCDate() + days)
  return shifted.toISOString().slice(0, 10)
}

function dateArg(value: unknown, fallback: string, name: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !DATE_RE.test(value) ||
    !Number.isFinite(Date.parse(value)) || offsetDate(value, 0) !== value) {
    throw new Error(`${name} must be a calendar date in YYYY-MM-DD format.`)
  }
  return value
}

function countArg(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 15) {
    throw new Error(`${name} must be an integer from 0 to 15.`)
  }
  return value
}

function instant(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !ISO_INSTANT_RE.test(raw)) return null
  const date = new Date(raw)
  return Number.isFinite(date.getTime()) ? date : null
}

function score(raw: EspnCompetitor['score']): number | null {
  return (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) ||
    (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : null
}

function teamLogo(team: EspnCompetitor['team']): string {
  const code = team?.abbreviation?.toLowerCase() ?? ''
  return /^[a-z0-9]{2,4}$/.test(code) ? LOGO_ROOT + code + '.png' : ''
}

function parseGames(text: string, status: 'final' | 'scheduled', date: string, day: Intl.DateTimeFormat): RecordInput[] {
  const payload = JSON.parse(text) as { events?: EspnEvent[] }
  if (!Array.isArray(payload.events)) throw new Error('ESPN did not return an NBA scoreboard.')
  const rows: RecordInput[] = []
  for (const event of payload.events) {
    const start = instant(event.date)
    if (!start || day.format(start) !== date || !/^\d+$/.test(event.id ?? '')) continue
    const state = event.status?.type
    if (status === 'final' ? state?.state !== 'post' || !state.completed : state?.state !== 'pre') continue
    const teams = event.competitions?.[0]?.competitors
    if (!Array.isArray(teams)) continue
    const away = teams.find((team) => team.homeAway === 'away')
    const home = teams.find((team) => team.homeAway === 'home')
    const awayTeam = away?.team?.displayName
    const homeTeam = home?.team?.displayName
    const awayLogo = teamLogo(away?.team)
    const homeLogo = teamLogo(home?.team)
    if (!awayTeam || !homeTeam || !awayLogo || !homeLogo) continue
    const awayScore = status === 'final' ? score(away?.score) : null
    const homeScore = status === 'final' ? score(home?.score) : null
    if (status === 'final' && (awayScore === null || homeScore === null)) continue
    rows.push({
      title: `${awayTeam} @ ${homeTeam}`,
      status,
      data: {
        awayTeam, homeTeam, awayLogo, homeLogo, awayScore, homeScore,
        startsAt: start.toISOString(),
        timeZone: day.resolvedOptions().timeZone,
        url: `https://www.espn.com/nba/game/_/gameId/${event.id}`,
        urlLabel: 'ESPN',
      },
    })
  }
  return rows.sort((a, b) => String(a.data.startsAt).localeCompare(String(b.data.startsAt)))
}

function parseStandings(text: string, limit: number, asOf: string, day: Intl.DateTimeFormat): RecordInput[] {
  const timestamp = instant(text.match(/"dateModified"\s*:\s*"([^"]+)"/)?.[1])
  if (!timestamp || (asOf && day.format(timestamp) !== asOf)) {
    throw new Error('The available standings snapshot does not match the requested date.')
  }
  const tables = [...text.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  return (['East', 'West'] as const).flatMap((conference) => {
    const caption = conference === 'East' ? 'Eastern Conference' : 'Western Conference'
    const table = tables.find((match) => match[1]?.match(/<caption\b[^>]*>([^<]+)<\/caption>/i)?.[1]?.startsWith(caption))?.[1] ?? ''
    const rows: RecordInput[] = []
    for (const row of table.matchAll(/<tr\b[^>]*\bdata-team-id="\d+"[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1]!.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((cell) => cell[2]!)
      const [rankText, team, winsText, lossesText, winPctText, gamesBehindText] = cells
      if (!rankText || !team || !winsText || !lossesText || !winPctText || !gamesBehindText) continue
      const title = decodeEntities(team.replace(/<[^>]*>/g, '')).trim()
      const logo = team.match(/\bsrc="(\/images\/teams\/\d+\/\d+\.webp)"/)?.[1]
      const rank = Number(rankText)
      const wins = Number(winsText)
      const losses = Number(lossesText)
      const winPct = Number(winPctText)
      const gamesBehind = /^(?:-|—|–)$/.test(gamesBehindText.trim()) ? 0 : Number(gamesBehindText)
      if (!title || !logo || rank !== rows.length + 1 || !Number.isInteger(wins) || wins < 0 ||
        !Number.isInteger(losses) || losses < 0 || !(winPct >= 0 && winPct <= 1) ||
        !Number.isFinite(gamesBehind) || gamesBehind < 0) break
      rows.push({ title, data: {
        rank, conference, logo: new URL(logo, STANDINGS_URL).href, wins, losses, winPct, gamesBehind,
        asOf: timestamp.toISOString(), url: STANDINGS_URL, urlLabel: 'NBA Schedule.info',
      } })
      if (rows.length === limit) return rows
    }
    throw new Error(`The publisher did not provide ${limit} validated ${conference} Conference ranks.`)
  })
}

export async function createNbaSpace(input: {
  db: Db
  hub: Hub
  botId: string
  args: Record<string, unknown>
  signal?: AbortSignal | undefined
  now?: Date
  fetchSource?: FetchLike
}): Promise<SpaceToolResult> {
  const { db, hub, botId, args, signal, now = new Date(), fetchSource = fetch } = input
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  if (!title || title.length > 120) return { ok: false, text: 'create_nba_space needs a title of 1 to 120 characters.' }

  try {
    const timeZone = typeof args.time_zone === 'string' ? args.time_zone : Intl.DateTimeFormat().resolvedOptions().timeZone
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    const today = day.format(now)
    const finalsDate = dateArg(args.results_date, offsetDate(today, -1), 'results_date')
    const scheduleDate = dateArg(args.schedule_date, offsetDate(today, 1), 'schedule_date')
    const asOf = dateArg(args.standings_as_of, '', 'standings_as_of')
    const finalsCount = countArg(args.results_count, 2, 'results_count')
    const scheduleCount = countArg(args.schedule_count, 2, 'schedule_count')
    const conferenceLimit = countArg(args.conference_limit, 3, 'conference_limit')
    if (finalsCount + scheduleCount + conferenceLimit === 0) throw new Error('Request at least one record.')

    // Only fixed public publishers are contacted. Never follow redirects or forward account credentials.
    async function readSource(url: string): Promise<string> {
      const timeout = AbortSignal.timeout(12_000)
      const response = await fetchSource(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      if (!response.ok) throw new Error(`${new URL(url).hostname} returned HTTP ${response.status}.`)
      return readBoundedText(response)
    }
    const gameRequests = new Map<string, Promise<string>>()
    function scoreboard(date: string): Promise<string> {
      const pending = gameRequests.get(date)
      if (pending) return pending
      const request = readSource(`${SCOREBOARD_URL}?dates=${date.replaceAll('-', '')}`)
      gameRequests.set(date, request)
      return request
    }
    async function games(status: 'final' | 'scheduled', date: string, count: number): Promise<RecordInput[]> {
      if (!count) return []
      const rows = parseGames(await scoreboard(date), status, date, day)
      if (rows.length < count) {
        // ESPN groups games by its calendar date, which may differ from the user's.
        const nearby = await Promise.all([offsetDate(date, -1), offsetDate(date, 1)].map(async (sourceDate) =>
          parseGames(await scoreboard(sourceDate), status, date, day)))
        const known = new Set(rows.map((row) => row.data.url))
        for (const row of nearby.flat()) {
          if (known.has(row.data.url)) continue
          rows.push(row)
          known.add(row.data.url)
        }
      }
      if (rows.length < count) throw new Error(`ESPN returned only ${rows.length} verified ${status} games on ${date} in ${timeZone}.`)
      return rows.sort((a, b) => String(a.data.startsAt).localeCompare(String(b.data.startsAt))).slice(0, count)
    }
    const [finals, upcoming, standings] = await Promise.all([
      games('final', finalsDate, finalsCount),
      games('scheduled', scheduleDate, scheduleCount),
      conferenceLimit ? readSource(STANDINGS_URL).then((html) => parseStandings(html, conferenceLimit, asOf, day)) : [],
    ])
    signal?.throwIfAborted()
    const at = now.getTime()
    const space = db.transaction(() => {
      const created = createSpace(db, {
        title, icon: defaultIconForTemplate('scoreboard'), schema: buildTemplateSchema('scoreboard', botId),
        grants: [{ botId, role: 'editor' }], now: at,
      })
      for (const [blockId, records] of [['games', [...finals, ...upcoming]], ['standings', standings]] as const) {
        for (const row of records) {
          upsertSpaceItem(db, { ...row, spaceId: created.id, blockId, updatedBy: botId, tainted: true, now: at })
        }
      }
      return created
    })()
    hub.broadcast({ type: 'spaces_changed' })
    const summary = `Created "${title}" with ${finals.length} completed games, ${upcoming.length} upcoming games, and ${standings.length} conference standings.`
    return {
      ok: true, spaceId: space.id,
      text: `${summary} Link to [${space.title}](#space=${space.id}).`,
      chip: { spaceId: space.id, spaceTitle: space.title, kind: 'space', summary, diff: '', by: 'bot' },
    }
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) }
  }
}
