// Run with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs } from './helpers/browser-stubs.mjs';
import { guardStore, frozenDraftHolding } from '../js/freeze.js';

installBrowserStubs();
const L = await import('../js/store/local.js');

function fakeStore() {
  const calls = [];
  const rec = (name) => async (...args) => { calls.push([name, ...args]); return 'ok'; };
  const store = { calls };
  for (const n of ['updateDraft', 'adminEdit', 'peerEdit', 'archiveQuestion', 'finalize', 'addSuggestion', 'resolveSuggestion',
    'addComment', 'saveCompileDraft', 'deleteCompileDraft', 'claimForDraft', 'releaseClaim', 'reorderCompileDrafts', 'setCompileDraftFrozen']) store[n] = rec(n);
  return store;
}

const drafts = [
  { id: 'r1', name: 'Round 1', frozen: true, slots: [{ tu: 'q1', b: 'q2' }] },
  { id: 'r2', name: 'Round 2', slots: [{ tu: 'q3', b: null }] },
];

test('finds the frozen round holding a question', () => {
  assert.equal(frozenDraftHolding(drafts, 'q2').id, 'r1');
  assert.equal(frozenDraftHolding(drafts, 'q3'), null, 'unfrozen round does not count');
  assert.equal(frozenDraftHolding(drafts, 'q9'), null);
});

test('question writes are refused for questions in a frozen round', async () => {
  const raw = fakeStore();
  const S = guardStore(raw, () => drafts);
  for (const m of ['updateDraft', 'adminEdit', 'peerEdit', 'archiveQuestion', 'finalize', 'addSuggestion', 'resolveSuggestion']) {
    await assert.rejects(S[m]('q1', {}), (e) => e.code === 'frozen' && /Round 1/.test(e.message), m);
  }
  assert.equal(await S.adminEdit('q3', {}), 'ok', 'unfrozen round’s question is editable');
  assert.equal(await S.addComment('q1', 'hi'), 'ok', 'comments are allowed');
  assert.deepEqual(raw.calls.map((c) => c[0]), ['adminEdit', 'addComment']);
});

test('round writes are refused while frozen; freeze toggle and reorder are not', async () => {
  const raw = fakeStore();
  const S = guardStore(raw, () => drafts);
  await assert.rejects(S.saveCompileDraft({ id: 'r1', slots: [] }), /frozen/);
  await assert.rejects(S.deleteCompileDraft('r1'), /frozen/);
  await assert.rejects(S.claimForDraft('q9', 'r1'), /frozen/);
  assert.equal(await S.releaseClaim('q1', 'r1'), undefined, 'release is skipped quietly');
  assert.equal(await S.saveCompileDraft({ id: 'r2' }), 'ok');
  assert.equal(await S.saveCompileDraft({ name: 'New' }), 'ok', 'new drafts are fine');
  assert.equal(await S.setCompileDraftFrozen('r1', false), 'ok');
  assert.equal(await S.reorderCompileDrafts(['r2', 'r1']), 'ok');
  assert.deepEqual(raw.calls.map((c) => c[0]), ['saveCompileDraft', 'saveCompileDraft', 'setCompileDraftFrozen', 'reorderCompileDrafts']);
});

test('local store freezes and unfreezes without touching the contents', async () => {
  localStorage.setItem('sbq_compile_drafts', JSON.stringify([{ id: 'r1', name: 'R1', slots: [{ tu: 'q1' }], updatedAt: 5 }]));
  localStorage.setItem('sbq_users', JSON.stringify([{ uid: 'u1', email: 'a@x', displayName: 'Ada', role: 'admin', emailVerified: true }]));
  localStorage.setItem('sbq_session', JSON.stringify('u1'));
  await L.init();
  const res = await L.setCompileDraftFrozen('r1', true);
  assert.equal(res.frozen, true);
  assert.equal(res.frozenByName, 'Ada');
  let d = JSON.parse(localStorage.getItem('sbq_compile_drafts'))[0];
  assert.equal(d.frozen, true);
  assert.equal(d.updatedAt, 5, 'freezing is not an edit');
  assert.deepEqual(d.slots, [{ tu: 'q1' }]);
  // A later save of other fields keeps the freeze flag.
  await L.saveCompileDraft({ id: 'r1', roundNumber: '3' });
  d = JSON.parse(localStorage.getItem('sbq_compile_drafts'))[0];
  assert.equal(d.frozen, true);
  await L.setCompileDraftFrozen('r1', false);
  d = JSON.parse(localStorage.getItem('sbq_compile_drafts'))[0];
  assert.equal(d.frozen, false);
  assert.equal(d.frozenByName, null);
});
