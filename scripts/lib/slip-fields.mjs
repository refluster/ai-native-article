// scripts/lib/slip-fields.mjs — the one blank-slip rule of the nightly loop
// (ADR-0052 §2, ADR-0055 §1). Pure: no I/O. Imported by the write-scripts of
// the six R10 skills so every slip is checked by the same code before it is
// emitted.
//
// A slip is a markdown block that starts with a `### Slip` heading and carries
// four mandatory fields, one per line:
//
//   ### Slip — <title>
//   - **Owner**: <persona slug or "operator">
//   - **Due**: YYYY-MM-DD
//   - **Settlement**: <what closes it and how the cost/outcome is booked>
//   - **Falsification**: <what observable result would prove this slip wrong>
//
// Staged enforcement: before ENFORCE_FROM the rule only warns; from that date
// it rejects (exit 2 in the caller). The date is fixed here so the switch
// needs nobody to flip it.

export const SLIP_FIELDS = ['Owner', 'Due', 'Settlement', 'Falsification']
export const ENFORCE_FROM = '2027-01-18' // week 4 of the R10 rollout

const HEADING = /^###\s+Slip\b/i
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** Split a body into slip blocks (text from one `### Slip` heading to the next). */
export function splitSlips(body) {
  const lines = String(body ?? '').split(/\r?\n/)
  const slips = []
  let cur = null
  for (const line of lines) {
    if (HEADING.test(line)) {
      if (cur) slips.push(cur)
      cur = { title: line.replace(/^###\s+/, '').trim(), lines: [] }
    } else if (cur) {
      cur.lines.push(line)
    }
  }
  if (cur) slips.push(cur)
  return slips
}

function fieldValue(lines, name) {
  const re = new RegExp(`^\\s*[-*]?\\s*\\*{0,2}${name}\\*{0,2}\\s*[:：]\\s*(.*)$`, 'i')
  for (const l of lines) {
    const m = l.match(re)
    if (m) return m[1].trim()
  }
  return ''
}

/**
 * Check every slip in `body`. Returns `{ slips, problems }` where `problems`
 * lists human-readable reasons. No slips at all is itself a problem: a fire
 * that has nothing to say should skip (not call the write-script), not post
 * an empty board.
 */
export function checkSlips(body) {
  const slips = splitSlips(body)
  const problems = []
  if (slips.length === 0) problems.push('no `### Slip` block found')
  slips.forEach((s, i) => {
    for (const f of SLIP_FIELDS) {
      const v = fieldValue(s.lines, f)
      if (!v || /^(tbd|todo|n\/a|none|-|—)$/i.test(v)) {
        problems.push(`slip ${i + 1} ("${s.title}"): ${f} is blank`)
      } else if (f === 'Due' && !DATE.test(v.slice(0, 10))) {
        problems.push(`slip ${i + 1} ("${s.title}"): Due "${v}" is not YYYY-MM-DD`)
      }
    }
  })
  return { slips: slips.length, problems }
}

/** 'enforce' on or after ENFORCE_FROM (UTC date), else 'warn'. SLIP_GATE_MODE overrides. */
export function gateMode(now = new Date(), env = process.env) {
  const forced = env?.SLIP_GATE_MODE
  if (forced === 'warn' || forced === 'enforce') return forced
  return now.toISOString().slice(0, 10) >= ENFORCE_FROM ? 'enforce' : 'warn'
}
