// ────────────────────────────────────────────────────────────────────────────
//  LOCAL backend — browser localStorage. Zero setup; for demos / trying it out.
//  NOT secure and NOT shared across devices. Passwords are hashed (SHA-256) but
//  this is a client-side toy; use the firebase backend for anything real.
//  Exposes the same async API as store/firebase.js.
// ────────────────────────────────────────────────────────────────────────────

import { CONFIG } from '../config.js';
import { mergeEdit } from '../text.js';
import { allCapsPreservingLatex } from '../latex.js';

const K_USERS = 'sbq_users';
const K_QUESTIONS = 'sbq_questions';
const K_SESSION = 'sbq_session';
const K_COUNTER = 'sbq_counter';
const K_COMPILE = 'sbq_compile_drafts';
const K_CLAIMS = 'sbq_compile_claims';

const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let _user = null;                 // cached current user (full shape) or null
const authListeners = new Set();
const dataListeners = new Set();
const compileListeners = new Set();

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : 't' + Date.now() + Math.random().toString(16).slice(2));
const now = () => Date.now();

function emitData() { dataListeners.forEach((fn) => fn()); }
function emitAuth() { authListeners.forEach((fn) => fn(_user)); }
function emitCompile() { compileListeners.forEach((fn) => fn()); }

function userShape(rec) {
  if (!rec) return null;
  return {
    uid: rec.uid,
    email: rec.email,
    emailVerified: !!rec.emailVerified,
    displayName: rec.displayName || '',
    initials: rec.initials || '',
    role: rec.role || 'writer',
  };
}

function loadSession() {
  const uid = read(K_SESSION, null);
  if (!uid) { _user = null; return; }
  const rec = read(K_USERS, []).find((u) => u.uid === uid);
  _user = userShape(rec);
}

export async function init() {
  loadSession();
  // cross-tab updates
  window.addEventListener('storage', (e) => {
    if (e.key === K_QUESTIONS || e.key === K_USERS) emitData();
    if (e.key === K_COMPILE) emitCompile();
    if (e.key === K_SESSION) { loadSession(); emitAuth(); }
  });
}

// ── Auth ─────────────────────────────────────────────────────────────────────
export function onAuthChange(cb) { authListeners.add(cb); cb(_user); return () => authListeners.delete(cb); }
export function getCurrentUser() { return _user; }

export async function signUp({ email, password, displayName, initials }) {
  email = String(email).trim().toLowerCase();
  if (!email || !password) throw new Error('Email and password are required.');
  if (password.length < 6) throw new Error('Password must be at least 6 characters.');
  const users = read(K_USERS, []);
  if (users.some((u) => u.email === email)) throw new Error('An account with that email already exists.');
  const salt = newId();
  const rec = {
    uid: newId(),
    email,
    salt,
    hash: await sha256(salt + ':' + password),
    displayName: displayName || '',
    initials: (initials || '').toUpperCase(),
    // First account ever (or a configured admin email) bootstraps as admin so the
    // approval queue has someone to manage it; everyone else waits for approval.
    role: (users.length === 0 || CONFIG.adminEmails.map((e) => e.toLowerCase()).includes(email)) ? 'admin' : 'pending',
    emailVerified: false,
    createdAt: now(),
  };
  users.push(rec);
  write(K_USERS, users);
  write(K_SESSION, rec.uid);
  _user = userShape(rec);
  emitAuth();
  return _user;
}

export async function signIn({ email, password }) {
  email = String(email).trim().toLowerCase();
  const users = read(K_USERS, []);
  const rec = users.find((u) => u.email === email);
  if (!rec) throw new Error('No account found with that email.');
  const h = await sha256(rec.salt + ':' + password);
  if (h !== rec.hash) throw new Error('Incorrect password.');
  write(K_SESSION, rec.uid);
  _user = userShape(rec);
  emitAuth();
  return _user;
}

export async function signOutUser() {
  localStorage.removeItem(K_SESSION);
  _user = null;
  emitAuth();
}

export async function sendVerification() {
  // No real email in local mode — see devVerify() for the simulated click.
  return { simulated: true };
}

export async function resetPassword(email) {
  // Demo only: report success if the account exists.
  const exists = read(K_USERS, []).some((u) => u.email === String(email).trim().toLowerCase());
  if (!exists) throw new Error('No account found with that email.');
  return { simulated: true };
}

export async function reloadUser() { loadSession(); emitAuth(); return _user; }

// Local-only helper the UI uses to simulate clicking the email-verification link.
export async function devVerify() {
  if (!_user) return;
  const users = read(K_USERS, []);
  const rec = users.find((u) => u.uid === _user.uid);
  if (rec) { rec.emailVerified = true; write(K_USERS, users); _user = userShape(rec); emitAuth(); }
}

// ── Users (admin) ─────────────────────────────────────────────────────────────
export async function listUsers() {
  return read(K_USERS, []).map(userShape).sort((a, b) => a.email.localeCompare(b.email));
}

export async function setUserRole(uid, role) {
  const users = read(K_USERS, []);
  const rec = users.find((u) => u.uid === uid);
  if (!rec) throw new Error('User not found.');
  rec.role = role;
  write(K_USERS, users);
  if (_user && _user.uid === uid) { _user = userShape(rec); emitAuth(); }
  emitData();
}

// ── Questions ─────────────────────────────────────────────────────────────────
function nextHumanId() {
  const c = read(K_COUNTER, 0) + 1;
  write(K_COUNTER, c);
  return c;
}

function allQuestions() { return read(K_QUESTIONS, []); }
function saveQuestions(arr) { write(K_QUESTIONS, arr); emitData(); }

function requireUser() { if (!_user) throw new Error('Not signed in.'); return _user; }

export async function createQuestion(data) {
  const u = requireUser();
  const q = {
    id: newId(),
    humanId: nextHumanId(),
    tub: data.tub || '',
    subject: data.subject || '',
    type: data.type || '',
    subcat: data.subcat || '',
    questionText: data.questionText || '',
    answerLine: data.answerLine || '',
    choices: data.choices || { W: '', X: '', Y: '', Z: '' },
    mcAnswer: data.mcAnswer || '',
    mcAnswerText: data.mcAnswerText || '',
    difficulty: data.difficulty || null,
    source: data.source || '',
    imageUrl: data.imageUrl || '',
    writerUid: u.uid,
    writerName: data.writerName || u.displayName || u.email,
    writerInitials: (data.writerInitials || u.initials || '').toUpperCase(),
    status: 0,
    state: 'draft',
    history: [],
    suggestions: [],
    createdAt: now(),
    updatedAt: now(),
    finalizedAt: null,
  };
  const arr = allQuestions();
  arr.push(q);
  saveQuestions(arr);
  return q;
}

function mutate(id, fn) {
  const arr = allQuestions();
  const q = arr.find((x) => x.id === id);
  if (!q) throw new Error('Question not found.');
  fn(q);
  q.updatedAt = now();
  saveQuestions(arr);
  return q;
}

export async function updateDraft(id, patch) {
  return mutate(id, (q) => {
    if (q.state === 'finalized') throw new Error('Finalized questions can’t be edited.');
    Object.assign(q, patch);
  });
}

// Admin edit of any question (including finalized ones). Records a history entry
// so the change is auditable, and never changes the question's state.
export async function adminEdit(id, patch) {
  const u = requireUser();
  return mutate(id, (q) => {
    Object.assign(q, patch);
    q.history = q.history || [];
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'edited', comment: '', statusAt: q.status });
  });
}

// Edit of someone else's question by any approved member (mirrors firebase.js).
export async function peerEdit(id, patch) {
  const u = requireUser();
  const allowed = ['tub', 'subject', 'subcat', 'type', 'questionText', 'answerLine', 'choices', 'mcAnswer', 'mcAnswerText', 'difficulty', 'source', 'imageUrl'];
  return mutate(id, (q) => {
    for (const k of allowed) if (k in patch) q[k] = patch[k];
    q.history = q.history || [];
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'peer_edited', comment: '', statusAt: q.status });
  });
}

export async function deleteQuestion(id) {
  const arr = allQuestions().filter((x) => x.id !== id);
  saveQuestions(arr);
  return { removedFrom: await removeFromCompileDrafts(id) };
}

// Take a question out of every round draft it's placed in (mirrors firebase.js).
export async function removeFromCompileDrafts(id) {
  const u = requireUser();
  const arr = read(K_COMPILE, []);
  const names = [];
  for (const d of arr) {
    const slots = Array.isArray(d.slots) ? d.slots : [];
    if (!slots.some((s) => s.tu === id || s.b === id)) continue;
    d.slots = slots.map((s) => ({ ...s, tu: s.tu === id ? null : s.tu, b: s.b === id ? null : s.b }));
    Object.assign(d, { updatedAt: now(), updatedByUid: u.uid, updatedByName: u.displayName || u.email });
    names.push(d.name || 'Untitled draft');
  }
  if (names.length) { write(K_COMPILE, arr); emitCompile(); }
  const claims = read(K_CLAIMS, {});
  if (claims[id]) { delete claims[id]; write(K_CLAIMS, claims); }
  return names;
}

// ── Graveyard (soft-remove) ───────────────────────────────────────────────────
// Archiving takes a question out of the writing/review/finalized lists WITHOUT
// deleting it: the record (and its original `state`) is kept so it can be
// restored later. Removing a finalized question is admin-only — enforced in the
// UI and, for the firebase backend, in firestore.rules.
export async function archiveQuestion(id, reason) {
  const u = requireUser();
  mutate(id, (q) => {
    q.archived = true;
    q.archivedAt = now();
    q.archivedBy = u.uid;
    q.archivedByName = u.displayName || u.email;
    q.archivedReason = reason || '';
    q.history = q.history || [];
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'archived', comment: reason || '', statusAt: q.status });
  });
  return { removedFrom: await removeFromCompileDrafts(id) };
}

export async function restoreQuestion(id) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.archived = false;
    q.archivedAt = null;
    q.archivedBy = null;
    q.archivedReason = '';
    q.history = q.history || [];
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'restored', comment: '', statusAt: q.status });
  });
}

export async function submitForReview(id, patch = null) {
  const u = requireUser();
  return mutate(id, (q) => {
    if (patch) Object.assign(q, patch);
    q.status = (q.status || 0) + 1;
    q.state = 'in_review';
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'submitted', comment: '', statusAt: q.status });
  });
}

export async function requestChanges(id, comment) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.state = 'changes_requested';
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'changes_requested', comment: comment || '', statusAt: q.status });
  });
}

// Reviewer signs off on a question without requesting changes: bumps the review
// count (status) and keeps it in the queue for the next pass — a lighter-weight
// alternative to sending it back to the writer.
export async function approveReview(id, comment) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.status = (q.status || 0) + 1;
    q.state = 'in_review';
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'approved', comment: comment || '', statusAt: q.status });
  });
}

export async function finalize(id, comment) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.state = 'finalized';
    q.finalizedAt = now();
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'finalized', comment: comment || '', statusAt: q.status });
  });
}

// Admin reversal of finalize: sends the question back into the review queue
// (state in_review, status unchanged) and clears finalizedAt.
export async function unfinalize(id, comment) {
  const u = requireUser();
  return mutate(id, (q) => {
    if (q.state !== 'finalized') throw new Error('This question isn’t finalized.');
    q.state = 'in_review';
    q.finalizedAt = null;
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'unfinalized', comment: comment || '', statusAt: q.status });
  });
}

export async function addComment(id, comment) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'comment', comment: comment || '', statusAt: q.status });
  });
}

// ── Suggested edits (track-changes on text, MC choices, and difficulty) ───────
// payload may contain any of: baseText/proposedText, baseChoices/proposedChoices
// (only the changed slots), baseDifficulty/proposedDifficulty.
export async function addSuggestion(id, payload) {
  const u = requireUser();
  return mutate(id, (q) => {
    q.suggestions = q.suggestions || [];
    q.suggestions.push({
      id: newId(), byUid: u.uid, byName: u.displayName || u.email, at: now(),
      status: 'pending', ...payload,
    });
    q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'suggestion', comment: '', statusAt: q.status });
  });
}

// Applies an accepted suggestion onto the CURRENT question (which may have moved
// on since the suggestion was made) — text is re-applied as a merge so accepting
// suggestion A then B keeps both edits instead of the last one clobbering.
function applySuggestion(q, s) {
  if (s.proposedText != null) {
    const m = mergeEdit(s.baseText, s.proposedText, q.questionText);
    q.questionText = m.text;
  }
  if (s.proposedChoices) {
    q.choices = { ...(q.choices || {}) };
    for (const [slot, val] of Object.entries(s.proposedChoices)) q.choices[slot] = val;
  }
  if (s.proposedAnswerLine != null) {
    q.answerLine = mergeEdit(s.baseAnswerLine, s.proposedAnswerLine, q.answerLine).text;
  }
  if (s.proposedMcAnswer != null) q.mcAnswer = s.proposedMcAnswer;
  if (s.proposedDifficulty != null) q.difficulty = s.proposedDifficulty;
  // The correct MC choice keeps its natural-case wording (like the other
  // options); the ALL-CAPS reading is kept separately in mcAnswerText. Recompute
  // it whenever a suggestion changed the correct choice or its wording.
  q.mcAnswerText = (q.type === 'MC' && q.mcAnswer && q.choices?.[q.mcAnswer] != null)
    ? allCapsPreservingLatex(q.choices[q.mcAnswer]) : '';
}

export async function resolveSuggestion(id, sugId, action) {
  const u = requireUser();
  return mutate(id, (q) => {
    const s = (q.suggestions || []).find((x) => x.id === sugId);
    if (!s) throw new Error('Suggestion not found.');
    if (action === 'accept') {
      applySuggestion(q, s);
      s.status = 'accepted';
      q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'suggestion_accepted', comment: '', statusAt: q.status });
    } else if (action === 'reject') {
      s.status = 'rejected';
      q.history.push({ at: now(), byUid: u.uid, byName: u.displayName || u.email, action: 'suggestion_rejected', comment: '', statusAt: q.status });
    } else if (action === 'withdraw') {
      s.status = 'withdrawn';
    }
    s.resolvedBy = u.uid; s.resolvedAt = now();
  });
}

// ── Bulk import (CSV) → questions owned by `owner`, entering review ───────────
export async function bulkImport(questions, owner) {
  requireUser();
  const arr = allQuestions();
  const used = new Set(arr.map((q) => q.humanId));
  let counter = read(K_COUNTER, 0);
  const allocId = (preferred) => {
    if (preferred != null && !used.has(preferred)) { used.add(preferred); counter = Math.max(counter, preferred); return preferred; }
    do { counter += 1; } while (used.has(counter));
    used.add(counter); return counter;
  };
  const created = [];
  for (const data of questions) {
    const q = {
      id: newId(),
      humanId: allocId(data.csvId),
      tub: data.tub || '', subject: data.subject || '', type: data.type || '', subcat: data.subcat || '',
      questionText: data.questionText || '', answerLine: data.answerLine || '',
      choices: data.choices || { W: '', X: '', Y: '', Z: '' }, mcAnswer: data.mcAnswer || '',
      mcAnswerText: data.type === 'MC' && data.mcAnswer && data.choices?.[data.mcAnswer]
        ? allCapsPreservingLatex(data.choices[data.mcAnswer]) : '',
      difficulty: data.difficulty ?? null, source: data.source || '', imageUrl: data.imageUrl || '',
      writerUid: owner.uid, writerName: owner.displayName || owner.email,
      writerInitials: (data.writerInitials || owner.initials || '').toUpperCase(),
      status: 1, state: 'in_review',
      history: [{ at: now(), byUid: owner.uid, byName: owner.displayName || owner.email, action: 'imported', comment: 'Imported from spreadsheet', statusAt: 1 }],
      suggestions: [],
      createdAt: now(), updatedAt: now(), finalizedAt: null, imported: true,
    };
    arr.push(q); created.push(q);
  }
  write(K_COUNTER, counter);
  saveQuestions(arr);
  return created.length;
}

// Restore / merge a set of question records (used by backup restore).
export async function bulkUpsert(questions) {
  const arr = allQuestions();
  const byId = new Map(arr.map((q) => [q.id, q]));
  for (const q of questions) byId.set(q.id, q);
  const merged = [...byId.values()];
  write(K_COUNTER, Math.max(read(K_COUNTER, 0), merged.reduce((m, q) => Math.max(m, q.humanId || 0), 0)));
  saveQuestions(merged);
  return merged.length;
}

// ── Compile round drafts (shared) ─────────────────────────────────────────────
// Mirrors the firebase backend: one shared set of round drafts. Open tabs live in
// per-device UI state (the app keeps those in a separate localStorage key).
// ── One round per question: placement claims ─────────────────────────────────
// Before a question goes into a round draft, the person placing it claims it
// (compileClaims/{questionId} → { draftId, at }). Claiming is atomic, so two
// people can't both win the same question for different drafts, even within the
// second before either draft saves. A claim lapses on its own once its draft no
// longer holds the question: the draft is gone, or the person who claimed it
// has saved that draft since without the question. A save by someone else
// doesn't count — their copy may simply not include the new placement yet.
// Removing a question from a draft releases its claim right away (see
// releaseClaim); anything left over lapses after CLAIM_GRACE_MS.
const CLAIM_GRACE_MS = 10 * 60 * 1000;
function claimHolds(claim, draft, questionId) {
  if (!draft) return false;
  if ((draft.slots || []).some((s) => s.tu === questionId || s.b === questionId)) return true;
  const savedSinceByClaimer = (draft.updatedAt || 0) > (claim.at || 0) && !!claim.byUid && draft.updatedByUid === claim.byUid;
  return !savedSinceByClaimer && now() - (claim.at || 0) < CLAIM_GRACE_MS;
}
export async function claimForDraft(questionId, draftId) {
  const u = requireUser();
  const claims = read(K_CLAIMS, {});
  const c = claims[questionId];
  if (c && c.draftId && c.draftId !== draftId) {
    const draft = read(K_COMPILE, []).find((d) => d.id === c.draftId) || null;
    if (claimHolds(c, draft, questionId)) return { ok: false, draftName: draft.name || 'another draft' };
  }
  claims[questionId] = { draftId, at: now(), byUid: u.uid, byName: u.displayName || u.email };
  write(K_CLAIMS, claims);
  return { ok: true };
}

export async function releaseClaim(questionId, draftId) {
  const claims = read(K_CLAIMS, {});
  if (claims[questionId]?.draftId === draftId) { delete claims[questionId]; write(K_CLAIMS, claims); }
}

export async function saveCompileDraft(draft) {
  const u = requireUser();
  const arr = read(K_COMPILE, []);
  const existing = draft.id ? arr.find((d) => d.id === draft.id) : null;
  // As in firebase: an update writes only the fields given; a new draft gets all.
  const isNew = !existing;
  const data = {};
  for (const [k, dflt] of Object.entries({ name: 'Untitled draft', composition: [], slots: [], roundNumber: '' })) {
    if (isNew || draft[k] !== undefined) data[k] = draft[k] || dflt;
  }
  for (const k of ['shuffle', 'fullDoc']) if (isNew || draft[k] !== undefined) data[k] = draft[k] !== false;
  if (Number.isFinite(draft.order)) data.order = draft.order;
  if (typeof draft.exportOrder === 'string') data.exportOrder = draft.exportOrder;
  Object.assign(data, { updatedAt: now(), updatedByUid: u.uid, updatedByName: u.displayName || u.email });
  let rec;
  if (existing) { Object.assign(existing, data); rec = existing; }
  else {
    rec = { id: newId(), createdAt: now(), createdByUid: u.uid, createdByName: u.displayName || u.email, ...data };
    arr.push(rec);
  }
  write(K_COMPILE, arr);
  emitCompile();
  return { ...rec };
}

// Admin: save the shared draft order (mirrors firebase.js; doesn't touch updatedAt).
export async function reorderCompileDrafts(ids) {
  const arr = read(K_COMPILE, []);
  ids.forEach((id, i) => { const d = arr.find((x) => x.id === id); if (d) d.order = i; });
  write(K_COMPILE, arr);
  emitCompile();
}

// Restore round drafts from a backup: each saved draft replaces the current one
// with the same id (or comes back if it was deleted); drafts made since the
// backup are left alone. Mirrors firebase.js.
export async function restoreCompileDrafts(drafts) {
  if (!drafts.length) return 0;
  const arr = read(K_COMPILE, []);
  const byId = new Map(arr.map((d) => [d.id, d]));
  for (const d of drafts) byId.set(d.id, structuredClone(d));
  write(K_COMPILE, [...byId.values()]);
  emitCompile();
  return drafts.length;
}

// Admin: freeze / unfreeze a round. A frozen round can't be changed (by anyone)
// until an admin unfreezes it — the app enforces that. Only the freeze fields
// change, not updatedAt, so freezing never looks like an edit to the contents.
export async function setCompileDraftFrozen(id, frozen) {
  const u = requireUser();
  const arr = read(K_COMPILE, []);
  const d = arr.find((x) => x.id === id);
  if (!d) throw new Error('That round draft no longer exists.');
  Object.assign(d, frozenFields(u, frozen));
  write(K_COMPILE, arr);
  emitCompile();
  return { ...d };
}
function frozenFields(u, frozen) {
  return frozen
    ? { frozen: true, frozenAt: now(), frozenByUid: u.uid, frozenByName: u.displayName || u.email }
    : { frozen: false, frozenAt: null, frozenByUid: null, frozenByName: null, unfrozenAt: now(), unfrozenByName: u.displayName || u.email };
}

export async function deleteCompileDraft(id) {
  write(K_COMPILE, read(K_COMPILE, []).filter((d) => d.id !== id));
  emitCompile();
}

export function watchCompileDrafts(cb) {
  const run = () => cb(read(K_COMPILE, []).slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)));
  compileListeners.add(run);
  run();
  return () => compileListeners.delete(run);
}

// Live subscription to a single question (for open suggestion panels).
export function watchOne(id, cb) {
  const run = () => cb(allQuestions().find((q) => q.id === id) || null);
  dataListeners.add(run);
  run();
  return () => dataListeners.delete(run);
}

// Filtered live subscription. filter keys: mine, excludeWriter, finalized,
// states[], archived (only graveyard), includeArchived (keep archived in the
// results). By default archived questions are hidden from every list.
export function watchQuestions(filter, cb) {
  const run = () => {
    const u = _user;
    let arr = allQuestions();
    if (filter.archived) arr = arr.filter((q) => q.archived);
    else if (!filter.includeArchived) arr = arr.filter((q) => !q.archived);
    if (filter.mine && u) arr = arr.filter((q) => q.writerUid === u.uid);
    if (filter.excludeWriter && u && CONFIG.hideOwnQuestionsFromReviewer) arr = arr.filter((q) => q.writerUid !== u.uid);
    if (filter.finalized) arr = arr.filter((q) => q.state === 'finalized');
    if (filter.states) arr = arr.filter((q) => filter.states.includes(q.state));
    arr = arr.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    cb(arr);
  };
  dataListeners.add(run);
  run();
  return () => dataListeners.delete(run);
}

export const meta = { kind: 'local' };
