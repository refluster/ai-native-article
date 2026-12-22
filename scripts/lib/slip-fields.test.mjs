import test from 'node:test'
import assert from 'node:assert/strict'
import { checkSlips, gateMode, splitSlips, ENFORCE_FROM } from './slip-fields.mjs'

const good = `Intro line.

### Slip — retire attention-ledger
- **Owner**: camille
- **Due**: 2027-01-18
- **Settlement**: ledger-watch merged; closed when two nights of slips posted
- **Falsification**: the nightly board misses an item the old ledger caught

### Slip — rebind feed-only personas
- Owner: mateo
- Due: 2026-12-28
- Settlement: binding-market proposal applied
- Falsification: idle-skill count does not fall within a week
`

test('two complete slips pass', () => {
  const r = checkSlips(good)
  assert.equal(r.slips, 2)
  assert.deepEqual(r.problems, [])
})

test('a blank or placeholder field is reported', () => {
  const r = checkSlips('### Slip — x\n- **Owner**: \n- **Due**: 2027-01-01\n- **Settlement**: TBD\n- **Falsification**: y\n')
  assert.equal(r.problems.length, 2)
  assert.match(r.problems[0], /Owner is blank/)
  assert.match(r.problems[1], /Settlement is blank/)
})

test('a bad date is reported', () => {
  const r = checkSlips('### Slip — x\n- **Owner**: a\n- **Due**: next week\n- **Settlement**: s\n- **Falsification**: f\n')
  assert.match(r.problems[0], /not YYYY-MM-DD/)
})

test('no slips is a problem (skip instead of posting an empty board)', () => {
  assert.deepEqual(checkSlips('nothing here').problems, ['no `### Slip` block found'])
})

test('full-width colon is accepted', () => {
  const r = checkSlips('### Slip — x\n- Owner：a\n- Due：2027-01-01\n- Settlement：s\n- Falsification：f\n')
  assert.deepEqual(r.problems, [])
})

test('splitSlips ignores text before the first slip', () => {
  assert.equal(splitSlips(good).length, 2)
})

test('gate switches from warn to enforce on ENFORCE_FROM, env overrides', () => {
  assert.equal(gateMode(new Date('2026-12-21T00:00:00Z'), {}), 'warn')
  assert.equal(gateMode(new Date(`${ENFORCE_FROM}T00:00:00Z`), {}), 'enforce')
  assert.equal(gateMode(new Date('2026-12-21T00:00:00Z'), { SLIP_GATE_MODE: 'enforce' }), 'enforce')
})
