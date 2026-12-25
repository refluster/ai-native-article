// engagement-rows.mjs — pure helpers for the operator-session "panel" flow:
// pick what a member's record contributes to a packet, and decide whether a
// batch of Track Record rows may be written.
//
// Consumers:
//   .claude/skills/outsource-to-workforce/scripts/convene.mjs            (before)
//   .claude/skills/log-workforce-engagements/scripts/log-engagements.mjs (after)
//
// No I/O here, so the rules are unit-tested (engagement-rows.test.mjs).

export const SUMMARY_MAX = 512
export const PANEL_SKILL = 'session-panel'

/** High-frequency cadences. Uncapped they fill the whole ledger window and
 *  hide the few rows that say what the member actually did. */
export const ROUTINE_SKILLS = new Set(['feed-view', 'feed-post', 'daily-research'])
export const ROUTINE_KEEP = 3

/** Newest-first ledger rows worth showing a member: breadcrumbs dropped,
 *  routine cadences capped, everything else kept up to `max`. */
export function selectOwnWork(rows, { max = 40, routineKeep = ROUTINE_KEEP } = {}) {
  const seen = new Map()
  const kept = []
  let routineOmitted = 0
  const sorted = [...rows].sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
  for (const row of sorted) {
    if (row.status === 'dispatched') continue
    if (ROUTINE_SKILLS.has(row.skill_name)) {
      const n = seen.get(row.skill_name) ?? 0
      if (n >= routineKeep) { routineOmitted++; continue }
      seen.set(row.skill_name, n + 1)
    }
    kept.push(row)
  }
  return { rows: kept.slice(0, max), routineOmitted, olderOmitted: Math.max(0, kept.length - max) }
}

const WORK_HEADER = /座席|担当|参加|author|owner|members/i

/** How one markdown file is this member's own work, or null when the file only
 *  mentions them. `lines` are 1-based so a reader can open the right place. */
export function ownWorkInFile(text, slug) {
  const word = new RegExp(`(^|[^a-z0-9-])${slug}([^a-z0-9-]|$)`, 'i')
  const lines = text.split('\n')
  const headings = []
  let credited = false
  lines.forEach((line, i) => {
    if (!word.test(line)) return
    if (/^#{2,4}\s/.test(line)) headings.push(i + 1)
    else if (i < 15 && WORK_HEADER.test(line)) credited = true
  })
  if (!credited && headings.length === 0) return null
  return { credited, lines: headings }
}

/** Accepts the original bare array and the panel object
 *  `{ participants, project?, skill?, uri?, rows }`. */
export function parseRowsFile(json) {
  if (Array.isArray(json)) return { participants: null, rows: json }
  if (json && Array.isArray(json.rows)) {
    return {
      participants: Array.isArray(json.participants) ? json.participants : null,
      rows: json.rows.map((r) => ({
        ...r,
        skill: r.skill || json.skill,
        project: r.project || json.project,
        uri: r.uri || json.uri || undefined,
      })),
    }
  }
  throw new Error('rows file must be a JSON array, or an object with rows[]')
}

// Everything written here is readable by anyone: GET /agents/{slug}/executions
// needs no sign-in, and on the Actions path the summary is also in a public
// run log. These patterns catch the shapes that have leaked before; they
// cannot recognise a company by name, so a human still reads every row.
const PRIVATE_SHAPES = [
  ['email address', /[\w.+-]+@[\w-]+\.[\w.]+/],
  ['phone number', /(?<!\d)(?:\+\d{1,3}[ -]?)?\(?\d{2,4}\)?[ -]\d{3,4}[ -]\d{4}(?!\d)/],
  ['named person (honorific or title)', /(?:[\p{Script=Han}\p{Script=Katakana}ー]{1,8}|[A-Z][a-z]+)(?:さん|(?<![同多仕模各一異])様|氏|部長|課長|社長|所長)/u],
  ['internal organisation wording', /社内|社外秘|未公開|非公開|事業部|本部長|\bconfidential\b|\bunreleased\b|\binternal[- ]only\b/i],
]
const PRIVATE_HOSTS = /(^|\.)(claude\.ai|notion\.so|notion\.com|notion\.site|docs\.google\.com|drive\.google\.com|sharepoint\.com|teams\.microsoft\.com|slack\.com)$/i
const PUBLIC_REPO = 'refluster/ai-native-article'

/** Reasons a text or link should not go on a public record. */
export function publicRecordIssues(text, uri) {
  const issues = []
  for (const [name, re] of PRIVATE_SHAPES) {
    const m = re.exec(text ?? '')
    if (m) issues.push(`summary: ${name} ("${m[0]}")`)
  }
  const links = [...String(text ?? '').matchAll(/https?:\/\/[^\s)\]」）]+/g)].map((m) => ['summary', m[0]])
  if (uri) links.push(['uri', uri])
  for (const [where, link] of links) {
    let u
    try { u = new URL(link) } catch { issues.push(`${where}: not a URL ("${link}")`); continue }
    if (u.protocol !== 'https:') issues.push(`${where}: not https`)
    if (PRIVATE_HOSTS.test(u.hostname)) issues.push(`${where}: private workspace link (${u.hostname})`)
    if (u.hostname === 'github.com' && !u.pathname.startsWith(`/${PUBLIC_REPO}`)) {
      issues.push(`${where}: GitHub link outside ${PUBLIC_REPO}, the only repo known to be public`)
    }
  }
  return issues
}

const STATUSES = new Set(['ok', 'throw', 'skipped'])

/** Every problem that must stop the batch. Empty array = may be written. */
export function validateBatch({ participants, rows }) {
  const errors = []
  if (rows.length === 0) errors.push('no rows')
  const seen = new Set()
  for (const [i, r] of rows.entries()) {
    const tag = `row ${i + 1} (${r.agent ?? '?'})`
    for (const f of ['agent', 'skill', 'summary']) {
      if (typeof r[f] !== 'string' || r[f].trim() === '') errors.push(`${tag}: ${f} is empty`)
    }
    if (r.agent && !/^[a-z][a-z0-9-]*$/.test(r.agent)) errors.push(`${tag}: agent must be a slug`)
    if (r.status && !STATUSES.has(r.status)) errors.push(`${tag}: status must be ok, throw or skipped`)
    if ((r.summary ?? '').length > SUMMARY_MAX) errors.push(`${tag}: summary is ${r.summary.length} chars, max ${SUMMARY_MAX}`)
    if (participants) {
      if (r.agent && !participants.includes(r.agent)) errors.push(`${tag}: not in participants[]`)
      if (seen.has(r.agent)) errors.push(`${tag}: more than one row for one activity`)
      seen.add(r.agent)
      // A session-panel row is always checked for public safety. The original
      // bare-array callers (pr-autopilot, research-study) keep their behaviour.
      const issues = publicRecordIssues(r.summary, r.uri)
      if (issues.length > 0 && !(typeof r.public_ok === 'string' && r.public_ok.trim())) {
        errors.push(...issues.map((x) => `${tag}: ${x}`))
      }
    }
  }
  for (const p of participants ?? []) {
    if (!seen.has(p)) errors.push(`participant ${p} has no row`)
  }
  return errors
}

/** Identity of a row for the receipt: the ledger is append-only, so a re-run
 *  must skip what an earlier run already wrote. */
export function rowKey(r) {
  return JSON.stringify([r.agent, r.skill, r.project ?? '', r.summary, r.uri ?? ''])
}
