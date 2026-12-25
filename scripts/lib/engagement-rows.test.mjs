import test from 'node:test'
import assert from 'node:assert/strict'
import { ownWorkInFile, parseRowsFile, publicRecordIssues, rowKey, selectOwnWork, validateBatch } from './engagement-rows.mjs'

const row = (over = {}) => ({ agent: 'aoi', skill: 'session-panel', summary: 'イベント候補を選び直した。', ...over })

test('a complete batch passes', () => {
  assert.deepEqual(validateBatch({ participants: ['aoi', 'elena'], rows: [row(), row({ agent: 'elena' })] }), [])
})

test('a participant without a row stops the batch', () => {
  assert.deepEqual(validateBatch({ participants: ['aoi', 'elena'], rows: [row()] }), ['participant elena has no row'])
})

test('an unfilled stub, a stranger and a double row all stop the batch', () => {
  const errs = validateBatch({ participants: ['aoi'], rows: [row({ summary: '' }), row({ agent: 'ren' }), row()] })
  assert.ok(errs.some((e) => e.includes('summary is empty')))
  assert.ok(errs.some((e) => e.includes('not in participants')))
  assert.ok(errs.some((e) => e.includes('more than one row')))
})

test('the original bare array keeps working and is not linted', () => {
  const batch = parseRowsFile([row({ summary: 'Reviewed for 田中さん' }), row()])
  assert.equal(batch.participants, null)
  assert.deepEqual(validateBatch(batch), [])
})

test('panel object defaults reach each row', () => {
  const { rows } = parseRowsFile({ participants: ['aoi'], skill: 's', project: 'p', uri: 'https://kohuehara.xyz/', rows: [{ agent: 'aoi', summary: 'x' }] })
  assert.deepEqual([rows[0].skill, rows[0].project, rows[0].uri], ['s', 'p', 'https://kohuehara.xyz/'])
})

test('private shapes are caught', () => {
  for (const s of ['田中さんと話した', '技術部長に説明', 'a.b@example.com へ', '社内の計画', '電話 650-555-0100', 'https://docs.google.com/document/d/1']) {
    assert.notDeepEqual(publicRecordIssues(s), [], s)
  }
  assert.notDeepEqual(publicRecordIssues('ok', 'https://github.com/someone/private-repo/pull/1'), [])
  assert.notDeepEqual(publicRecordIssues('ok', 'https://claude.ai/artifact/x'), [])
})

test('ordinary public research wording passes', () => {
  assert.deepEqual(publicRecordIssues('METR の p50 地平 (2026-11-05 時点、USD 0.07〜0.75) を確認し、日程 5/25〜27 を採点した。', 'https://github.com/refluster/ai-native-article/pull/871'), [])
})

test('words that merely contain 様 are not a person', () => {
  assert.deepEqual(publicRecordIssues('同様に仕様と多様な候補を比べた。'), [])
  assert.notDeepEqual(publicRecordIssues('鈴木様の依頼'), [])
})

test('public_ok with a reason lets a reviewed row through', () => {
  const r = row({ summary: '公開の役員合宿で高橋社長役の発言に答えた。' })
  assert.notDeepEqual(validateBatch({ participants: ['aoi'], rows: [r] }), [])
  assert.deepEqual(validateBatch({ participants: ['aoi'], rows: [{ ...r, public_ok: '架空の人物' }] }), [])
})

test('routine cadence rows are capped so real work stays visible', () => {
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => ({ skill_name: 'feed-view', status: 'ok', started_at: `2026-12-${String(i + 1).padStart(2, '0')}` })),
    { skill_name: 'feed-view', status: 'dispatched', started_at: '2026-12-31' },
    { skill_name: 'research-study', status: 'ok', started_at: '2026-11-05' },
  ]
  const out = selectOwnWork(rows)
  assert.equal(out.rows.length, 4)
  assert.equal(out.rows.at(-1).skill_name, 'research-study')
  assert.equal(out.routineOmitted, 27)
})

test('own work is told apart from a mention', () => {
  assert.equal(ownWorkInFile('# Note\n\nWe asked aoi once.\n', 'aoi'), null)
  assert.deepEqual(ownWorkInFile('# WS\n- 担当: clara × yuki\n', 'clara'), { credited: true, lines: [] })
  assert.deepEqual(ownWorkInFile('# R\n\n### R1 · bruno\n\ntext\n', 'bruno'), { credited: false, lines: [3] })
  assert.equal(ownWorkInFile('- 担当: claranet\n', 'clara'), null)
})

test('row identity ignores nothing that would make a different record', () => {
  assert.notEqual(rowKey(row()), rowKey(row({ uri: 'https://kohuehara.xyz/' })))
  assert.equal(rowKey(row()), rowKey(row()))
})
