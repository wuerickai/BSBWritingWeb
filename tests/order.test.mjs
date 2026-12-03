// Run with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIXED_ROTATION, fixedOrder, exportOrderOf } from '../js/order.js';
import { ROUND_COMPOSITION } from '../js/taxonomy.js';

const slotsFor = (comp) => comp.flatMap(({ subject, pairs }) =>
  Array.from({ length: pairs }, (_, i) => ({ subject, n: i + 1 })));
const noRepeats = (list) => list.every((s, i) => i === 0 || s.subject !== list[i - 1].subject);

test('the rotation matches the standard round and never repeats a subject', () => {
  const counts = {};
  for (const s of FIXED_ROTATION) counts[s] = (counts[s] || 0) + 1;
  assert.deepEqual(counts, Object.fromEntries(ROUND_COMPOSITION.map((c) => [c.subject, c.pairs])));
  assert.ok(FIXED_ROTATION.every((s, i) => i === 0 || s !== FIXED_ROTATION[i - 1]));
  assert.deepEqual(FIXED_ROTATION.flatMap((s, i) => (s === 'Energy' ? [i + 1] : [])), [4, 12, 20]);
});

test('standard round follows the rotation, pairs within a subject in slot order', () => {
  const out = fixedOrder(slotsFor(ROUND_COMPOSITION));
  assert.deepEqual(out.map((s) => s.subject), FIXED_ROTATION);
  for (const subj of new Set(FIXED_ROTATION)) {
    assert.deepEqual(out.filter((s) => s.subject === subj).map((s) => s.n), [...Array(out.filter((s) => s.subject === subj).length)].map((_, i) => i + 1));
  }
  assert.deepEqual(fixedOrder(slotsFor(ROUND_COMPOSITION)).map((s) => s.subject), out.map((s) => s.subject), 'same every time');
});

test('a non-standard composition is spread evenly without repeats', () => {
  const comp = ROUND_COMPOSITION.map((c) => ({ ...c, pairs: c.subject === 'Physics' ? 5 : c.pairs }));
  const out = fixedOrder(slotsFor(comp));
  assert.equal(out.length, 24);
  assert.ok(noRepeats(out));
  assert.deepEqual(fixedOrder(slotsFor(comp)), out);
});

test('older drafts map their shuffle flag to an export order', () => {
  assert.equal(exportOrderOf({}), 'shuffle');
  assert.equal(exportOrderOf({ shuffle: true }), 'shuffle');
  assert.equal(exportOrderOf({ shuffle: false }), 'listed');
  assert.equal(exportOrderOf({ shuffle: true, exportOrder: 'fixed' }), 'fixed');
  assert.equal(exportOrderOf({ exportOrder: 'bogus', shuffle: false }), 'listed');
});
