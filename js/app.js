// ────────────────────────────────────────────────────────────────────────────
//  Main application: bootstrap, auth screens, router, and the five views
//  (Write, My Questions, Review Queue, Finalized, Admin).
// ────────────────────────────────────────────────────────────────────────────

import { CONFIG } from './config.js';
import { initStore, S as rawS, backendKind } from './store/index.js';
import { guardStore, frozenDraftHolding, frozenQuestionMessage, isFrozen, draftLabel } from './freeze.js';
import * as T from './taxonomy.js';
import { validateLatex, validateQuestion, renderInto, renderMixedToString, allCapsPreservingLatex, escapeHtml } from './latex.js';
import { findDuplicates, diffToHtml, hasChanges, checkFormat, mergeEdit } from './text.js';
import { csvToQuestions } from './csv.js';
import * as Backup from './backup.js';
import { EXPORT_ORDERS, exportOrderOf, fixedOrder } from './order.js';
import { parseRoundTex, mossToRound } from './texround.js';
import { readZip, makeZip } from './zip.js';
import {
  el, clear, fillSelect, toast, modal, confirmDialog, promptDialog, fmtDate, stateBadge, debounce, STATE_META,
} from './ui.js';

const app = { user: null, unsub: null, allQuestions: [], allUnsub: null, allDrafts: [], draftsUnsub: null };
// The backend, wrapped so nothing can change a frozen round or the questions in
// it (see js/freeze.js). Frozen state comes from the session-long drafts feed.
let _guardedStore = null;
const S = () => _guardedStore || (_guardedStore = guardStore(rawS(), () => app.allDrafts));

// The frozen round holding question `q`, or null.
const frozenRoundOf = (q) => (q ? frozenDraftHolding(app.allDrafts, q.id) : null);
// Instead of an editor, show a frozen question read-only with an explanation.
// Returns true when `q` is frozen (the caller should stop).
function frozenGate(q) {
  const d = frozenRoundOf(q);
  if (!d) return false;
  modal(`Question #${q.humanId} · frozen`, el('div', {}, [
    el('div', { class: 'frozen-banner' }, [el('strong', { text: '🔒 Frozen. ' }), el('span', { text: frozenQuestionMessage(d) })]),
    questionDetail(q),
  ]), { wide: true });
  return true;
}
// For small dialogs: toast instead. Returns true when frozen.
function frozenToast(q) {
  const d = frozenRoundOf(q);
  if (d) toast(frozenQuestionMessage(d), 'warn');
  return !!d;
}
const view = () => document.getElementById('view');
const ROUTES = ['write', 'mine', 'mine-finalize', 'review', 'finalized', 'stats', 'graveyard', 'compile', 'converter', 'admin'];

// Questions that still count as "live" — everything not moved to the Graveyard.
// The global feed keeps archived questions (so they stay backed up); dedupe and
// statistics work off this filtered view instead.
const activeQuestions = () => (app.allQuestions || []).filter((q) => !q.archived);

// ── Bootstrap ─────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', boot);

// Turn raw Firebase/JS errors into a short, actionable message.
function explainError(err) {
  const code = (err && (err.code || err.name)) || '';
  const hints = {
    'permission-denied': 'Database permission denied — publish firestore.rules and make sure your account is approved.',
    'unavailable': 'Can’t reach Firestore — is the database created in the Firebase console?',
    'not-found': 'Firestore database not found — create it in the Firebase console.',
    'failed-precondition': 'Firestore isn’t ready (create the database in the console).',
    'resource-exhausted': 'Firestore quota exceeded for now.',
    'auth/operation-not-allowed': 'Enable this sign-in provider under Firebase → Authentication → Sign-in method.',
    'auth/unauthorized-domain': 'Add this site’s domain under Firebase → Authentication → Settings → Authorized domains.',
    'auth/network-request-failed': 'Network error reaching Firebase (check your connection / domain).',
    'auth/email-already-in-use': 'That email already has an account — try signing in instead.',
    'auth/invalid-email': 'That email address looks invalid.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/user-not-found': 'No account found with that email.',
    'auth/wrong-password': 'Incorrect password.',
    'auth/too-many-requests': 'Too many attempts — wait a moment and try again.',
    'auth/account-exists-with-different-credential': 'This email already has an account. Sign in with your password first, then use “Link Google account”.',
    'auth/credential-already-in-use': 'That Google account is already linked to another user.',
    'auth/provider-already-linked': 'Google is already linked. Sign out, then choose “Continue with Google”.',
    'auth/popup-blocked': 'Your browser blocked the Google sign-in popup. Allow popups for this site and try again.',
    'auth/popup-closed-by-user': 'Google sign-in was canceled before it finished.',
  };
  return hints[code] || (err && err.message) || String(err);
}

async function boot() {
  document.title = CONFIG.appName;
  document.getElementById('brand-name').textContent = CONFIG.appName;
  // Safety net: surface any otherwise-silent async failure from a button handler.
  window.addEventListener('unhandledrejection', (e) => {
    console.error('Unhandled error:', e.reason);
    toast(explainError(e.reason), 'error');
  });

  if (backendKind() === 'firebase' && !CONFIG.firebase.apiKey) {
    renderFatal('Firebase is selected but not configured. Open js/config.js and paste your Firebase web-app config (or set backend to "local" to use the demo).');
    return;
  }

  try {
    await initStore();
  } catch (e) {
    renderFatal('Could not initialize the backend: ' + e.message);
    return;
  }

  S().onAuthChange((user) => { app.user = user; render(); });
  window.addEventListener('hashchange', () => { if (isReady()) routeTo(currentRoute()); });
}

const APPROVED_ROLES = ['writer', 'reviewer', 'admin'];
function isApprovedRole(role) { return APPROVED_ROLES.includes(role); }
function isReady() {
  return app.user && (!CONFIG.requireEmailVerification || app.user.emailVerified) && isApprovedRole(app.user.role);
}
function currentRoute() {
  const r = (location.hash || '').replace(/^#\/?/, '');
  return ROUTES.includes(r) ? r : 'write';
}
function navigate(r) { location.hash = '#/' + r; }

function cleanupSub() { if (app.unsub) { try { app.unsub(); } catch {} app.unsub = null; } }

// A session-long subscription to ALL questions, powering duplicate detection and
// periodic backups, plus one to the compiled round drafts so backups include
// them. Started once the user is ready; torn down on sign-out.
let _backupStarted = false;
function startGlobal() {
  if (app.allUnsub) return;
  app.allUnsub = S().watchQuestions({ includeArchived: true }, (rows) => {
    app.allQuestions = rows;
    app.allLoaded = true;
    Backup.markDirty();
    document.dispatchEvent(new CustomEvent('sbq-allquestions'));
  });
  app.draftsUnsub = S().watchCompileDrafts((rows) => {
    app.allDrafts = rows;
    Backup.markDirty();
  });
  if (!_backupStarted) { Backup.start(() => app.allQuestions, () => app.allDrafts); _backupStarted = true; }
}
function stopGlobal() {
  if (app.allUnsub) { try { app.allUnsub(); } catch {} app.allUnsub = null; }
  if (app.draftsUnsub) { try { app.draftsUnsub(); } catch {} app.draftsUnsub = null; }
  app.allDrafts = [];
  Backup.stop(); _backupStarted = false;
  app.allQuestions = [];
  app.allLoaded = false;
}

// Views filter the session-wide question list in memory instead of opening their
// own Firestore listeners: every new listener re-reads its whole result set from
// the server, so per-view listeners billed a full collection read on each route
// change. Same filter semantics as store/firebase.js watchQuestions().
function watchQuestions(filter, cb) {
  const run = () => {
    if (!app.allLoaded) return; // the global listener's first snapshot will call us
    const u = app.user;
    let arr = app.allQuestions;
    if (filter.archived) arr = arr.filter((q) => q.archived === true);
    else if (!filter.includeArchived) arr = arr.filter((q) => !q.archived);
    if (filter.mine && u) arr = arr.filter((q) => q.writerUid === u.uid);
    if (filter.excludeWriter && u && CONFIG.hideOwnQuestionsFromReviewer) arr = arr.filter((q) => q.writerUid !== u.uid);
    if (filter.finalized) arr = arr.filter((q) => q.state === 'finalized');
    else if (filter.states) arr = arr.filter((q) => filter.states.includes(q.state));
    cb(arr.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)));
  };
  document.addEventListener('sbq-allquestions', run);
  run();
  return () => document.removeEventListener('sbq-allquestions', run);
}

// ── Top-level render ───────────────────────────────────────────────────────────
function render() {
  cleanupSub();
  renderHeader();
  if (!app.user) { stopGlobal(); renderAuth(); return; }
  if (CONFIG.requireEmailVerification && !app.user.emailVerified) { stopGlobal(); renderVerify(); return; }
  if (!isApprovedRole(app.user.role)) { stopGlobal(); renderPending(); return; }
  startGlobal();
  routeTo(currentRoute());
}

// Cached count of users awaiting approval, shown as a badge on the Admin tab.
let _pending = { at: 0, n: 0 };
function invalidatePending() { _pending.at = 0; }
async function updateAdminBadge(anchor) {
  try {
    if (Date.now() - _pending.at > 120000) { // reads the whole users collection
      const us = await S().listUsers();
      _pending = { at: Date.now(), n: us.filter((u) => u.role === 'pending').length };
    }
    if (_pending.n > 0 && anchor.isConnected) anchor.appendChild(el('span', { class: 'nav-badge', text: String(_pending.n) }));
  } catch {}
}

function renderHeader() {
  const bar = document.getElementById('topbar');
  clear(bar);
  const left = el('div', { class: 'brand' }, [
    el('span', { class: 'brand-mark', text: 'Σ' }),
    el('span', { id: 'brand-name', text: CONFIG.appName }),
  ]);
  bar.appendChild(left);

  if (isReady()) {
    const tabs = [
      ['write', '✎ Write'],
      ['mine', '◳ My Questions'],
    ];
    // Admins get a lane to sort through and sign off on their own submitted
    // questions (self-finalizing is admin-only).
    if (app.user.role === 'admin') tabs.push(['mine-finalize', '✔ Finalize Mine']);
    tabs.push(
      ['review', '⚖ Review Queue'],
      ['finalized', '★ Finalized'],
      ['stats', '𝛴 Statistics'],
      ['graveyard', '🪦 Graveyard'],
    );
    tabs.push(['compile', '📄 Compile']);
    tabs.push(['converter', '⇄ Converter']);
    if (app.user.role === 'admin') tabs.push(['admin', '⚙ Admin']);
    const nav = el('nav', { class: 'tabs' });
    const cur = currentRoute();
    let adminAnchor = null;
    for (const [r, label] of tabs) {
      const a = el('a', { class: 'tab' + (r === cur ? ' active' : ''), href: '#/' + r, text: label });
      if (r === 'admin') adminAnchor = a;
      nav.appendChild(a);
    }
    bar.appendChild(nav);
    if (adminAnchor) updateAdminBadge(adminAnchor);
  }

  if (app.user) {
    const roleTag = app.user.role !== 'writer' ? el('span', { class: 'role-tag', text: app.user.role }) : null;
    const linkGoogle = backendKind() === 'firebase' && S().linkGoogleAccount && !app.user.providerIds?.includes('google.com')
      ? el('button', { class: 'btn ghost sm', text: 'Link Google', onclick: async (ev) => {
          ev.target.disabled = true;
          try { await S().linkGoogleAccount(); toast('Google linked. You can now sign in with Google.', 'success'); }
          catch (e) { toast(explainError(e), 'error'); }
          finally { if (ev.target.isConnected) ev.target.disabled = false; }
        } })
      : null;
    const menu = el('div', { class: 'usermenu' }, [
      roleTag,
      el('span', { class: 'user-email', text: app.user.email }),
      linkGoogle,
      el('button', { class: 'btn ghost sm', text: 'Sign out', onclick: async () => { await S().signOutUser(); navigate('write'); } }),
    ]);
    bar.appendChild(menu);
  }
}

function renderFatal(msg) {
  document.getElementById('topbar').innerHTML = '';
  clear(view()).appendChild(el('div', { class: 'card center-card' }, [
    el('h2', { text: 'Setup needed' }),
    el('p', { text: msg }),
  ]));
}

// ── Auth screens ────────────────────────────────────────────────────────────────
function renderAuth() {
  const host = clear(view());
  let mode = 'in'; // 'in' | 'up'

  const card = el('div', { class: 'card auth-card' });
  const draw = () => {
    clear(card);
    card.appendChild(el('div', { class: 'auth-tabs' }, [
      el('button', { class: 'auth-tab' + (mode === 'in' ? ' active' : ''), text: 'Sign in', onclick: () => { mode = 'in'; draw(); } }),
      el('button', { class: 'auth-tab' + (mode === 'up' ? ' active' : ''), text: 'Create account', onclick: () => { mode = 'up'; draw(); } }),
    ]));

    const email = el('input', { class: 'inp', type: 'email', placeholder: 'you@example.com', autocomplete: 'email' });
    const pw = el('input', { class: 'inp', type: 'password', placeholder: 'Password', autocomplete: mode === 'up' ? 'new-password' : 'current-password' });
    const name = el('input', { class: 'inp', placeholder: 'Display name (e.g. Harini A.)' });
    const initials = el('input', { class: 'inp', placeholder: 'Writer initials (e.g. HA)', maxLength: 5 });
    const msg = el('div', { class: 'form-msg' });

    const google = backendKind() === 'firebase' && S().signInWithGoogle
      ? el('button', { class: 'btn ghost block', text: 'Continue with Google', onclick: async (ev) => {
          msg.className = 'form-msg'; msg.textContent = ''; ev.target.disabled = true;
          try { await S().signInWithGoogle(); }
          catch (e) { msg.className = 'form-msg error'; msg.textContent = explainError(e); }
          finally { if (ev.target.isConnected) ev.target.disabled = false; }
        } })
      : null;

    const fields = [field('Email', email), field('Password', pw)];
    if (mode === 'up') { fields.push(field('Display name', name), field('Initials', initials)); }

    const submit = el('button', { class: 'btn primary block', text: mode === 'in' ? 'Sign in' : 'Create account' });
    const doIt = async () => {
      msg.className = 'form-msg';
      msg.textContent = '';
      submit.disabled = true;
      try {
        if (mode === 'in') await S().signIn({ email: email.value, password: pw.value });
        else {
          await S().signUp({ email: email.value, password: pw.value, displayName: name.value, initials: initials.value });
          if (CONFIG.requireEmailVerification) toast('Account created — check your email to verify.', 'success');
        }
      } catch (e) {
        msg.className = 'form-msg error';
        msg.textContent = explainError(e);
      } finally { submit.disabled = false; }
    };
    submit.addEventListener('click', doIt);
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') doIt(); });

    const forgot = el('button', {
      class: 'linklike', text: 'Forgot password?', onclick: async () => {
        if (!email.value) { msg.className = 'form-msg error'; msg.textContent = 'Enter your email first.'; return; }
        try { await S().resetPassword(email.value); msg.className = 'form-msg success'; msg.textContent = 'Password reset email sent (if the account exists).'; }
        catch (e) { msg.className = 'form-msg error'; msg.textContent = e.message; }
      },
    });

    card.appendChild(el('div', { class: 'auth-body' }, [
      google,
      google ? el('div', { class: 'auth-divider', text: 'or use email and password' }) : null,
      ...fields, msg, submit, mode === 'in' ? forgot : null,
    ]));
  };
  draw();

  host.appendChild(el('div', { class: 'auth-wrap' }, [
    el('div', { class: 'auth-hero' }, [
      el('h1', { text: CONFIG.appName }),
      el('p', { text: 'Write, review, and finalize Science Bowl questions — with LaTeX checking and a structured review workflow.' }),
      backendKind() === 'local' ? el('p', { class: 'demo-note', text: 'Demo mode: accounts live only in this browser. Edit js/config.js to connect Firebase for real, secure, shared accounts.' }) : null,
    ]),
    card,
  ]));
}

function renderVerify() {
  const host = clear(view());
  const msg = el('div', { class: 'form-msg' });
  const actions = el('div', { class: 'col-gap' });

  if (backendKind() === 'firebase' && S().linkGoogleAccount && !app.user.providerIds?.includes('google.com')) {
    actions.appendChild(el('button', {
      class: 'btn primary', text: 'Link Google account', onclick: async (ev) => {
        ev.target.disabled = true; msg.className = 'form-msg'; msg.textContent = '';
        try {
          const beforeUid = app.user.uid;
          const user = await S().linkGoogleAccount();
          if (user?.uid !== beforeUid) throw new Error('Account identity changed unexpectedly.');
          msg.className = 'form-msg success';
          msg.textContent = 'Google linked successfully. If this screen remains, sign out and choose “Continue with Google”.';
        } catch (e) { msg.className = 'form-msg error'; msg.textContent = explainError(e); }
        finally { if (ev.target.isConnected) ev.target.disabled = false; }
      },
    }));
  }

  actions.appendChild(el('button', {
    class: 'btn ghost', text: 'I have verified — refresh', onclick: async () => {
      await S().reloadUser();
      if (!app.user?.emailVerified) { msg.className = 'form-msg error'; msg.textContent = 'Still not verified. Click the link in your email, then try again.'; }
    },
  }));
  actions.appendChild(el('button', {
    class: 'btn ghost', text: 'Resend verification email', onclick: async () => {
      try { await S().sendVerification(); msg.className = 'form-msg success'; msg.textContent = 'Verification email sent.'; }
      catch (e) { msg.className = 'form-msg error'; msg.textContent = e.message; }
    },
  }));
  // Demo-only shortcut.
  if (S().devVerify) {
    actions.appendChild(el('button', {
      class: 'btn primary', text: '(Demo) Simulate clicking the email link', onclick: async () => { await S().devVerify(); },
    }));
  }

  host.appendChild(el('div', { class: 'card center-card' }, [
    el('h2', { text: 'Verify your email' }),
    el('p', { html: `We sent a verification link to <strong>${app.user.email}</strong>. Verify it to start writing and reviewing.` }),
    backendKind() === 'firebase' ? el('p', { class: 'muted sm', text: 'Berkeley account? Link the matching Google account to verify without an email link while keeping this account’s questions and role.' }) : null,
    el('p', { class: 'muted sm', text: 'If the link says “expired or already used”, your mail provider may have pre-opened it — you might already be verified, so try “I have verified — refresh” first.' }),
    actions, msg,
    el('button', { class: 'linklike', text: 'Sign out', style: 'margin-top:14px', onclick: () => S().signOutUser() }),
  ]));
}

function renderPending() {
  const host = clear(view());
  const declined = app.user.role === 'rejected';
  const msg = el('div', { class: 'form-msg' });
  const actions = el('div', { class: 'col-gap' });
  if (!declined) {
    actions.appendChild(el('button', {
      class: 'btn primary', text: 'Check again', onclick: async () => {
        await S().reloadUser();
        if (!isApprovedRole(app.user?.role)) { msg.className = 'form-msg'; msg.textContent = 'Still waiting — an admin hasn’t approved your account yet.'; }
      },
    }));
  }
  actions.appendChild(el('button', { class: 'btn ghost', text: 'Sign out', onclick: () => S().signOutUser() }));

  host.appendChild(el('div', { class: 'card center-card' }, [
    el('div', { class: 'gate-icon', text: declined ? '⛔' : '⏳' }),
    el('h2', { text: declined ? 'Access not granted' : 'Waiting for approval' }),
    declined
      ? el('p', { html: `An administrator declined access for <strong>${app.user.email}</strong>. If you think this is a mistake, contact an admin.` })
      : el('p', { html: `Your account <strong>${app.user.email}</strong> is verified and is now waiting for an administrator to approve it. You’ll get access as soon as they do.` }),
    actions, msg,
  ]));
}

function field(label, input) {
  return el('label', { class: 'field' }, [el('span', { class: 'field-label', text: label }), input]);
}

// ── Router ────────────────────────────────────────────────────────────────────
function routeTo(route) {
  cleanupSub();
  renderHeader();
  switch (route) {
    case 'write': return viewWrite();
    case 'mine': return viewMine();
    case 'mine-finalize': return app.user.role === 'admin' ? viewMineFinalize() : viewMine();
    case 'review': return viewReview();
    case 'finalized': return viewFinalized();
    case 'stats': return viewStats();
    case 'graveyard': return viewGraveyard();
    case 'compile': return viewCompile();
    case 'converter': return viewConverter();
    case 'admin': return app.user.role === 'admin' ? viewAdmin() : viewWrite();
    default: return viewWrite();
  }
}

// ── Reusable question form ───────────────────────────────────────────────────────
function buildQuestionForm(initial = {}) {
  const tub = el('select', { class: 'inp' });
  fillSelect(tub, T.TUB, { value: (x) => x.value, label: (x) => x.label, selected: initial.tub, placeholder: 'Select…' });

  const subject = el('select', { class: 'inp' });
  fillSelect(subject, T.SUBJECTS, { selected: initial.subject, placeholder: 'Select…' });

  const subcat = el('select', { class: 'inp' });
  const fillSub = (subj, sel) => fillSelect(subcat, T.subcatsFor(subj), { selected: sel, placeholder: subj ? 'Select…' : 'Pick a subject first' });
  fillSub(initial.subject, initial.subcat);
  subject.addEventListener('change', () => fillSub(subject.value, null));

  const type = el('select', { class: 'inp' });
  fillSelect(type, T.TYPES, { value: (x) => x.value, label: (x) => x.label, selected: initial.type, placeholder: 'Select…' });

  const difficulty = el('select', { class: 'inp' });
  fillSelect(difficulty, T.DIFFICULTIES, { value: (x) => x.value, label: (x) => x.label, selected: initial.difficulty, placeholder: 'Select…' });

  const source = el('input', { class: 'inp', value: initial.source || '', placeholder: 'Optional: URL or citation' });
  const writerName = el('input', { class: 'inp', value: initial.writerName ?? app.user?.displayName ?? '' });
  const writerInitials = el('input', { class: 'inp', value: initial.writerInitials ?? app.user?.initials ?? '', maxLength: 5, placeholder: 'e.g. HA' });

  // Question text + live preview + validation.
  const qText = el('textarea', { class: 'inp mono', rows: 5, value: initial.questionText || '', placeholder: 'Question text. LaTeX OK: $\\rho(r)$, \\textbf{bold}, \\ce{H2O}, $^\\circ$C, \\pron{pruh-NUN-see-AY-shun} …' });
  const qPreview = el('div', { class: 'preview' });
  const qStatus = el('div', { class: 'val-status' });

  // Short answer.
  const answerLine = el('input', { class: 'inp mono', value: initial.answerLine || '', placeholder: 'Accepted answer(s)' });
  const answerPreview = el('div', { class: 'preview sm' });
  const saWrap = el('div', { class: 'subsection' }, [
    field('Answer line (SA)', answerLine), labeled('Preview', answerPreview),
  ]);

  // Multiple choice.
  const choiceInputs = {}; const choicePreviews = {};
  const mcRows = el('div', { class: 'mc-grid' });
  for (const slot of T.MC_SLOTS) {
    const inp = el('input', { class: 'inp mono', value: initial.choices?.[slot] || '', placeholder: `Choice ${slot}` });
    const prev = el('div', { class: 'preview sm' });
    choiceInputs[slot] = inp; choicePreviews[slot] = prev;
    mcRows.appendChild(el('div', { class: 'mc-row' }, [el('span', { class: 'mc-slot', text: slot }), el('div', { class: 'mc-fields' }, [inp, prev])]));
  }
  const mcAnswer = el('select', { class: 'inp' });
  fillSelect(mcAnswer, T.MC_SLOTS, { selected: initial.mcAnswer, placeholder: 'Which choice is correct?' });
  const mcWrap = el('div', { class: 'subsection' }, [el('h4', { text: 'Choices' }), mcRows, field('Correct answer (MC)', mcAnswer)]);

  // Visual Bonus: image link (Google Slides). Shown only for VB, which is always SA.
  const imageUrl = el('input', { class: 'inp', value: initial.imageUrl || '', placeholder: 'https://docs.google.com/presentation/d/…' });
  const vbWrap = el('div', { class: 'subsection' }, [
    field('Image link (Google Slides)', imageUrl),
    el('div', { class: 'muted sm', text: 'Write every part (1., 2., …) in the question text, and the answers to every part in the answer line.' }),
  ]);

  const setType = () => {
    const t = type.value;
    saWrap.style.display = t === 'SA' ? '' : 'none';
    mcWrap.style.display = t === 'MC' ? '' : 'none';
  };
  const setTub = () => {
    const vb = tub.value === 'VB';
    vbWrap.style.display = vb ? '' : 'none';
    if (vb) { type.value = 'SA'; setType(); }
    type.disabled = vb;
  };
  type.addEventListener('change', setType);
  tub.addEventListener('change', setTub);
  setType();
  setTub();

  // Live previews + validation.
  const showVal = () => {
    const res = validateLatex(qText.value, { allowEmpty: true });
    clear(qStatus);
    if (!qText.value.trim()) { qStatus.className = 'val-status'; return; }
    if (res.ok) { qStatus.className = 'val-status ok'; qStatus.textContent = '✓ LaTeX looks valid'; }
    else { qStatus.className = 'val-status bad'; qStatus.appendChild(el('span', { text: '✕ ' + res.errors[0] })); }
  };
  // Duplicate detection panel.
  const dupHost = el('div', { class: 'dup-host' });
  const updateDupes = () => {
    const matches = findDuplicates(qText.value, activeQuestions(), { threshold: CONFIG.duplicate.show, excludeId: initial.id || null, limit: 4 });
    clear(dupHost);
    if (!matches.length) return;
    dupHost.appendChild(el('div', { class: 'dup-box' }, [
      el('div', { class: 'dup-title', text: `⚠ ${matches.length} possible duplicate${matches.length > 1 ? 's' : ''} already in the bank` }),
      ...matches.map(({ q, score }) => el('div', { class: 'dup-item' }, [
        el('span', { class: 'dup-score', text: Math.round(score * 100) + '%' }),
        el('span', { class: 'dup-id', text: '#' + q.humanId }),
        stateBadge(q.state),
        el('span', { class: 'dup-text', html: renderMixedToString(q.questionText).slice(0, 200) }),
        el('button', { class: 'btn ghost xs', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
      ])),
    ]));
  };

  const liveQ = debounce(() => { renderInto(qPreview, qText.value); showVal(); updateDupes(); }, 250);
  qText.addEventListener('input', liveQ);
  answerLine.addEventListener('input', debounce(() => renderInto(answerPreview, answerLine.value), 200));
  for (const slot of T.MC_SLOTS) {
    choiceInputs[slot].addEventListener('input', debounce(() => renderInto(choicePreviews[slot], choiceInputs[slot].value), 200));
  }
  // initial paint
  renderInto(qPreview, qText.value); showVal(); updateDupes();
  renderInto(answerPreview, answerLine.value);
  for (const slot of T.MC_SLOTS) renderInto(choicePreviews[slot], choiceInputs[slot].value);

  const node = el('div', { class: 'qform' }, [
    el('div', { class: 'grid-4' }, [
      field('Toss-Up / Bonus', tub), field('Subject', subject), field('Subcategory', subcat), field('Type', type),
    ]),
    field('Question text', qText),
    el('div', { class: 'preview-wrap' }, [el('div', { class: 'preview-label', text: 'Live preview' }), qPreview, qStatus]),
    dupHost,
    vbWrap, saWrap, mcWrap,
    el('div', { class: 'grid-3' }, [
      field('Difficulty', difficulty), field('Writer name', writerName), field('Writer initials', writerInitials),
    ]),
    field('Source', source),
  ]);

  const collect = () => ({
    tub: tub.value, subject: subject.value, subcat: subcat.value, type: type.value,
    questionText: qText.value, answerLine: answerLine.value,
    choices: Object.fromEntries(T.MC_SLOTS.map((s) => [s, choiceInputs[s].value])),
    mcAnswer: mcAnswer.value,
    difficulty: difficulty.value ? Number(difficulty.value) : null,
    source: source.value, writerName: writerName.value, writerInitials: writerInitials.value,
    imageUrl: tub.value === 'VB' ? imageUrl.value.trim() : '',
  });

  // Push field values into the live form (used to merge an accepted suggestion
  // into the author's in-progress edits) and refresh the affected previews.
  const set = (patch = {}) => {
    if ('type' in patch) { type.value = patch.type || ''; setType(); }
    if ('questionText' in patch) { qText.value = patch.questionText || ''; renderInto(qPreview, qText.value); showVal(); updateDupes(); }
    if ('answerLine' in patch) { answerLine.value = patch.answerLine || ''; renderInto(answerPreview, answerLine.value); }
    if (patch.choices) {
      for (const slot of T.MC_SLOTS) if (slot in patch.choices) {
        choiceInputs[slot].value = patch.choices[slot] || '';
        renderInto(choicePreviews[slot], choiceInputs[slot].value);
      }
    }
    if ('mcAnswer' in patch) mcAnswer.value = patch.mcAnswer || '';
    if ('difficulty' in patch) difficulty.value = patch.difficulty != null ? String(patch.difficulty) : '';
  };

  return { node, collect, set };
}

function labeled(label, node) {
  return el('div', { class: 'field' }, [el('span', { class: 'field-label', text: label }), node]);
}

// Required-field + LaTeX validation. Returns array of error strings.
function validateForm(d) {
  const errors = [];
  if (!d.tub) errors.push('Choose Toss-Up, Bonus or Visual Bonus.');
  if (!d.subject) errors.push('Choose a subject.');
  if (!d.subcat) errors.push('Choose a subcategory.');
  if (!d.type) errors.push('Choose a type (MC or SA).');
  if (d.tub === 'VB' && d.type !== 'SA') errors.push('A Visual Bonus must be Short Answer.');
  if (d.tub === 'VB' && !T.isGoogleSlidesLink(d.imageUrl)) errors.push('Add a Google Slides link (https://docs.google.com/presentation/…) for the Visual Bonus image.');
  if (!d.difficulty) errors.push('Choose a difficulty.');
  if (!d.questionText.trim()) errors.push('Question text is empty.');
  if (d.type === 'SA' && !d.answerLine.trim()) errors.push('Provide an answer line.');
  if (d.type === 'MC') {
    for (const s of T.MC_SLOTS) if (!d.choices[s]?.trim()) errors.push(`Choice ${s} is empty.`);
    if (!d.mcAnswer) errors.push('Select which choice (W/X/Y/Z) is correct.');
  }
  const v = validateQuestion(d);
  errors.push(...v.errors);
  return errors;
}

function errorBox(errors) {
  return el('div', { class: 'err-box' }, [
    el('strong', { text: errors.length === 1 ? '1 issue to fix:' : `${errors.length} issues to fix:` }),
    el('ul', {}, errors.map((e) => el('li', { text: e }))),
  ]);
}

// Auto-formatting applied on save/submit. The correct MC choice keeps its
// natural-case wording (identical styling to the other options); a separate
// ALL-CAPS reading of it (LaTeX preserved) is stored in `mcAnswerText` for the
// answer key. Returns a new data object; never mutates the original.
function applyAutoFormat(data) {
  const out = { ...data, choices: { ...(data.choices || {}) } };
  out.mcAnswerText = (out.type === 'MC' && out.mcAnswer && out.choices[out.mcAnswer])
    ? allCapsPreservingLatex(out.choices[out.mcAnswer]) : '';
  return out;
}

// Static list of conventions, shown as a checklist in the reminder box.
const CONVENTIONS = [
  'Multiple-choice stems include “which of the following”.',
  'In MC options, capitalize only the first word and proper nouns.',
  'All choices — including the correct one — keep their natural casing; a separate ALL-CAPS reading of the correct answer is saved automatically for the answer key.',
  'List questions: “Identify/Select/Rank all of the following <number> … that are <TRUE/…>: 1) …; 2) …; 3) .”',
  'Pronunciations use \\pron{…} → renders as a bold-italic [guide].',
];

// Reminder box shown before submitting. Applies auto-format, runs the format
// checkers, shows possible duplicates + the conventions checklist, and resolves
// to the (formatted) data to save, or null if the writer backs out.
function preSubmit(rawData, { excludeId = null, verb = 'Submit' } = {}) {
  const data = applyAutoFormat(rawData);
  const warnings = checkFormat(data);
  const dups = findDuplicates(data.questionText, activeQuestions(), { threshold: CONFIG.duplicate.confirm, excludeId, limit: 3 });

  return new Promise((resolve) => {
    const sections = [];

    if (warnings.length) {
      sections.push(el('div', { class: 'remind-block warn' }, [
        el('h4', { text: `⚠ ${warnings.length} formatting thing${warnings.length > 1 ? 's' : ''} to double-check` }),
        el('ul', {}, warnings.map((wn) => el('li', { text: wn }))),
      ]));
    }

    if (dups.length) {
      sections.push(el('div', { class: 'remind-block warn' }, [
        el('h4', { text: 'Possible duplicate(s) already in the bank' }),
        el('div', { class: 'dup-box' }, dups.map(({ q, score }) => el('div', { class: 'dup-item' }, [
          el('span', { class: 'dup-score', text: Math.round(score * 100) + '%' }),
          el('span', { class: 'dup-id', text: '#' + q.humanId }),
          stateBadge(q.state),
          el('span', { class: 'dup-text', html: renderMixedToString(q.questionText).slice(0, 160) }),
        ]))),
      ]));
    }

    if (data.type === 'MC' && data.mcAnswer && data.choices[data.mcAnswer]) {
      sections.push(el('div', { class: 'remind-block' }, [
        el('h4', { text: `Correct answer (${data.mcAnswer})` }),
        el('div', { class: 'preview', html: renderMixedToString(data.choices[data.mcAnswer]) }),
        el('h4', { text: 'Answer-key reading (saved separately, ALL CAPS)', style: 'margin-top:10px' }),
        el('div', { class: 'preview', html: renderMixedToString(data.mcAnswerText || '') }),
      ]));
    }

    sections.push(el('div', { class: 'remind-block' }, [
      el('h4', { text: 'Formatting reminders' }),
      el('ul', { class: 'remind-conventions' }, CONVENTIONS.map((cv) => el('li', { text: cv }))),
    ]));

    sections.push(el('div', { class: 'row-end gap', style: 'margin-top:16px' }, [
      el('button', { class: 'btn ghost', text: 'Go back & edit', onclick: () => { m.close(); resolve(null); } }),
      el('button', { class: warnings.length || dups.length ? 'btn warn' : 'btn primary', text: `${verb} anyway`, onclick: () => { m.close(); resolve(data); } }),
    ]));

    const m = modal('Before you submit', el('div', {}, sections), { wide: true });
  });
}

// ── View: Write ──────────────────────────────────────────────────────────────────
function viewWrite() {
  const host = clear(view());
  const form = buildQuestionForm({});
  const msgHost = el('div', {});

  const finish = (errors) => { clear(msgHost); if (errors.length) msgHost.appendChild(errorBox(errors)); };

  const saveDraft = el('button', {
    class: 'btn ghost', text: 'Save as draft', onclick: async () => {
      const d = form.collect();
      // Drafts only need a few basics; full validation happens on submit.
      if (!d.subject && !d.questionText.trim()) { finish(['Add at least a subject or some question text before saving.']); return; }
      await S().createQuestion(d);
      toast('Draft saved. Find it under “My Questions”.', 'success');
      navigate('mine');
    },
  });

  const submit = el('button', {
    class: 'btn primary', text: 'Submit for review', onclick: async () => {
      const d = form.collect();
      const errors = validateForm(d);
      finish(errors);
      if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
      const formatted = await preSubmit(d);
      if (!formatted) return;
      const q = await S().createQuestion(formatted);
      await S().submitForReview(q.id);
      toast('Submitted for review!', 'success');
      navigate('mine');
    },
  });

  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [el('h1', { text: 'Write a question' }), el('p', { class: 'muted', text: 'Compose in LaTeX, preview live, then submit to the review queue.' })]),
    el('div', { class: 'card' }, [form.node, msgHost, el('div', { class: 'row-end gap', style: 'margin-top:18px' }, [saveDraft, submit])]),
  ]));
}

// ── Editing existing draft / returned question ───────────────────────────────────
function openEditor(q) {
  if (frozenGate(q)) return;
  const form = buildQuestionForm(q);
  const msgHost = el('div', {});
  const finish = (errors) => { clear(msgHost); if (errors.length) msgHost.appendChild(errorBox(errors)); };

  const inReview = q.state === 'in_review';
  const isReturned = q.state === 'changes_requested';
  const titles = { draft: `Edit draft #${q.humanId}`, changes_requested: `Revise question #${q.humanId}`, in_review: `Edit question #${q.humanId}` };

  const note = inReview ? el('p', { class: 'muted sm', text: 'This question is in review — your edits are visible to reviewers right away, and the review count won’t change.' }) : null;

  // Merge one accepted suggestion into the author's in-progress form values, so
  // reviewer feedback and the author's own edits combine into a single draft
  // (rather than one clobbering the other on save).
  const acceptIntoForm = (cur, s) => {
    const d = form.collect();
    const patch = {};
    if (s.proposedText != null) patch.questionText = mergeEdit(s.baseText, s.proposedText, d.questionText).text;
    if (s.proposedChoices) patch.choices = { ...s.proposedChoices };
    if (s.proposedAnswerLine != null) patch.answerLine = mergeEdit(s.baseAnswerLine, s.proposedAnswerLine, d.answerLine).text;
    if (s.proposedMcAnswer != null) patch.mcAnswer = s.proposedMcAnswer;
    if (s.proposedDifficulty != null) patch.difficulty = s.proposedDifficulty;
    form.set(patch);
  };

  // Live region above the form: reviewer feedback AND pending suggestions,
  // together and always current. Only this region re-renders on updates — the
  // form keeps the author's in-progress edits intact.
  const liveHost = el('div', {});
  const renderLive = (cur) => {
    clear(liveHost);
    if (!cur) return;
    const notes = (cur.history || []).filter((h) => ['changes_requested', 'comment'].includes(h.action) && h.comment).slice(-3);
    if (cur.state === 'changes_requested' && notes.length) {
      liveHost.appendChild(el('div', { class: 'feedback', style: 'margin:0 0 14px' },
        notes.map((h) => el('div', { style: 'margin:4px 0' }, [
          el('strong', { text: `${h.byName || 'Reviewer'}: ` }), el('span', { text: h.comment }),
        ]))));
    }
    const pending = (cur.suggestions || []).filter((s) => s.status === 'pending');
    if (pending.length) {
      const canResolve = cur.writerUid === app.user.uid && cur.state !== 'finalized';
      const wrap = el('div', { class: 'suggest-list', style: 'margin:0 0 14px' }, [
        el('h4', { text: `Suggested edits (${pending.length})` }),
        canResolve ? el('p', { class: 'muted sm', text: 'Accepting merges the change into your draft below — then save or resubmit to keep it.' }) : null,
      ]);
      for (const s of pending) {
        const actions = el('div', { class: 'row-end gap', style: 'margin-top:8px' });
        if (canResolve) {
          actions.appendChild(el('button', { class: 'btn primary sm', text: '✓ Accept', onclick: async () => { acceptIntoForm(cur, s); await S().resolveSuggestion(cur.id, s.id, 'accept'); toast('Suggestion merged into your draft — save to keep it.', 'success'); } }));
          actions.appendChild(el('button', { class: 'btn ghost sm', text: 'Reject', onclick: async () => { await S().resolveSuggestion(cur.id, s.id, 'reject'); toast('Suggestion rejected.'); } }));
        }
        if (s.byUid === app.user.uid) actions.appendChild(el('button', { class: 'btn ghost sm', text: 'Withdraw', onclick: async () => { await S().resolveSuggestion(cur.id, s.id, 'withdraw'); } }));
        wrap.appendChild(el('div', { class: 'suggest-item' }, [
          el('div', { class: 'suggest-meta' }, [el('strong', { text: s.byName || 'Reviewer' }), el('span', { class: 'tl-meta', text: ' · ' + fmtDate(s.at) })]),
          el('div', { class: 'diff-preview', html: suggestionDiffHtml(cur, s) }),
          actions,
        ]));
      }
      liveHost.appendChild(wrap);
    }
  };
  const stopWatch = S().watchOne(q.id, renderLive);

  const body = el('div', {}, [liveHost, note, form.node, msgHost]);
  const m = modal(titles[q.state] || `Edit #${q.humanId}`, body, { wide: true, onClose: stopWatch });

  const buttons = [];
  if (inReview) {
    buttons.push(el('button', {
      class: 'btn primary', text: 'Save edits', onclick: async () => {
        const d = form.collect();
        const errors = validateForm(d);
        finish(errors);
        if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
        const formatted = await preSubmit(d, { excludeId: q.id, verb: 'Save' });
        if (!formatted) return;
        await S().updateDraft(q.id, formatted);
        toast('Edits saved.', 'success'); m.close();
      },
    }));
  } else {
    buttons.push(el('button', {
      class: 'btn ghost', text: 'Save without submitting', onclick: async () => {
        await S().updateDraft(q.id, applyAutoFormat(form.collect()));
        toast('Saved.', 'success'); m.close();
      },
    }));
    buttons.push(el('button', {
      class: 'btn primary', text: isReturned ? 'Resubmit for review' : 'Submit for review', onclick: async () => {
        const d = form.collect();
        const errors = validateForm(d);
        finish(errors);
        if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
        const formatted = await preSubmit(d, { excludeId: q.id, verb: isReturned ? 'Resubmit' : 'Submit' });
        if (!formatted) return;
        await S().submitForReview(q.id, formatted);
        toast(isReturned ? 'Resubmitted for review.' : 'Submitted for review.', 'success');
        m.close();
      },
    }));
  }
  body.appendChild(el('div', { class: 'row-end gap', style: 'margin-top:18px' }, buttons));
}

// ── Admin editor: edit ANY question directly, including finalized ones ────────────
// The question keeps its current state; the change is written straight through and
// logged in the review history (action: 'edited').
function openAdminEditor(q) {
  if (frozenGate(q)) return;
  const form = buildQuestionForm(q);
  const msgHost = el('div', {});
  const finish = (errors) => { clear(msgHost); if (errors.length) msgHost.appendChild(errorBox(errors)); };
  const stateLabel = (STATE_META[q.state]?.label || q.state).toLowerCase();

  const body = el('div', {}, [
    el('p', { class: 'muted sm', text: `Admin edit of question #${q.humanId}. Changes save directly and are logged in the review history — the question stays ${stateLabel}.` }),
    form.node, msgHost,
  ]);
  const m = modal(`Admin edit · question #${q.humanId}`, body, { wide: true });

  const save = el('button', {
    class: 'btn primary', text: 'Save changes', onclick: async () => {
      const d = form.collect();
      const errors = validateForm(d);
      finish(errors);
      if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
      const formatted = await preSubmit(d, { excludeId: q.id, verb: 'Save' });
      if (!formatted) return;
      await S().adminEdit(q.id, formatted);
      toast('Question updated.', 'success'); m.close();
    },
  });
  body.appendChild(el('div', { class: 'row-end gap', style: 'margin-top:18px' }, [
    el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => m.close() }), save,
  ]));
}

// ── Question detail (read-only render) ───────────────────────────────────────────
function questionDetail(q) {
  const meta = el('div', { class: 'meta-grid' }, [
    metaItem('ID', '#' + q.humanId),
    metaItem('Type', `${q.tub} · ${q.type}`),
    metaItem('Subject', q.subject),
    metaItem('Subcategory', q.subcat),
    metaItem('Difficulty', q.difficulty ?? '—'),
    metaItem('Status (reviews)', q.status),
    metaItem('Writer', `${q.writerName || '—'}${q.writerInitials ? ' (' + q.writerInitials + ')' : ''}`),
    metaItemNode('State', stateBadge(q.state)),
  ]);
  const frozenIn = frozenRoundOf(q);
  if (frozenIn) meta.appendChild(metaItemNode('Round', el('span', { class: 'chip frozen', title: 'Frozen by ' + (frozenIn.frozenByName || 'an admin') + ' — no edits until an admin unfreezes it', text: '🔒 ' + (frozenIn.name || 'Untitled draft') })));

  const qBody = el('div', { class: 'render-block', html: renderMixedToString(q.questionText) });

  let answerBlock;
  if (q.type === 'MC') {
    answerBlock = el('div', { class: 'choices' }, T.MC_SLOTS.map((s) => el('div', {
      class: 'choice' + (q.mcAnswer === s ? ' correct' : ''),
    }, [el('span', { class: 'choice-key', text: s }), el('span', { class: 'choice-text', html: renderMixedToString(q.choices?.[s] || '') }), q.mcAnswer === s ? el('span', { class: 'choice-flag', text: '✓ correct' }) : null])));
  } else {
    answerBlock = el('div', { class: 'answer-line' }, [el('span', { class: 'answer-key', text: 'Answer:' }), el('span', { html: renderMixedToString(q.answerLine || '') })]);
  }

  const children = [
    meta,
    q.tub === 'VB' ? el('div', { class: 'answer-line' }, [
      el('span', { class: 'answer-key', text: 'Image:' }),
      T.isGoogleSlidesLink(q.imageUrl) ? el('a', { href: q.imageUrl.trim(), target: '_blank', rel: 'noopener', text: 'Open Google Slides ↗' }) : el('span', { class: 'muted', text: 'No link yet' }),
    ]) : null,
    el('h4', { text: 'Question' }), qBody,
    el('h4', { text: q.type === 'MC' ? 'Choices' : 'Answer' }), answerBlock,
  ];
  if (q.type === 'MC' && q.mcAnswer) {
    // The correct choice is shown natural-case above; here is its ALL-CAPS
    // answer-key reading (falling back to a live computation for older records).
    const caps = q.mcAnswerText || allCapsPreservingLatex(q.choices?.[q.mcAnswer] || '');
    children.push(
      el('h4', { text: 'Answer key' }),
      el('div', { class: 'answer-line' }, [
        el('span', { class: 'answer-key', text: q.mcAnswer + ':' }),
        el('span', { html: renderMixedToString(caps) }),
      ]),
    );
  }
  if (q.source) children.push(el('p', { class: 'source-line' }, [el('strong', { text: 'Source: ' }), el('span', { text: q.source })]));
  if (q.history?.length) children.push(el('h4', { text: 'Review history' }), historyTimeline(q.history));
  return el('div', { class: 'detail' }, children);
}

function historyTimeline(history) {
  const labels = { submitted: 'Submitted for review', changes_requested: 'Changes requested', approved: 'Reviewed — looks good', finalized: 'Finalized', unfinalized: 'Unfinalized — back to review', comment: 'Comment', suggestion: 'Suggested an edit', suggestion_accepted: 'Suggestion accepted', suggestion_rejected: 'Suggestion rejected', imported: 'Imported from spreadsheet', edited: 'Edited by admin', peer_edited: 'Edited in Compile', archived: 'Removed to graveyard', restored: 'Restored from graveyard' };
  return el('ul', { class: 'timeline' }, history.slice().reverse().map((h) => el('li', { class: 'tl-item tl-' + h.action }, [
    el('div', { class: 'tl-head' }, [
      el('span', { class: 'tl-action', text: labels[h.action] || h.action }),
      el('span', { class: 'tl-meta', text: `${h.byName || ''} · ${fmtDate(h.at)} · review #${h.statusAt}` }),
    ]),
    h.comment ? el('div', { class: 'tl-comment', text: h.comment }) : null,
  ])));
}

function metaItem(k, v) { return el('div', { class: 'meta-item' }, [el('span', { class: 'meta-k', text: k }), el('span', { class: 'meta-v', text: String(v) })]); }
function metaItemNode(k, node) { return el('div', { class: 'meta-item' }, [el('span', { class: 'meta-k', text: k }), el('span', { class: 'meta-v' }, [node])]); }

// ── Suggested edits (Google-Docs / Overleaf style track-changes) ─────────────────
// Composer: a reviewer edits the question text, MC choice wording, and/or the
// difficulty; every change is shown as a live diff and saved together as one
// pending suggestion the author can accept/reject.
function suggestionComposer(q) {
  const ta = el('textarea', { class: 'inp mono', rows: 4, value: q.questionText || '' });
  const diff = el('div', { class: 'diff-preview' });
  const status = el('div', { class: 'val-status' });

  // MC choice-wording inputs + correct-answer selector (only for MC questions).
  const choiceInputs = {};
  let choicesWrap = null;
  let mcAnswerSel = null;
  if (q.type === 'MC') {
    const rows = T.MC_SLOTS.map((slot) => {
      const inp = el('input', { class: 'inp mono', value: q.choices?.[slot] || '' });
      choiceInputs[slot] = inp;
      inp.addEventListener('input', debounce(() => update(), 200));
      return el('div', { class: 'mc-row' }, [el('span', { class: 'mc-slot', text: slot }), el('div', { class: 'mc-fields' }, [inp])]);
    });
    mcAnswerSel = el('select', { class: 'inp sm' });
    fillSelect(mcAnswerSel, T.MC_SLOTS, { selected: q.mcAnswer, placeholder: '—' });
    mcAnswerSel.addEventListener('change', () => update());
    choicesWrap = el('div', {}, [
      el('div', { class: 'diff-label', text: 'Choice wording' }), el('div', { class: 'mc-grid' }, rows),
      el('div', { class: 'row-mid' }, [el('span', { class: 'diff-label', style: 'margin:0', text: 'Correct answer' }), mcAnswerSel]),
    ]);
  }

  // Short-answer answer-line input (only for SA questions).
  let answerWrap = null;
  let ansInput = null;
  if (q.type === 'SA') {
    ansInput = el('input', { class: 'inp mono', value: q.answerLine || '' });
    ansInput.addEventListener('input', debounce(() => update(), 200));
    answerWrap = el('div', {}, [el('div', { class: 'diff-label', text: 'Answer line' }), ansInput]);
  }

  // Difficulty suggestion.
  const diffSel = el('select', { class: 'inp sm' });
  fillSelect(diffSel, T.DIFFICULTIES, { value: (x) => x.value, label: (x) => x.label, selected: q.difficulty, placeholder: '—' });
  diffSel.addEventListener('change', () => update());

  const collect = () => suggestionPayload(q, {
    questionText: ta.value,
    choices: q.type === 'MC' ? Object.fromEntries(Object.keys(choiceInputs).map((slot) => [slot, choiceInputs[slot].value])) : null,
    mcAnswer: mcAnswerSel ? mcAnswerSel.value : null,
    answerLine: ansInput ? ansInput.value : null,
    difficulty: diffSel.value ? Number(diffSel.value) : null,
  });

  const update = () => {
    const p = collect();
    const parts = [];
    if (p.proposedText != null) parts.push(diffToHtml(q.questionText, p.proposedText));
    for (const slot of Object.keys(p.proposedChoices || {})) {
      parts.push(`<span class="diff-tag">${slot}:</span> ` + diffToHtml(p.baseChoices[slot], p.proposedChoices[slot]));
    }
    if (p.proposedMcAnswer != null) parts.push(`<span class="diff-tag">Correct answer:</span> <del>${q.mcAnswer || '—'}</del> <ins>${p.proposedMcAnswer}</ins>`);
    if (p.proposedAnswerLine != null) parts.push(`<span class="diff-tag">Answer:</span> ` + diffToHtml(q.answerLine || '', p.proposedAnswerLine));
    if (p.proposedDifficulty != null) parts.push(`<span class="diff-tag">Difficulty:</span> <del>${q.difficulty ?? '—'}</del> <ins>${p.proposedDifficulty}</ins>`);
    diff.innerHTML = parts.length ? parts.join('<br>') : '<span class="muted">No changes yet — edit the text, a choice, the correct answer, or the difficulty to propose an edit.</span>';
    const v = validateLatex(ta.value, { allowEmpty: true });
    if (!ta.value.trim()) { status.className = 'val-status'; status.textContent = ''; }
    else if (v.ok) { status.className = 'val-status ok'; status.textContent = '✓ LaTeX valid'; }
    else { status.className = 'val-status bad'; status.textContent = '✕ ' + v.errors[0]; }
  };
  ta.addEventListener('input', debounce(update, 200));
  update();

  const send = el('button', {
    class: 'btn primary sm', text: 'Send suggestion ✎', onclick: async () => {
      const payload = collect();
      if (!Object.keys(payload).length) { toast('Make an edit before sending.', 'error'); return; }
      await S().addSuggestion(q.id, payload);
      toast('Suggestion sent to the author.', 'success');
    },
  });
  return el('div', { class: 'suggest-composer' }, [
    el('h4', { text: 'Suggest an edit' }),
    el('p', { class: 'muted sm', text: 'Edit the question text, MC choice wording, the correct answer, the short answer, or the difficulty — your changes are tracked (like Google Docs / Overleaf “suggesting”) and the author can accept or reject them. This does not change the question yet.' }),
    ta, status,
    choicesWrap,
    answerWrap,
    el('div', { class: 'row-mid' }, [el('span', { class: 'diff-label', style: 'margin:0', text: 'Difficulty' }), diffSel]),
    el('div', { class: 'diff-label', text: 'Tracked change' }), diff,
    el('div', { class: 'row-end', style: 'margin-top:8px' }, [send]),
  ]);
}

// Turn edited values into a suggestion payload (only the fields that changed).
// `edited` fields left null/undefined are treated as unchanged.
function suggestionPayload(q, edited) {
  const payload = {};
  if (edited.questionText != null && hasChanges(q.questionText, edited.questionText)) { payload.baseText = q.questionText || ''; payload.proposedText = edited.questionText; }
  if (edited.choices) {
    const changedChoices = {}; const baseChoices = {};
    for (const slot of T.MC_SLOTS) {
      if (slot in edited.choices && hasChanges(q.choices?.[slot], edited.choices[slot])) {
        changedChoices[slot] = edited.choices[slot];
        baseChoices[slot] = q.choices?.[slot] || '';
      }
    }
    if (Object.keys(changedChoices).length) { payload.proposedChoices = changedChoices; payload.baseChoices = baseChoices; }
  }
  if (edited.mcAnswer && edited.mcAnswer !== (q.mcAnswer || '')) { payload.baseMcAnswer = q.mcAnswer || ''; payload.proposedMcAnswer = edited.mcAnswer; }
  if (edited.answerLine != null && hasChanges(q.answerLine, edited.answerLine)) { payload.baseAnswerLine = q.answerLine || ''; payload.proposedAnswerLine = edited.answerLine; }
  if (edited.difficulty != null && edited.difficulty !== (q.difficulty ?? null)) { payload.baseDifficulty = q.difficulty ?? null; payload.proposedDifficulty = edited.difficulty; }
  return payload;
}

// Render one suggestion's combined diff (text + choices + difficulty).
function suggestionDiffHtml(q, s) {
  const parts = [];
  if (s.proposedText != null) parts.push(diffToHtml(s.baseText || '', s.proposedText || ''));
  for (const slot of Object.keys(s.proposedChoices || {})) {
    const base = (s.baseChoices && s.baseChoices[slot]) || '';
    parts.push(`<span class="diff-tag">${slot}:</span> ` + diffToHtml(base, s.proposedChoices[slot]));
  }
  if (s.proposedMcAnswer != null) parts.push(`<span class="diff-tag">Correct answer:</span> <del>${s.baseMcAnswer || '—'}</del> <ins>${s.proposedMcAnswer}</ins>`);
  if (s.proposedAnswerLine != null) parts.push(`<span class="diff-tag">Answer:</span> ` + diffToHtml(s.baseAnswerLine || '', s.proposedAnswerLine || ''));
  if (s.proposedDifficulty != null) parts.push(`<span class="diff-tag">Difficulty:</span> <del>${s.baseDifficulty ?? '—'}</del> <ins>${s.proposedDifficulty}</ins>`);
  return parts.join('<br>');
}

// Pure render of the pending suggestions for a question (driven by a live watch).
function suggestionsSection(q, canResolve) {
  const pending = (q.suggestions || []).filter((s) => s.status === 'pending');
  const wrap = el('div', { class: 'suggest-list' }, [el('h4', { text: `Suggested edits${pending.length ? ` (${pending.length})` : ''}` })]);
  if (!pending.length) { wrap.appendChild(el('p', { class: 'muted sm', text: 'No pending suggestions.' })); return wrap; }
  for (const s of pending) {
    const mine = s.byUid === app.user.uid;
    const stale = s.proposedText != null && (s.baseText || '') !== (q.questionText || '');
    const actions = el('div', { class: 'row-end gap', style: 'margin-top:8px' });
    if (canResolve) {
      actions.appendChild(el('button', { class: 'btn primary sm', text: '✓ Accept', onclick: async () => { await S().resolveSuggestion(q.id, s.id, 'accept'); toast('Suggestion applied.', 'success'); } }));
      actions.appendChild(el('button', { class: 'btn ghost sm', text: 'Reject', onclick: async () => { await S().resolveSuggestion(q.id, s.id, 'reject'); toast('Suggestion rejected.'); } }));
    }
    if (mine) actions.appendChild(el('button', { class: 'btn ghost sm', text: 'Withdraw', onclick: async () => { await S().resolveSuggestion(q.id, s.id, 'withdraw'); } }));
    wrap.appendChild(el('div', { class: 'suggest-item' }, [
      el('div', { class: 'suggest-meta' }, [el('strong', { text: s.byName || 'Reviewer' }), el('span', { class: 'tl-meta', text: ' · ' + fmtDate(s.at) }), stale ? el('span', { class: 'chip warn', text: 'text moved on — will be merged' }) : null]),
      el('div', { class: 'diff-preview', html: suggestionDiffHtml(q, s) }),
      actions,
    ]));
  }
  return wrap;
}

function pendingCount(q) { return (q.suggestions || []).filter((s) => s.status === 'pending').length; }

// The author's live view of one of their questions: detail + accept/reject suggestions.
function openMyQuestion(qInit) {
  const body = el('div', {});
  const render = (q) => {
    if (!q) { clear(body).appendChild(el('p', { text: 'This question was removed.' })); return; }
    clear(body);
    body.appendChild(questionDetail(q));
    body.appendChild(el('hr', {}));
    body.appendChild(suggestionsSection(q, q.writerUid === app.user.uid && q.state !== 'finalized'));
  };
  const stop = S().watchOne(qInit.id, render);
  modal(`Question #${qInit.humanId}`, body, { wide: true, onClose: stop });
}

// ── Graveyard (soft-remove) ───────────────────────────────────────────────────
// Who may archive / restore a question: finalized ones are admin-only; anything
// still in the writing/review pipeline can be removed by any approved user
// (writers included). Restore uses the question's preserved original state.
function canArchive(q) {
  if (q.state === 'finalized') return app.user.role === 'admin';
  return isApprovedRole(app.user.role);
}

// A small modal that captures an optional reason, then archives the question.
// `onDone` fires after success (used to close a parent modal).
// " Removed from round “X”." after a graveyard move / delete, when it was placed.
function roundsNote(res) {
  const names = res?.removedFrom;
  if (!names?.length) return '';
  return ` Removed from round ${names.map((n) => '“' + n + '”').join(', ')}.`;
}

function archiveDialog(q, onDone) {
  if (frozenToast(q)) return;
  const reason = el('textarea', { class: 'inp', rows: 2, placeholder: 'Optional: why is this being removed? (kept with the question)' });
  const stateLabel = (STATE_META[q.state]?.label || q.state);
  const btn = el('button', { class: 'btn danger', text: 'Remove to graveyard' });
  const body = el('div', {}, [
    el('p', { style: 'margin:0 0 6px', text: `Move question #${q.humanId} (${stateLabel}) to the Graveyard? It won’t be deleted — it leaves the ${stateLabel.toLowerCase()} list and can be restored anytime.` }),
    q.state === 'finalized' ? el('p', { class: 'muted sm', style: 'margin:0 0 10px', text: 'This question is finalized — removing it (admin action) takes it out of the finalized database.' }) : null,
    reason,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => m.close() }),
      btn,
    ]),
  ]);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const res = await S().archiveQuestion(q.id, reason.value.trim());
      m.close(); toast('Moved to the Graveyard.' + roundsNote(res), 'success'); if (onDone) onDone();
    } catch (e) { btn.disabled = false; toast(explainError(e), 'error'); }
  });
  const m = modal('Remove to graveyard', body);
}

// Admin-only: take a finalized question out of the finalized database and send
// it back to the review queue. Captures an optional reason for the history log.
function unfinalizeDialog(q, onDone) {
  if (frozenToast(q)) return;
  const reason = el('textarea', { class: 'inp', rows: 2, placeholder: 'Optional: why is this being unfinalized? (shown in its history)' });
  const btn = el('button', { class: 'btn primary', text: 'Unfinalize' });
  const body = el('div', {}, [
    el('p', { style: 'margin:0 0 10px', text: `Unfinalize question #${q.humanId}? It leaves the finalized database and returns to the review queue (review count stays at ${q.status || 0}).` }),
    reason,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => m.close() }),
      btn,
    ]),
  ]);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await S().unfinalize(q.id, reason.value.trim());
      m.close(); toast('Unfinalized — back in the review queue.', 'success'); if (onDone) onDone();
    } catch (e) { btn.disabled = false; toast(explainError(e), 'error'); }
  });
  const m = modal('Unfinalize question', body);
}

// ── View: Graveyard ────────────────────────────────────────────────────────────────
function viewGraveyard() {
  const host = clear(view());
  const listHost = el('div', { class: 'qlist' });
  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [
      el('h1', { text: '🪦 Graveyard' }),
      el('p', { class: 'muted', text: 'Removed questions — kept out of writing, review, and the finalized database, but never deleted. Restore any of them to return it to where it was.' }),
    ]),
    listHost,
  ]));

  app.unsub = watchQuestions({ archived: true }, (rows) => {
    clear(listHost);
    if (!rows.length) { listHost.appendChild(emptyState('The Graveyard is empty. Removed questions will show up here.')); return; }
    for (const q of rows) listHost.appendChild(graveyardCard(q));
  });
}

function graveyardCard(q) {
  const actions = el('div', { class: 'card-actions' });
  if (canArchive(q)) {
    actions.appendChild(el('button', {
      class: 'btn primary sm', text: '↺ Restore', onclick: async () => { await S().restoreQuestion(q.id); toast('Restored.', 'success'); },
    }));
  }
  actions.appendChild(el('button', { class: 'btn ghost sm', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }));
  if (app.user.role === 'admin') {
    actions.appendChild(el('button', {
      class: 'btn danger sm', text: 'Delete forever', onclick: async () => {
        if (await confirmDialog(`Permanently delete question #${q.humanId}? This cannot be undone.`, { danger: true, confirmText: 'Delete forever' })) { const res = await S().deleteQuestion(q.id); toast('Deleted permanently.' + roundsNote(res)); }
      },
    }));
  }

  const removedBy = q.archivedByName || '—';
  return el('div', { class: 'qcard archived' }, [
    el('div', { class: 'qcard-main' }, [
      el('div', { class: 'qcard-top' }, [
        el('span', { class: 'qid', text: '#' + q.humanId }),
        el('span', { class: 'badge st-archived', text: 'Removed' }),
        stateBadge(q.state),
        el('span', { class: 'chip', text: `${q.tub} · ${q.type}` }),
        el('span', { class: 'chip', text: q.subject }),
        el('span', { class: 'chip subtle', text: q.subcat }),
        el('span', { class: 'chip subtle', text: 'by ' + (q.writerInitials || q.writerName || '?') }),
      ]),
      el('div', { class: 'qcard-text', html: renderMixedToString(q.questionText).slice(0, 600) }),
      el('div', { class: 'feedback' }, [
        el('strong', { text: `Removed by ${removedBy}` }),
        el('span', { text: ` · ${fmtDate(q.archivedAt)}` }),
        q.archivedReason ? el('span', { text: ' — “' + q.archivedReason + '”' }) : null,
      ]),
    ]),
    actions,
  ]);
}

// ── View: My Questions ────────────────────────────────────────────────────────────
function viewMine() {
  const host = clear(view());
  const listHost = el('div', { class: 'qlist' });
  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [el('h1', { text: 'My questions' }), el('p', { class: 'muted', text: 'Your drafts, questions in review, returned questions, and finalized ones.' })]),
    listHost,
  ]));

  app.unsub = watchQuestions({ mine: true }, (rows) => {
    clear(listHost);
    if (!rows.length) { listHost.appendChild(emptyState('You haven’t written any questions yet.', 'Write your first one', () => navigate('write'))); return; }
    // Questions with something to resolve (changes requested or pending
    // suggestions) float to the top; otherwise newest-updated first.
    const sorted = rows.slice().sort((a, b) =>
      (needsAttention(b) ? 1 : 0) - (needsAttention(a) ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const q of sorted) listHost.appendChild(myCard(q));
  });
}

// A question of mine that needs the author to act: reviewer requested changes,
// or there are pending suggested edits to accept/reject.
function needsAttention(q) {
  return q.state === 'changes_requested' || pendingCount(q) > 0;
}

function myCard(q) {
  const attention = needsAttention(q);
  const pend = pendingCount(q);
  const actions = el('div', { class: 'card-actions' });

  // A single editor now carries BOTH the reviewer's feedback and any pending
  // suggested edits together, so one button covers whatever needs attention.
  if (q.state === 'changes_requested') {
    actions.appendChild(el('button', { class: 'btn primary sm', text: pend > 0 ? 'Revise, resolve & resubmit' : 'Revise & resubmit', onclick: () => openEditor(q) }));
  } else if (q.state === 'draft') {
    actions.appendChild(el('button', { class: 'btn primary sm', text: 'Edit', onclick: () => openEditor(q) }));
    actions.appendChild(el('button', { class: 'btn danger sm', text: 'Delete', onclick: async () => { if (await confirmDialog('Delete this draft?', { danger: true, confirmText: 'Delete' })) { const res = await S().deleteQuestion(q.id); toast('Draft deleted.' + roundsNote(res)); } } }));
  } else if (q.state === 'in_review') {
    actions.appendChild(el('button', { class: 'btn primary sm', text: pend > 0 ? 'Edit & resolve suggestions' : 'Edit', onclick: () => openEditor(q) }));
  } else if (q.state === 'finalized') {
    actions.appendChild(el('button', { class: 'btn primary sm', text: 'Edit', title: 'Edit — it stays finalized', onclick: () => editFromCompile(q) }));
  }
  actions.appendChild(el('button', { class: 'btn ghost sm', text: 'View', onclick: () => openMyQuestion(q) }));
  // Take an unfinished question out of the pipeline (kept in the Graveyard).
  if (q.state !== 'finalized' && canArchive(q)) {
    actions.appendChild(el('button', { class: 'btn ghost sm', text: '🪦 Remove', title: 'Move to the Graveyard (not deleted)', onclick: () => archiveDialog(q) }));
  }

  // "Changes to resolve" banner + the specific reasons.
  const reasons = [];
  if (q.state === 'changes_requested') reasons.push('changes requested');
  if (pend > 0) reasons.push(`${pend} suggested edit${pend > 1 ? 's' : ''} to review`);
  const banner = attention
    ? el('div', { class: 'attn-banner' }, [el('span', { class: 'attn-dot' }), el('strong', { text: 'Action needed' }), el('span', { text: ' — ' + reasons.join(' · ') })])
    : null;

  const lastChange = (q.history || []).filter((h) => h.action === 'changes_requested').slice(-1)[0];
  const feedback = (q.state === 'changes_requested' && lastChange?.comment)
    ? el('div', { class: 'feedback' }, [el('strong', { text: 'Reviewer feedback: ' }), el('span', { text: lastChange.comment })])
    : null;

  return el('div', { class: 'qcard' + (attention ? ' attention' : '') }, [
    el('div', { class: 'qcard-main' }, [
      banner,
      el('div', { class: 'qcard-top' }, [
        el('span', { class: 'qid', text: '#' + q.humanId }),
        stateBadge(q.state),
        el('span', { class: 'chip', text: `${q.tub} · ${q.type}` }),
        el('span', { class: 'chip', text: q.subject }),
        el('span', { class: 'chip subtle', text: q.subcat }),
        el('span', { class: 'chip subtle', text: 'Diff ' + (q.difficulty ?? '—') }),
        el('span', { class: 'chip subtle', text: 'Reviews ' + q.status }),
        pend ? el('span', { class: 'chip warn', text: `✎ ${pend} suggestion${pend > 1 ? 's' : ''}` }) : null,
      ]),
      el('div', { class: 'qcard-text', html: renderMixedToString(q.questionText).slice(0, 600) }),
      feedback,
    ]),
    actions,
  ]);
}

function emptyState(text, btnText, onClick) {
  return el('div', { class: 'empty' }, [el('p', { text }), btnText ? el('button', { class: 'btn primary', text: btnText, onclick: onClick }) : null]);
}

// ── View: Finalize Mine ───────────────────────────────────────────────────────
// A private counterpart to the Review Queue: sort through your OWN submitted
// questions and sign the ones that are ready off into the finalized database.
function viewMineFinalize() {
  const host = clear(view());
  const filters = { subject: '', type: '', tub: '', difficulty: '', sort: 'newest' };
  const controls = reviewControls(filters, () => apply());
  const listHost = el('div', { class: 'qlist' });

  let all = [];
  let current = [];
  const testsolveBtn = el('button', {
    class: 'btn ghost', text: '🎯 Testsolve', title: 'Try your questions with the answers hidden before finalizing',
    onclick: () => openTestsolve(current),
  });

  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head row-between' }, [
      el('div', {}, [el('h1', { text: 'Finalize mine' }), el('p', { class: 'muted', text: 'Your own questions that are in review. Sort through them and finalize the ones that are ready.' })]),
      testsolveBtn,
    ]),
    controls, listHost,
  ]));

  const apply = () => {
    current = all.filter((q) => (!filters.subject || q.subject === filters.subject)
      && (!filters.type || q.type === filters.type)
      && (!filters.tub || q.tub === filters.tub)
      && (!filters.difficulty || String(q.difficulty) === filters.difficulty));
    current.sort(sorters[filters.sort]);
    testsolveBtn.disabled = current.length === 0;
    clear(listHost);
    if (!current.length) { listHost.appendChild(emptyState('None of your questions are waiting to be finalized. 🎉')); return; }
    for (const q of current) listHost.appendChild(mineFinalizeCard(q));
  };

  app.unsub = watchQuestions({ states: ['in_review'], mine: true }, (rows) => { all = rows; apply(); });
}

function mineFinalizeCard(q) {
  const pend = pendingCount(q);
  return el('div', { class: 'qcard' }, [
    el('div', { class: 'qcard-main' }, [
      el('div', { class: 'qcard-top' }, [
        el('span', { class: 'qid', text: '#' + q.humanId }),
        el('span', { class: 'chip warn', text: 'Review #' + q.status }),
        el('span', { class: 'chip', text: `${q.tub} · ${q.type}` }),
        el('span', { class: 'chip', text: q.subject }),
        el('span', { class: 'chip subtle', text: q.subcat }),
        el('span', { class: 'chip subtle', text: 'Diff ' + (q.difficulty ?? '—') }),
        editLoad(q) ? el('span', { class: 'chip subtle', text: `${editLoad(q)} edit${editLoad(q) > 1 ? 's' : ''}/sugg.` }) : el('span', { class: 'chip subtle', text: 'untouched' }),
        pend ? el('span', { class: 'chip warn', text: `✎ ${pend} to resolve` }) : null,
      ]),
      el('div', { class: 'qcard-text', html: renderMixedToString(q.questionText).slice(0, 600) }),
    ]),
    el('div', { class: 'card-actions' }, [el('button', { class: 'btn primary sm', text: 'Open', onclick: () => openSelfFinalize(q) })]),
  ]);
}

// Review one of your own questions and finalize it (or edit / remove it first).
// No request-changes / suggestion controls here — it's yours, so you just edit.
function openSelfFinalize(q) {
  const msg = el('div', { class: 'form-msg' });

  const live = el('div', {});
  const renderLive = (cur) => {
    clear(live);
    if (!cur) { live.appendChild(el('p', { text: 'This question is no longer available.' })); return; }
    if (cur.state === 'finalized') { live.appendChild(el('div', { class: 'attn-banner' }, [el('strong', { text: 'Finalized ★' }), el('span', { text: ' — this question is now in the finalized database.' })])); }
    live.appendChild(questionDetail(cur));
    const pend = pendingCount(cur);
    if (pend > 0) {
      live.appendChild(el('hr', {}));
      live.appendChild(el('div', { class: 'attn-banner' }, [el('span', { class: 'attn-dot' }), el('strong', { text: 'Heads up' }), el('span', { text: ` — ${pend} suggested edit${pend > 1 ? 's' : ''} still pending. Resolve ${pend > 1 ? 'them' : 'it'} from the editor before finalizing.` })]));
    }
  };
  const stop = S().watchOne(q.id, renderLive);

  const body = el('div', {}, [
    live,
    el('hr', {}),
    msg,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', { class: 'btn ghost sm', text: '🎯 Testsolve', title: 'Try it with the answer hidden', onclick: () => openTestsolve([q]) }),
      el('button', { class: 'btn sm', text: 'Edit', title: 'Edit or resolve suggestions before finalizing', onclick: () => { m.close(); openEditor(q); } }),
      canArchive(q) ? el('button', {
        class: 'btn danger sm', text: '🪦 Remove', title: 'Take this out of the pipeline (kept in the Graveyard)',
        onclick: () => archiveDialog(q, () => m.close()),
      }) : null,
      el('button', {
        class: 'btn primary', text: 'Finalize ★', onclick: async () => {
          const prompt = pendingCount(q) > 0
            ? 'This question still has pending suggested edits. Finalize anyway?'
            : 'Finalize your question and move it to the finalized database?';
          if (!(await confirmDialog(prompt, { confirmText: 'Finalize' }))) return;
          try { await S().finalize(q.id); toast('Finalized! 🎉', 'success'); m.close(); }
          catch (e) { msg.className = 'form-msg error'; msg.textContent = explainError(e); }
        },
      }),
    ]),
  ]);
  const m = modal(`Finalize your question #${q.humanId}`, body, { wide: true, onClose: stop });
}

// ── View: Review Queue ────────────────────────────────────────────────────────────
function viewReview() {
  const host = clear(view());
  const filters = { subject: '', type: '', tub: '', difficulty: '', sort: 'status' };
  const controls = reviewControls(filters, () => apply());
  const listHost = el('div', { class: 'qlist' });

  let all = [];
  let current = [];
  const testsolveBtn = el('button', {
    class: 'btn ghost', text: '🎯 Testsolve', title: 'Try these questions with the answers hidden',
    onclick: () => openTestsolve(current),
  });
  const exportCsvBtn = el('button', {
    class: 'btn ghost', text: '⬇ CSV', title: 'Download the questions shown (with the current filters) as CSV',
    onclick: () => downloadCsv(current, 'review-queue.csv'),
  });

  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head row-between' }, [
      el('div', {}, [el('h1', { text: 'Review queue' }), el('p', { class: 'muted', text: 'Questions submitted by others. Add suggestions and send back, sign off if it looks good, or approve to finalize.' })]),
      el('div', { class: 'row-end gap' }, [exportCsvBtn, testsolveBtn]),
    ]),
    controls, listHost,
  ]));

  const apply = () => {
    current = all.filter((q) => (!filters.subject || q.subject === filters.subject)
      && (!filters.type || q.type === filters.type)
      && (!filters.tub || q.tub === filters.tub)
      && (!filters.difficulty || String(q.difficulty) === filters.difficulty));
    current.sort(sorters[filters.sort]);
    testsolveBtn.disabled = current.length === 0;
    exportCsvBtn.disabled = current.length === 0;
    clear(listHost);
    if (!current.length) { listHost.appendChild(emptyState('Nothing to review right now. 🎉')); return; }
    for (const q of current) listHost.appendChild(reviewCard(q));
  };

  app.unsub = watchQuestions({ states: ['in_review'], excludeWriter: true }, (rows) => { all = rows; apply(); });
}

// ── Testsolve: try queue questions one at a time with answers hidden ──────────
function openTestsolve(list) {
  if (!list || !list.length) { toast('No questions to testsolve right now.'); return; }
  const queue = list.slice();
  let i = 0;
  const guesses = {};   // id -> picked MC slot
  const revealed = {};  // id -> bool
  const body = el('div', { class: 'testsolve' });

  const render = () => {
    const q = queue[i];
    const isRevealed = !!revealed[q.id];
    clear(body);

    body.appendChild(el('div', { class: 'ts-bar' }, [
      el('span', { class: 'ts-count', text: `Question ${i + 1} of ${queue.length}` }),
      el('div', { class: 'ts-chips' }, [
        el('span', { class: 'chip', text: `${q.tub} · ${q.type}` }),
        el('span', { class: 'chip', text: q.subject }),
        el('span', { class: 'chip subtle', text: q.subcat }),
        el('span', { class: 'chip subtle', text: 'Diff ' + (q.difficulty ?? '—') }),
      ]),
    ]));

    body.appendChild(el('div', { class: 'render-block ts-question', html: renderMixedToString(q.questionText) }));

    if (q.type === 'MC') {
      const opts = el('div', { class: 'choices' });
      for (const slot of T.MC_SLOTS) {
        const picked = guesses[q.id] === slot;
        const isCorrect = q.mcAnswer === slot;
        const cls = ['choice', 'ts-choice'];
        if (!isRevealed) cls.push('pickable');
        if (!isRevealed && picked) cls.push('picked');
        if (isRevealed && isCorrect) cls.push('correct');
        if (isRevealed && picked && !isCorrect) cls.push('wrong');
        // Before reveal, show every option uppercased so casing can't hint at
        // the answer; after reveal, show each choice in its natural stored case.
        const shown = isRevealed ? (q.choices?.[slot] || '') : allCapsPreservingLatex(q.choices?.[slot] || '');
        const row = el('div', { class: cls.join(' ') }, [
          el('span', { class: 'choice-key', text: slot }),
          el('span', { class: 'choice-text', html: renderMixedToString(shown) }),
          isRevealed && isCorrect ? el('span', { class: 'choice-flag', text: '✓ correct' }) : null,
          isRevealed && picked && !isCorrect ? el('span', { class: 'choice-flag wrong', text: '✗ your pick' }) : null,
        ]);
        if (!isRevealed) row.addEventListener('click', () => { guesses[q.id] = slot; render(); });
        opts.appendChild(row);
      }
      body.appendChild(opts);
    } else if (q.type === 'SA') {
      if (!isRevealed) {
        body.appendChild(el('p', { class: 'muted sm', text: 'Think of (or jot down) your answer, then reveal.' }));
      } else {
        body.appendChild(el('div', { class: 'answer-line' }, [el('span', { class: 'answer-key', text: 'Answer:' }), el('span', { html: renderMixedToString(q.answerLine || '') })]));
      }
    }

    if (q.type === 'MC' && isRevealed) {
      const got = guesses[q.id] === q.mcAnswer;
      body.appendChild(el('div', { class: 'ts-result ' + (guesses[q.id] ? (got ? 'right' : 'miss') : 'none') },
        [guesses[q.id] ? (got ? '✓ You got it!' : '✗ Not quite.') : `Answer: ${q.mcAnswer}`]));
    }

    // controls
    const controls = el('div', { class: 'ts-controls' }, [
      el('button', { class: 'btn ghost sm', text: '← Prev', disabled: i === 0, onclick: () => { i--; render(); } }),
      isRevealed
        ? el('button', { class: 'btn ghost sm', text: 'Hide answer', onclick: () => { revealed[q.id] = false; render(); } })
        : el('button', { class: 'btn primary', text: 'Reveal answer', onclick: () => { revealed[q.id] = true; render(); } }),
      el('button', { class: 'btn ghost sm', text: 'Review this →', onclick: () => { m.close(); openReview(q); } }),
      el('div', { class: 'spacer' }),
      el('button', { class: 'btn ghost sm', text: 'Next →', disabled: i === queue.length - 1, onclick: () => { i++; render(); } }),
    ]);
    body.appendChild(controls);
  };

  render();
  const m = modal('Testsolve — answers hidden', body, { wide: true });
}

// How much review churn a question has accumulated: suggested edits + times it
// was sent back for changes.
function editLoad(q) {
  return (q.suggestions || []).length + (q.history || []).filter((h) => h.action === 'changes_requested').length;
}

const sorters = {
  status: (a, b) => (b.status - a.status) || (a.updatedAt - b.updatedAt),
  fewestEdits: (a, b) => editLoad(a) - editLoad(b) || (a.updatedAt - b.updatedAt),
  oldest: (a, b) => a.updatedAt - b.updatedAt,
  newest: (a, b) => b.updatedAt - a.updatedAt,
  difficulty: (a, b) => (a.difficulty || 0) - (b.difficulty || 0),
  subject: (a, b) => (a.subject || '').localeCompare(b.subject || ''),
};

function reviewControls(filters, onChange) {
  const mk = (items, key, ph, opts = {}) => {
    const s = el('select', { class: 'inp sm', onchange: () => { filters[key] = s.value; onChange(); } });
    fillSelect(s, items, { ...opts, placeholder: ph });
    return s;
  };
  const sortSel = el('select', { class: 'inp sm', onchange: () => { filters.sort = sortSel.value; onChange(); } });
  fillSelect(sortSel, [
    ['status', 'Most-reviewed first'], ['fewestEdits', 'Fewest edits/suggestions'], ['oldest', 'Oldest first'], ['newest', 'Newest first'], ['difficulty', 'Difficulty'], ['subject', 'Subject'],
  ], { value: (x) => x[0], label: (x) => x[1] });
  return el('div', { class: 'filters' }, [
    mk(T.SUBJECTS, 'subject', 'All subjects'),
    mk(T.TYPES, 'type', 'All types', { value: (x) => x.value, label: (x) => x.label }),
    mk(T.TUB, 'tub', 'TU & B', { value: (x) => x.value, label: (x) => x.label }),
    mk(T.DIFFICULTIES, 'difficulty', 'All difficulties', { value: (x) => x.value, label: (x) => x.label }),
    el('div', { class: 'spacer' }),
    el('span', { class: 'filter-label', text: 'Sort:' }), sortSel,
  ]);
}

function canFinalize() {
  return !CONFIG.restrictFinalizeToReviewers || ['reviewer', 'admin'].includes(app.user.role);
}

function reviewCard(q) {
  return el('div', { class: 'qcard' }, [
    el('div', { class: 'qcard-main' }, [
      el('div', { class: 'qcard-top' }, [
        el('span', { class: 'qid', text: '#' + q.humanId }),
        el('span', { class: 'chip warn', text: 'Review #' + q.status }),
        el('span', { class: 'chip', text: `${q.tub} · ${q.type}` }),
        el('span', { class: 'chip', text: q.subject }),
        el('span', { class: 'chip subtle', text: q.subcat }),
        el('span', { class: 'chip subtle', text: 'Diff ' + (q.difficulty ?? '—') }),
        el('span', { class: 'chip subtle', text: 'by ' + (q.writerInitials || q.writerName || '?') }),
        editLoad(q) ? el('span', { class: 'chip subtle', text: `${editLoad(q)} edit${editLoad(q) > 1 ? 's' : ''}/sugg.` }) : el('span', { class: 'chip subtle', text: 'untouched' }),
      ]),
      el('div', { class: 'qcard-text', html: renderMixedToString(q.questionText).slice(0, 600) }),
    ]),
    el('div', { class: 'card-actions' }, [el('button', { class: 'btn primary sm', text: 'Open review', onclick: () => openReview(q) })]),
  ]);
}

function openReview(q) {
  if (frozenGate(q)) return;
  const comment = el('textarea', { class: 'inp', rows: 3, placeholder: 'Suggestions for the writer (required when requesting changes)…' });
  const msg = el('div', { class: 'form-msg' });

  // Live region: question detail + pending suggestions, refreshed in real time.
  const live = el('div', {});
  const renderLive = (cur) => {
    clear(live);
    if (!cur) { live.appendChild(el('p', { text: 'This question is no longer available.' })); return; }
    live.appendChild(questionDetail(cur));
    live.appendChild(el('hr', {}));
    live.appendChild(suggestionsSection(cur, false));
  };
  const stop = S().watchOne(q.id, renderLive);

  const body = el('div', {}, [
    live,
    el('hr', {}),
    suggestionComposer(q),
    el('hr', {}),
    el('h4', { text: 'Your review' }),
    comment, msg,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', {
        class: 'btn ghost sm', text: 'Add comment only', onclick: async () => {
          if (!comment.value.trim()) { msg.className = 'form-msg error'; msg.textContent = 'Write a comment first.'; return; }
          await S().addComment(q.id, comment.value.trim()); toast('Comment added.'); m.close();
        },
      }),
      el('button', {
        class: 'btn warn', text: 'Request changes ↩', onclick: async () => {
          if (!comment.value.trim()) { msg.className = 'form-msg error'; msg.textContent = 'Please add suggestions before sending back.'; return; }
          await S().requestChanges(q.id, comment.value.trim());
          toast('Sent back to the writer.', 'success'); m.close();
        },
      }),
      el('button', {
        class: 'btn', text: 'Looks good ✓', title: 'Sign off without changes — bumps the review count and keeps it in the queue',
        onclick: async () => {
          await S().approveReview(q.id, comment.value.trim());
          toast('Marked as looking good — review count bumped.', 'success'); m.close();
        },
      }),
      canArchive(q) ? el('button', {
        class: 'btn danger', text: '🪦 Remove', title: 'Take this out of the review queue (kept in the Graveyard)',
        onclick: () => archiveDialog(q, () => m.close()),
      }) : null,
      canFinalize() ? el('button', {
        class: 'btn primary', text: 'Approve & finalize ★', onclick: async () => {
          if (!(await confirmDialog('Approve this question and move it to the finalized database?', { confirmText: 'Finalize' }))) return;
          await S().finalize(q.id, comment.value.trim());
          toast('Finalized! 🎉', 'success'); m.close();
        },
      }) : el('span', { class: 'muted sm', text: 'Only reviewers/admins can finalize.' }),
    ]),
  ]);
  const m = modal(`Reviewing question #${q.humanId}`, body, { wide: true, onClose: stop });
}

// ── View: Finalized ────────────────────────────────────────────────────────────────
function viewFinalized() {
  const host = clear(view());
  const filters = { subject: '', subcat: '', type: '', tub: '', difficulty: '', writer: '', q: '', sort: 'newest' };

  const subjectSel = el('select', { class: 'inp sm' });
  fillSelect(subjectSel, T.SUBJECTS, { placeholder: 'All subjects' });
  const subcatSel = el('select', { class: 'inp sm' });
  fillSelect(subcatSel, [], { placeholder: 'All subcategories' });
  const typeSel = el('select', { class: 'inp sm' });
  fillSelect(typeSel, T.TYPES, { value: (x) => x.value, label: (x) => x.label, placeholder: 'All types' });
  const tubSel = el('select', { class: 'inp sm' });
  fillSelect(tubSel, T.TUB, { value: (x) => x.value, label: (x) => x.label, placeholder: 'TU & B' });
  const diffSel = el('select', { class: 'inp sm' });
  fillSelect(diffSel, T.DIFFICULTIES, { value: (x) => x.value, label: (x) => x.label, placeholder: 'All difficulties' });
  const writerInp = el('input', { class: 'inp sm', placeholder: 'Writer initials' });
  const search = el('input', { class: 'inp sm grow', placeholder: 'Search question text…' });
  const sortSel = el('select', { class: 'inp sm' });
  fillSelect(sortSel, [['newest', 'Newest'], ['oldest', 'Oldest'], ['id', 'ID'], ['difficulty', 'Difficulty'], ['subject', 'Subject']], { value: (x) => x[0], label: (x) => x[1] });

  subjectSel.addEventListener('change', () => {
    filters.subject = subjectSel.value; filters.subcat = '';
    fillSelect(subcatSel, T.subcatsFor(subjectSel.value), { placeholder: 'All subcategories' });
    apply();
  });
  const bind = (node, key, ev = 'change') => node.addEventListener(ev, () => { filters[key] = node.value; apply(); });
  bind(subcatSel, 'subcat'); bind(typeSel, 'type'); bind(tubSel, 'tub'); bind(diffSel, 'difficulty');
  bind(writerInp, 'writer', 'input'); bind(search, 'q', 'input'); bind(sortSel, 'sort');

  const tableHost = el('div', { class: 'table-host' });
  const countLabel = el('span', { class: 'muted sm' });

  const exportCsv = el('button', { class: 'btn ghost sm', text: '⬇ CSV', onclick: () => downloadCsv(currentRows) });
  const exportJson = el('button', { class: 'btn ghost sm', text: '⬇ JSON', onclick: () => downloadJson(currentRows) });

  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [el('h1', { text: 'Finalized database' }), el('p', { class: 'muted', text: 'Approved questions. Filter, sort, search, and export.' })]),
    el('div', { class: 'filters wrap' }, [subjectSel, subcatSel, typeSel, tubSel, diffSel, writerInp, search, el('span', { class: 'filter-label', text: 'Sort:' }), sortSel, el('div', { class: 'spacer' }), exportCsv, exportJson]),
    countLabel,
    tableHost,
  ]));

  let all = []; let currentRows = [];
  const apply = () => {
    currentRows = all.filter((q) => (!filters.subject || q.subject === filters.subject)
      && (!filters.subcat || q.subcat === filters.subcat)
      && (!filters.type || q.type === filters.type)
      && (!filters.tub || q.tub === filters.tub)
      && (!filters.difficulty || String(q.difficulty) === filters.difficulty)
      && (!filters.writer || (q.writerInitials || '').toLowerCase().includes(filters.writer.toLowerCase()))
      && (!filters.q || (q.questionText || '').toLowerCase().includes(filters.q.toLowerCase()) || (q.answerLine || '').toLowerCase().includes(filters.q.toLowerCase())));
    const fsort = { newest: (a, b) => (b.finalizedAt || 0) - (a.finalizedAt || 0), oldest: (a, b) => (a.finalizedAt || 0) - (b.finalizedAt || 0), id: (a, b) => a.humanId - b.humanId, difficulty: (a, b) => (a.difficulty || 0) - (b.difficulty || 0), subject: (a, b) => (a.subject || '').localeCompare(b.subject || '') };
    currentRows.sort(fsort[filters.sort]);
    countLabel.textContent = `${currentRows.length} question${currentRows.length === 1 ? '' : 's'}`;
    renderTable(tableHost, currentRows);
  };

  app.unsub = watchQuestions({ finalized: true }, (rows) => { all = rows; apply(); });
}

function renderTable(host, rows) {
  clear(host);
  if (!rows.length) { host.appendChild(emptyState('No finalized questions match these filters.')); return; }
  const head = el('tr', {}, ['ID', 'TU/B', 'Subject', 'Subcat', 'Type', 'Diff', 'Reviews', 'Writer', 'Question', ''].map((h) => el('th', { text: h })));
  const body = el('tbody', {}, rows.map((q) => {
    const text = (q.questionText || '').replace(/\$[^$]*\$/g, '∎').replace(/\\[a-zA-Z]+\{([^}]*)\}/g, '$1').slice(0, 90);
    return el('tr', {}, [
      el('td', { text: '#' + q.humanId }),
      el('td', { text: q.tub }),
      el('td', { text: q.subject }),
      el('td', { class: 'nowrap-sm', text: q.subcat }),
      el('td', { text: q.type }),
      el('td', { text: q.difficulty ?? '—' }),
      el('td', { text: q.status }),
      el('td', { text: q.writerInitials || '—' }),
      el('td', { class: 'q-cell', text: text + (q.questionText && q.questionText.length > 90 ? '…' : '') }),
      el('td', { class: 'nowrap-sm' }, [
        el('button', { class: 'btn ghost xs', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
        el('button', { class: 'btn ghost xs', text: 'Edit', style: 'margin-left:6px', onclick: () => editFromCompile(q) }),
        app.user.role === 'admin' ? el('button', { class: 'btn ghost xs', text: 'Unfinalize', style: 'margin-left:6px', title: 'Send back to the review queue', onclick: () => unfinalizeDialog(q) }) : null,
        app.user.role === 'admin' ? el('button', { class: 'btn danger xs', text: 'Remove', style: 'margin-left:6px', title: 'Move to the Graveyard (kept, not deleted)', onclick: () => archiveDialog(q) }) : null,
      ]),
    ]);
  }));
  host.appendChild(el('table', { class: 'qtable' }, [el('thead', {}, [head]), body]));
}

// ── Export helpers ───────────────────────────────────────────────────────────────
function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function downloadCsv(rows, filename = 'finalized-questions.csv') {
  const headers = ['TU/B', 'Subject', 'Type', 'Subcat', 'Question Text', 'IF SA - Answer Line', 'W', 'X', 'Y', 'Z', 'IF MC - Answer', 'IF MC - Answer Text', 'Difficulty', 'Status', 'ID', 'Source', 'Writer Initials', 'Image Link'];
  const lines = [headers.join(',')];
  for (const q of rows) {
    // The ALL-CAPS answer-key reading of the correct choice (falls back to a live
    // computation for records saved before mcAnswerText existed).
    const mcAnswerText = q.type === 'MC'
      ? (q.mcAnswerText || allCapsPreservingLatex(q.choices?.[q.mcAnswer] || '')) : '';
    lines.push([q.tub, q.subject, q.type, q.subcat, q.questionText, q.type === 'SA' ? q.answerLine : '', q.choices?.W, q.choices?.X, q.choices?.Y, q.choices?.Z, q.type === 'MC' ? q.mcAnswer : '', mcAnswerText, q.difficulty, q.status, q.humanId, q.source, q.writerInitials, q.imageUrl || ''].map(csvEscape).join(','));
  }
  triggerDownload(new Blob([lines.join('\n')], { type: 'text/csv' }), filename);
}
function downloadJson(rows) {
  triggerDownload(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), 'finalized-questions.json');
}
function triggerDownload(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a); a.click(); a.remove();
}

// ── View: Statistics ──────────────────────────────────────────────────────────────
// Summary of the whole bank: headline tiles, per-subject progress toward
// finalized, and finalized breakdowns by difficulty / type / writer.
function viewStats() {
  const host = clear(view());
  const content = el('div', {});
  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [el('h1', { text: 'Statistics' }), el('p', { class: 'muted', text: 'Where the question bank stands — written, in review, and finalized.' })]),
    content,
  ]));

  const draw = () => {
    const all = activeQuestions();
    const removed = (app.allQuestions || []).length - all.length;
    const fin = all.filter((q) => q.state === 'finalized');
    const byState = (st) => all.filter((q) => q.state === st).length;
    const pendingSugs = all.reduce((n, q) => n + (q.suggestions || []).filter((s) => s.status === 'pending').length, 0);

    clear(content);
    if (!all.length) { content.appendChild(emptyState('No questions yet — statistics will appear once writing starts.', 'Write the first one', () => navigate('write'))); return; }

    // ── Headline tiles ──
    const tile = (label, value, sub) => el('div', { class: 'stat-tile' }, [
      el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: String(value) }),
      sub ? el('div', { class: 'stat-sub', text: sub }) : null,
    ]);
    content.appendChild(el('div', { class: 'stat-tiles' }, [
      tile('Total questions', all.length),
      tile('Finalized', fin.length, all.length ? Math.round((fin.length / all.length) * 100) + '% of bank' : null),
      tile('In review', byState('in_review')),
      tile('Needing revision', byState('changes_requested')),
      tile('Drafts', byState('draft')),
      tile('Pending suggestions', pendingSugs),
      removed ? tile('Removed (graveyard)', removed) : null,
    ]));

    // ── Per-subject progress (finalized vs total) ──
    const countBy = (rows, key) => {
      const m = new Map();
      for (const q of rows) { const k = key(q) || '—'; m.set(k, (m.get(k) || 0) + 1); }
      return m;
    };
    const subjTotal = countBy(all, (q) => q.subject);
    const subjFin = countBy(fin, (q) => q.subject);
    const subjects = T.SUBJECTS.filter((s) => subjTotal.has(s)).concat([...subjTotal.keys()].filter((s) => !T.SUBJECTS.includes(s)));
    const maxSubj = Math.max(...subjects.map((s) => subjTotal.get(s) || 0), 1);
    content.appendChild(el('div', { class: 'card stat-card' }, [
      el('h3', { text: 'By subject — finalized vs written' }),
      el('div', { class: 'bar-list' }, subjects.map((s) => {
        const total = subjTotal.get(s) || 0, f = subjFin.get(s) || 0;
        return el('div', { class: 'bar-row' }, [
          el('span', { class: 'bar-label', text: s }),
          el('div', { class: 'bar-area' }, [
            el('div', { class: 'bar-track', style: `width:${(total / maxSubj) * 100}%` }, [
              el('div', { class: 'bar-fill', style: `width:${total ? (f / total) * 100 : 0}%` }),
            ]),
            el('span', { class: 'bar-value', text: `${f} / ${total}` }),
          ]),
        ]);
      })),
      el('p', { class: 'muted sm', style: 'margin:10px 0 0', text: 'Filled portion = finalized; full track = all written questions in that subject.' }),
    ]));

    // ── Finalized breakdowns ──
    const barChart = (title, entries, denomLabel) => {
      const max = Math.max(...entries.map(([, n]) => n), 1);
      return el('div', { class: 'card stat-card' }, [
        el('h3', { text: title }),
        entries.length
          ? el('div', { class: 'bar-list' }, entries.map(([label, n]) => el('div', { class: 'bar-row' }, [
              el('span', { class: 'bar-label', text: label, title: label }),
              el('div', { class: 'bar-area' }, [
                el('div', { class: 'bar-track plain', style: `width:${(n / max) * 100}%` }, [el('div', { class: 'bar-fill', style: 'width:100%' })]),
                el('span', { class: 'bar-value', text: String(n) }),
              ]),
            ])))
          : el('p', { class: 'muted sm', text: `No ${denomLabel} yet.` }),
      ]);
    };

    const diffLabels = Object.fromEntries(T.DIFFICULTIES.map((d) => [String(d.value), d.label]));
    const byDiff = [...countBy(fin, (q) => String(q.difficulty ?? '—')).entries()]
      .sort((a, b) => (a[0] === '—' ? 99 : +a[0]) - (b[0] === '—' ? 99 : +b[0]))
      .map(([k, n]) => [diffLabels[k] ? `${k} — ${diffLabels[k]}` : k, n]);

    const byType = [...countBy(fin, (q) => `${q.tub || '?'} · ${q.type || '?'}`).entries()].sort((a, b) => b[1] - a[1]);

    const byWriter = [...countBy(fin, (q) => q.writerInitials || '—').entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);

    content.appendChild(el('div', { class: 'stat-grid' }, [
      barChart('Finalized by difficulty', byDiff, 'finalized questions'),
      barChart('Finalized by round type', byType, 'finalized questions'),
    ]));
    content.appendChild(barChart('Finalized by writer', byWriter, 'finalized questions'));

    // ── Review activity (across submitted + finalized questions) ──
    const submitted = all.filter((q) => q.state !== 'draft');   // ever entered review
    const changeReqTotal = all.reduce((n, q) => n + (q.history || []).filter((h) => h.action === 'changes_requested').length, 0);

    // Review rounds (status) for finalized questions.
    const finRounds = fin.map((q) => q.status || 0).filter((n) => n > 0);
    const avgRounds = finRounds.length ? finRounds.reduce((a, b) => a + b, 0) / finRounds.length : 0;
    const firstPass = finRounds.filter((n) => n === 1).length;
    const roundsDist = countBy(fin.filter((q) => (q.status || 0) > 0), (q) => (q.status >= 4 ? '4+' : String(q.status)));

    // Suggestion outcomes across every question.
    const sugStatus = { pending: 0, accepted: 0, rejected: 0, withdrawn: 0 };
    for (const q of all) for (const s of (q.suggestions || [])) sugStatus[s.status] = (sugStatus[s.status] || 0) + 1;
    const totalSug = Object.values(sugStatus).reduce((a, b) => a + b, 0);

    // Per-reviewer activity from history + suggestions.
    const reviewerActivity = new Map();
    const bump = (name, key) => {
      const nm = name || '—';
      const r = reviewerActivity.get(nm) || { suggestions: 0, changes: 0, finalized: 0, comments: 0 };
      r[key]++; reviewerActivity.set(nm, r);
    };
    for (const q of all) {
      for (const s of (q.suggestions || [])) bump(s.byName, 'suggestions');
      for (const h of (q.history || [])) {
        if (h.action === 'changes_requested') bump(h.byName, 'changes');
        else if (h.action === 'finalized') bump(h.byName, 'finalized');
        else if (h.action === 'comment') bump(h.byName, 'comments');
      }
    }
    const reviewerRows = [...reviewerActivity.entries()]
      .map(([name, r]) => [name, r, r.suggestions + r.changes + r.finalized + r.comments])
      .sort((a, b) => b[2] - a[2]).slice(0, 12);

    content.appendChild(el('h2', { class: 'stat-section', text: 'Review activity' }));
    content.appendChild(el('div', { class: 'stat-tiles' }, [
      tile('Submitted (ever reviewed)', submitted.length),
      tile('In review now', byState('in_review')),
      tile('Avg reviews to finalize', avgRounds ? avgRounds.toFixed(1) : '—', fin.length ? `${firstPass} finalized first-pass` : null),
      tile('Change requests', changeReqTotal),
      tile('Suggestions', totalSug, totalSug ? `${sugStatus.accepted} accepted · ${sugStatus.pending} pending` : null),
    ]));

    const roundsEntries = [...roundsDist.entries()]
      .sort((a, b) => (a[0] === '4+' ? 4 : +a[0]) - (b[0] === '4+' ? 4 : +b[0]))
      .map(([k, n]) => [k === '1' ? '1 review' : `${k} reviews`, n]);
    const sugEntries = [['Accepted', sugStatus.accepted], ['Rejected', sugStatus.rejected], ['Pending', sugStatus.pending], ['Withdrawn', sugStatus.withdrawn]].filter(([, n]) => n > 0);
    content.appendChild(el('div', { class: 'stat-grid' }, [
      barChart('Reviews to finalize', roundsEntries, 'finalized questions'),
      barChart('Suggestions by outcome', sugEntries, 'suggestions'),
    ]));

    // ── Distribution of approvals per question ──
    // Accepted suggested edits + "looks good" sign-offs a question has picked up.
    const approvalsFor = (q) =>
      (q.suggestions || []).filter((s) => s.status === 'accepted').length +
      (q.history || []).filter((h) => h.action === 'approved').length;
    const approvalDist = new Map();   // count → number of questions
    for (const q of submitted) { const n = approvalsFor(q); approvalDist.set(n, (approvalDist.get(n) || 0) + 1); }
    const maxApprovals = Math.max(0, ...approvalDist.keys());
    const CAP = 5;                    // bucket everything above this as "N+"
    const approvalBuckets = new Map();
    for (const [n, qty] of approvalDist) {
      const k = n >= CAP && maxApprovals > CAP ? CAP : n;
      approvalBuckets.set(k, (approvalBuckets.get(k) || 0) + qty);
    }
    const approvalEntries = [...approvalBuckets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([k, qty]) => {
        const capped = k === CAP && maxApprovals > CAP;
        const label = (capped ? `${k}+` : String(k)) + ' approval' + (k === 1 && !capped ? '' : 's');
        return [k === 0 ? 'None yet' : label, qty];
      });
    content.appendChild(barChart('Questions by approvals (accepted edits + sign-offs)', approvalEntries, 'reviewed questions'));

    content.appendChild(el('div', { class: 'card stat-card' }, [
      el('h3', { text: 'Reviewer activity' }),
      reviewerRows.length
        ? el('div', { class: 'table-host' }, [el('table', { class: 'qtable' }, [
            el('thead', {}, [el('tr', {}, ['Reviewer', 'Suggestions', 'Changes requested', 'Finalized', 'Comments'].map((h) => el('th', { text: h })))]),
            el('tbody', {}, reviewerRows.map(([name, r]) => el('tr', {}, [
              el('td', { text: name }),
              el('td', { text: String(r.suggestions) }),
              el('td', { text: String(r.changes) }),
              el('td', { text: String(r.finalized) }),
              el('td', { text: String(r.comments) }),
            ]))),
          ])])
        : el('p', { class: 'muted sm', text: 'No review activity yet.' }),
    ]));
  };

  draw();
  const onData = () => { if (currentRoute() === 'stats') draw(); };
  document.addEventListener('sbq-allquestions', onData);
  app.unsub = () => document.removeEventListener('sbq-allquestions', onData);
}

// ── Round compilation → LaTeX ─────────────────────────────────────────────────────
// Mirrors the BSBcompile `question_to_TeX.py` output so compiled rounds line up
// with the format writers/editors already use.
function questionToTex(q) {
  let tex = (q.subject || '') + '\\;\\;--\\;\\;';
  tex += q.type === 'SA' ? '\\emph{Short Answer}\\quad ' : '\\emph{Multiple Choice}\\quad ';
  tex += (q.questionText || '').trim();
  if (q.type === 'SA') {
    tex += '\\\\ \\newline ANSWER: ' + allCapsPreservingLatex((q.answerLine || '').trim());
  } else {
    const ch = q.choices || {};
    tex += '\\newline \\\\ W) ' + (ch.W ?? '');
    tex += '\\\\ X) ' + (ch.X ?? '');
    tex += '\\\\ Y) ' + (ch.Y ?? '');
    tex += '\\\\ Z) ' + (ch.Z ?? '');
    const letter = q.mcAnswer || '';
    const answerText = q.mcAnswerText || allCapsPreservingLatex(ch[letter] || '');
    tex += '\\\\ \\newline ANSWER: ' + letter + ') ' + answerText;
  }
  return tex;
}

// Preamble for a standalone, compilable round — the Berkeley Science Bowl round
// template. Everything from \documentclass up to (but not including)
// \begin{document}; the \roundnumber macro is prepended per-export.
const ROUND_TEX_PREAMBLE = [
  '\\documentclass[12pt]{article}',
  '',
  '\\usepackage{graphicx}',
  '\\usepackage[top=0.75in, bottom=0.75in, left=0.75in, right=0.75in]{geometry}',
  '\\usepackage{newtx}',
  '\\usepackage{multicol}',
  '\\usepackage{csvsimple}',
  '\\usepackage{xfp}',
  '\\usepackage{enumitem}',
  '\\usepackage{fancyhdr}',
  '\\usepackage[T1]{fontenc}',
  '\\usepackage{xcolor}',
  '',
  '\\ifdefined\\draftmode',
  '  \\usepackage{draftwatermark}',
  '  \\SetWatermarkScale{3}',
  '\\fi',
  '',
  '\\usepackage[version=4]{mhchem}',
  '\\usepackage{amsmath}',
  '\\usepackage{braket}',
  '',
  '\\setlength{\\parindent}{0pt}',
  '\\pagestyle{fancy}',
  '\\fancyhf{}',
  '\\setlength{\\footskip}{100pt}',
  '\\renewcommand{\\headrulewidth}{0pt}',
  '\\lfoot{{Berkeley Science Bowl Round \\roundnumber}}',
  '\\cfoot{\\makebox[\\textwidth][r]{Page \\thepage \\hspace{0.5cm}}}',
  '',
  '\\newcommand{\\pron}[1]{\\textit{\\textbf{[#1]}}}',
  '\\newcommand{\\readas}[1]{(read: \\textit{#1})}',
  '\\newcommand{\\readernote}[1]{(\\textit{#1})}',
].join('\n');

const texArg = (s) => String(s == null ? '' : s).replace(/([#$%&_{}])/g, '\\$1');

// Collect every "<word> \pron{guide}" appearing in the round (question text,
// answer, and MC choices), de-duplicated, in export order, for the front-page box.
function collectPronGuides(pairs) {
  const seen = new Set();
  const out = [];
  const scan = (q) => {
    if (!q) return;
    const fields = [q.questionText, q.answerLine, q.mcAnswerText,
      q.choices?.W, q.choices?.X, q.choices?.Y, q.choices?.Z];
    for (const f of fields) {
      if (!f) continue;
      const re = /(\S+)\s*\\pron\{([^}]*)\}/g;
      let m;
      while ((m = re.exec(f))) {
        const word = m[1].replace(/^[([{]+/, '').replace(/[),.;:]+$/, '');
        const entry = `${word} \\pron{${m[2]}}`;
        const key = entry.toLowerCase();
        if (!seen.has(key)) { seen.add(key); out.push(entry); }
      }
    }
  };
  for (const p of pairs) { scan(p.tu); scan(p.b); }
  return out;
}

function buildRoundTex(pairs, { roundNumber = '', fullDocument = true } = {}) {
  const lines = [];
  let n = 1;
  for (const pair of pairs) {
    lines.push('\\begin{center} \\textbf{TOSS-UP} \\end{center}', '');
    lines.push(`${n}) ${questionToTex(pair.tu)}`, '');
    lines.push(`\\begin{center} \\textbf{${pair.b.tub === 'VB' ? 'VISUAL BONUS' : 'BONUS'}} \\end{center}`, '');
    lines.push(`${n}) ${questionToTex(pair.b)}`, '');
    lines.push(n % 2 === 0 ? '\\pagebreak' : '\\hrulefill', '');
    n++;
  }
  const body = lines.join('\n');
  if (!fullDocument) return body;

  const guides = collectPronGuides(pairs);
  const pronContent = guides.length
    ? guides.join(' \\\\\n\t\t\t\t')
    : 'No pronunciation guides.';
  const pronBox = [
    '\\begin{center}',
    '\\setlength{\\fboxsep}{1em}',
    '\t\t\\fbox{\\parbox{5.5in}{\\centering',
    `\t\t\t\t${pronContent}`,
    '\t\t}}',
    '\\end{center}',
  ].join('\n');

  return [
    `\\newcommand{\\roundnumber}{${texArg(roundNumber)}}%\\def\\draftmode{1}`,
    '%\\newcommand{\\timewarning}{9:00}',
    '% INSERT ROUND NUMBER ABOVE',
    '',
    ROUND_TEX_PREAMBLE,
    '',
    '\\begin{document}',
    '',
    '\\newgeometry{left=1in, right=1in}',
    '\\vspace*{1cm}',
    '\\begin{center}',
    '  \\begin{huge}',
    '    {\\fontfamily{lmss}\\selectfont',
    '      \\textbf{2026 Berkeley Science Bowl}',
    '      \\vspace{10pt} \\par Round \\roundnumber',
    '    }',
    '  \\end{huge}',
    '\\end{center}',
    '',
    '\\vspace{1em}',
    '',
    '\\ifdefined\\timewarning',
    '\\restoregeometry',
    '\\fi',
    '',
    pronBox,
    '',
    '\\pagebreak',
    '',
    body,
    '\\end{document}',
    '',
  ].join('\n');
}

// One category across every round draft, for checking overlap between rounds.
// `rounds` is [{ name, roundNumber, pairs: [{ tu, b }] }] in draft order; a missing
// half of a pair is null. Each question is tagged with its ID, subcategory and
// difficulty so near-duplicates are easy to trace back.
function buildCategoryTex(subject, rounds) {
  const tag = (q) => `\\textcolor{gray}{\\small [\\#${texArg(q.humanId ?? '?')} \\textperiodcentered{} ${texArg(q.subcat || '—')} \\textperiodcentered{} Difficulty ${texArg(q.difficulty ?? '—')}]}`;
  const half = (label, q, n) => [
    `\\begin{center} \\textbf{${label}} \\end{center}`, '',
    q ? `${n}) ${tag(q)} \\\\ ${questionToTex(q)}` : `${n}) \\textit{(empty slot)}`, '',
  ];
  const body = [];
  let total = 0;
  for (const r of rounds) {
    const heading = (r.roundNumber ? `Round ${r.roundNumber}` : 'Round —') + (r.name ? ` (${r.name})` : '');
    body.push(`\\section*{${texArg(heading)}}`, '');
    if (!r.pairs.length) { body.push(`\\textit{No ${texArg(subject)} questions placed.}`, '', '\\bigskip', ''); continue; }
    r.pairs.forEach((p, i) => {
      body.push(...half('TOSS-UP', p.tu, i + 1));
      body.push(...half(p.b?.tub === 'VB' ? 'VISUAL BONUS' : 'BONUS', p.b, i + 1));
      body.push('\\hrulefill', '');
      total += (p.tu ? 1 : 0) + (p.b ? 1 : 0);
    });
    body.push('\\pagebreak', '');
  }
  return [
    '\\newcommand{\\roundnumber}{}',
    ROUND_TEX_PREAMBLE,
    `\\lfoot{{Berkeley Science Bowl --- ${texArg(subject)}, all rounds}}`,
    '',
    '\\begin{document}',
    '',
    '\\begin{center}',
    `  {\\fontfamily{lmss}\\selectfont\\huge\\textbf{${texArg(subject)} --- All Rounds}}`,
    '',
    `  \\vspace{6pt} ${total} question${total === 1 ? '' : 's'} across ${rounds.length} round${rounds.length === 1 ? '' : 's'}`,
    '\\end{center}',
    '',
    ...body,
    '\\end{document}',
    '',
  ].join('\n');
}

// BSBcompile ordering: group complete pairs by subject, shuffle within each
// subject, then round-robin across subjects so categories interleave.
function interleaveShuffle(pairs) {
  const byCat = new Map();
  for (const p of pairs) {
    if (!byCat.has(p.subject)) byCat.set(p.subject, []);
    byCat.get(p.subject).push(p);
  }
  for (const list of byCat.values()) list.sort(() => Math.random() - 0.5);
  const cats = [...byCat.keys()];
  const out = [];
  while (cats.some((c) => byCat.get(c).length)) {
    cats.sort(() => Math.random() - 0.5);
    for (const c of cats) { const list = byCat.get(c); if (list.length) out.push(list.shift()); }
  }
  return out;
}

// ── Round compilation → MoSS packet JSON ─────────────────────────────────────────
// MoSS (scibowl-org/apps/moss) reads { packet, year, questions[] } and renders
// only $…$ math (KaTeX, no mhchem), \textbf{…}, and text-mode _{…}/^{…}. Our
// writer macros are rewritten into that subset so they display instead of
// showing raw backslashes.
const MOSS_CATEGORY = {
  'Biology': 'BIOLOGY', 'Chemistry': 'CHEMISTRY', 'Earth and Space': 'EARTH_SPACE',
  'Energy': 'ENERGY', 'Math': 'MATH', 'Physics': 'PHYSICS',
};

// Index just past the "}" matching the "{" at src[open].
function closeBrace(src, open) {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return j + 1;
  }
  return src.length;
}

// Best-effort \ce{…} → subscripts/superscripts MoSS understands (H2SO4 → H_{2}SO_{4}).
function ceToScripts(s) {
  return s
    .replace(/([A-Za-z)\]])(\d+)/g, '$1_{$2}')
    .replace(/\^(\d*[+-])/g, '^{$1}')
    .replace(/<=>/g, '⇌').replace(/->/g, '→');
}

function mossText(src, inMath = false) {
  if (!src) return '';
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '$' && !inMath) {
      const end = src.indexOf('$', i + 1);
      if (end === -1) { out += src.slice(i); break; }
      out += '$' + mossText(src.slice(i + 1, end), true) + '$';
      i = end + 1; continue;
    }
    if (c === '\\') {
      const m = /^\\([a-zA-Z]+)\s*/.exec(src.slice(i));
      if (m && src[i + m[0].length] === '{') {
        const open = i + m[0].length;
        const end = closeBrace(src, open);
        const arg = src.slice(open + 1, end - 1);
        let rep = null;
        switch (m[1]) {
          case 'ce': case 'pu':
            rep = inMath ? '\\mathrm{' + ceToScripts(arg) + '}' : ceToScripts(arg); break;
          case 'pron': rep = inMath ? null : '\\textbf{[' + arg + ']}'; break;
          case 'readas': rep = inMath ? null : '(read: ' + mossText(arg) + ')'; break;
          case 'readernote': rep = inMath ? null : '(' + mossText(arg) + ')'; break;
          case 'textit': case 'emph': rep = inMath ? null : mossText(arg); break;
          case 'textbf': rep = inMath ? null : '\\textbf{' + mossText(arg) + '}'; break;
        }
        if (rep != null) { out += rep; i = end; continue; }
      }
      out += src.slice(i, i + 2); i += 2; continue;
    }
    out += c; i++;
  }
  return out;
}

function questionToMoss(q, id, pairId, questionType, source) {
  const mc = q.type === 'MC';
  return {
    id,
    pair_id: pairId,
    question_type: questionType,
    question_style: mc ? 'MULTIPLE_CHOICE' : 'SHORT_ANSWER',
    category: MOSS_CATEGORY[q.subject] || String(q.subject || '').toUpperCase().replace(/\W+/g, '_'),
    question_text: mossText((q.questionText || '').trim()),
    options: mc ? T.MC_SLOTS.map((s) => mossText((q.choices?.[s] ?? '').trim())) : [],
    correct_answer: mc ? (q.mcAnswer || '') : mossText(allCapsPreservingLatex((q.answerLine || '').trim())),
    source,
  };
}

function buildRoundMoss(pairs, { packet, source, year = new Date().getFullYear() }) {
  const questions = [];
  pairs.forEach((pair, i) => {
    questions.push(questionToMoss(pair.tu, questions.length + 1, i + 1, 'TOSSUP', source));
    questions.push(questionToMoss(pair.b, questions.length + 1, i + 1, 'BONUS', source));
  });
  return { packet, year, questions };
}

// ── Compile drafts (localStorage) ─────────────────────────────────────────────────
// A round draft records its composition, the question id sitting in every slot,
// the round number, and the export options. Drafts are SHARED with all members and
// persisted to the backend (Firestore in firebase mode); slot ids are re-hydrated
// to live question objects when a draft is opened. Which tabs a person has open is
// per-device UI state kept in localStorage (see UI_KEY below), not synced.
const COMPILE_UI_KEY = 'sbq-compile-ui';
const LEGACY_DRAFTS_KEY = 'sbq-compile-drafts';      // pre-sync local bundle
const LEGACY_PROGRESS_KEY = 'sbq-compile-progress';  // original single autosave

function blankDraftState() {
  return {
    composition: T.ROUND_COMPOSITION.map((c) => ({ subject: c.subject, pairs: c.pairs })),
    slots: [],
    roundNumber: '1',
    exportOrder: 'shuffle',
    fullDoc: true,
  };
}

function newDraftState(name, state) {
  const base = blankDraftState();
  const s = state || {};
  return {
    name: name || 'Untitled draft',
    composition: (Array.isArray(s.composition) ? s.composition : base.composition).map((c) => ({ subject: c.subject, pairs: c.pairs })),
    slots: (Array.isArray(s.slots) ? s.slots : base.slots).map((x) => ({ subject: x.subject, tu: x.tu || null, b: x.b || null })),
    roundNumber: s.roundNumber ?? base.roundNumber,
    exportOrder: state ? exportOrderOf(s) : base.exportOrder,
    shuffle: state ? exportOrderOf(s) === 'shuffle' : true,
    fullDoc: s.fullDoc ?? base.fullDoc,
  };
}

// Upload any drafts left in localStorage by the pre-sync version so a compiler's
// in-progress work survives the switch to backend-synced drafts. Runs once (it
// clears the local keys afterwards). Returns true if it created anything.
async function migrateLegacyDrafts() {
  const toCreate = [];
  let bundle = null, legacy = null;
  try { bundle = JSON.parse(localStorage.getItem(LEGACY_DRAFTS_KEY) || 'null'); } catch {}
  try { legacy = JSON.parse(localStorage.getItem(LEGACY_PROGRESS_KEY) || 'null'); } catch {}
  if (bundle && Array.isArray(bundle.drafts) && bundle.drafts.length) {
    for (const d of bundle.drafts) toCreate.push(newDraftState(d.name, d));
  } else if (legacy) {
    toCreate.push(newDraftState('Draft 1', legacy));
  }
  for (const st of toCreate) { try { await S().saveCompileDraft(st); } catch (e) { console.error('migrate draft', e); } }
  if (toCreate.length) { try { localStorage.removeItem(LEGACY_DRAFTS_KEY); localStorage.removeItem(LEGACY_PROGRESS_KEY); } catch {} }
  return toCreate.length > 0;
}

// ── Compile: editing and reviewing questions in place ─────────────────────────────
// Any approved member may edit any question, finalized or not. Authors edit
// their own unfinalized questions in the normal editor; everything else goes
// through the peer editor, which logs the edit in the history and never changes
// the question's state (a finalized question stays finalized).
function editFromCompile(q) {
  if (q.writerUid === app.user.uid && q.state !== 'finalized') return openEditor(q);
  if (app.user.role === 'admin' && q.state === 'finalized') return openAdminEditor(q);
  return openPeerEditor(q);
}

// Edit someone else's question. The person chooses: save the change directly
// (logged in the history), or send it to the author as a suggestion to review.
function openPeerEditor(q) {
  if (frozenGate(q)) return;
  const form = buildQuestionForm(q);
  const msgHost = el('div', {});
  const finish = (errors) => { clear(msgHost); if (errors.length) msgHost.appendChild(errorBox(errors)); };
  const isAdmin = app.user.role === 'admin';
  const save = async () => {
    const d = form.collect();
    const errors = validateForm(d);
    finish(errors);
    if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
    const formatted = await preSubmit(d, { excludeId: q.id, verb: 'Save' });
    if (!formatted) return;
    try {
      if (isAdmin) await S().adminEdit(q.id, formatted);
      else await S().peerEdit(q.id, formatted);
      toast('Edits saved.', 'success'); m.close();
    } catch (e) {
      // The live database rules only let a question's author or an admin change
      // its wording. Until they're updated, send the change to the author as a
      // suggestion instead of losing it.
      if (!isAdmin && e?.code === 'permission-denied') { await suggest({ fromSave: true }); return; }
      console.error('peer edit', e); toast(explainError(e), 'error');
    }
  };
  const suggest = async ({ fromSave = false } = {}) => {
    const d = form.collect();
    const payload = suggestionPayload(q, {
      questionText: d.questionText,
      choices: q.type === 'MC' ? d.choices : null,
      mcAnswer: q.type === 'MC' ? d.mcAnswer : null,
      answerLine: q.type === 'SA' ? d.answerLine : null,
      difficulty: d.difficulty,
    });
    const extra = ['tub', 'subject', 'subcat', 'type', 'source', 'imageUrl'].filter((k) => (d[k] || '') !== (q[k] || ''));
    if (!Object.keys(payload).length) {
      toast(extra.length ? 'Suggestions can only carry the text, choices, answer and difficulty — save directly to change the other fields.' : 'Make an edit first.', 'warn');
      return;
    }
    const v = validateLatex(d.questionText, { allowEmpty: true });
    if (!v.ok) { finish([v.errors[0]]); toast('Fix the LaTeX first.', 'error'); return; }
    try {
      await S().addSuggestion(q.id, payload);
      const parts = [fromSave ? 'Only the author or an admin can change this question directly right now, so your edit was sent to the author as a suggestion.' : 'Suggestion sent to the author for review.'];
      if (extra.length) parts.push('Changes to type/subject/category/source can’t go in a suggestion and were left out.');
      toast(parts.join(' '), extra.length || fromSave ? 'warn' : 'success');
      m.close();
    } catch (e) { console.error('suggest from editor', e); toast(explainError(e), 'error'); }
  };
  const body = el('div', {}, [
    el('p', { class: 'muted sm', text: `Editing #${q.humanId} by ${q.writerName || 'another writer'}. “Save edits” changes the question now and logs it in the history — it stays ${(STATE_META[q.state]?.label || q.state).toLowerCase()}. Or send your changes to the author as a suggestion to review and accept or reject.` }),
    form.node, msgHost,
    el('div', { class: 'row-end gap', style: 'margin-top:18px' }, [
      el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => m.close() }),
      el('button', { class: 'btn ghost', text: 'Send as suggestion for review', onclick: suggest }),
      el('button', { class: 'btn primary', text: 'Save edits', onclick: save }),
    ]),
  ]);
  const m = modal(`Edit question #${q.humanId}`, body, { wide: true });
}

function reviewFromCompile(q) {
  if (frozenGate(q)) return;
  if (q.writerUid === app.user.uid) return openMyQuestion(q);
  if (q.state === 'in_review') return openReview(q);
  // Not in the review queue (a draft, sent back, or finalized): show it with its
  // pending suggestions, and let people suggest an edit unless it's finalized.
  const live = el('div', {});
  const stop = S().watchOne(q.id, (cur) => {
    clear(live);
    if (!cur) { live.appendChild(el('p', { text: 'This question is no longer available.' })); return; }
    live.appendChild(questionDetail(cur));
    live.appendChild(el('hr', {}));
    live.appendChild(suggestionsSection(cur, false));
  });
  const note = q.state === 'finalized'
    ? 'This question is finalized — use ✎ Edit to change it (it stays finalized).'
    : `This question isn’t in the review queue (${(STATE_META[q.state]?.label || q.state).toLowerCase()}), but you can still suggest an edit for the author.`;
  const body = el('div', {}, [
    el('p', { class: 'muted sm', text: note }),
    live,
    q.state !== 'finalized' ? el('hr', {}) : null,
    q.state !== 'finalized' ? suggestionComposer(q) : null,
  ]);
  modal(`Question #${q.humanId}`, body, { wide: true, onClose: stop });
}

// Write a brand-new question from the Compile view. `initial` pre-fills the form
// (e.g. the slot's subject and Toss-up/Bonus). Calls onCreated(question, submitted)
// once it's saved as a draft or submitted for review.
function openWriteForRound(initial, { context = '', onCreated } = {}) {
  const form = buildQuestionForm(initial);
  const msgHost = el('div', {});
  const finish = (errors) => { clear(msgHost); if (errors.length) msgHost.appendChild(errorBox(errors)); };
  let busy = false;
  const run = async (submit) => {
    if (busy) return;
    const d = form.collect();
    let data;
    if (submit) {
      const errors = validateForm(d);
      finish(errors);
      if (errors.length) { toast('Fix the highlighted issues first.', 'error'); return; }
      data = await preSubmit(d, { verb: 'Submit' });
      if (!data) return;
    } else {
      // A round slot is tied to a subject, so a draft needs at least that.
      if (!d.subject) { finish(['Choose a subject so the question can go into the round.']); return; }
      finish([]);
      data = applyAutoFormat(d);
    }
    busy = true;
    try {
      const q = await S().createQuestion(data);
      if (submit) await S().submitForReview(q.id);
      m.close();
      onCreated?.({ ...q, state: submit ? 'in_review' : q.state, status: submit ? 1 : q.status }, submit);
    } catch (e) {
      console.error('write for round', e);
      toast(explainError(e), 'error');
    } finally { busy = false; }
  };
  const body = el('div', {}, [
    context ? el('p', { class: 'muted sm', text: context }) : null,
    form.node, msgHost,
    el('div', { class: 'row-end gap', style: 'margin-top:18px' }, [
      el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => m.close() }),
      el('button', { class: 'btn ghost', text: 'Save as draft & place', onclick: () => run(false) }),
      el('button', { class: 'btn primary', text: 'Submit for review & place', onclick: () => run(true) }),
    ]),
  ]);
  const m = modal('Write a new question for this round', body, { wide: true });
}

// ── View: Compile a round ─────────────────────────────────────────────────────────
// Open to every approved user. Pick questions into a 23-pair round (4 per main subject +
// 3 Energy) as Toss-ups / Bonuses, live-edit any question, preview the
// rendered round, then export LaTeX in the BSBcompile format. The pool's status
// dropdown draws from finalized questions (default), unfinalized ones still in
// the pipeline, or all of them. The three panels
// (Pool · Builder · Preview) can be resized by dragging the gutters or hidden.
// Work happens inside a named draft; drafts are shared and backend-synced, and a
// person can keep several open as tabs, each autosaving as they go.
function viewCompile() {
  const host = clear(view());

  // The active draft's contents are held in an editable working copy (composition
  // + slots + export options below); it autosaves to the backend as it changes.
  // The shared draft list arrives live from the backend; open tabs / active draft
  // are per-device UI state in localStorage.
  let drafts = [];        // shared drafts from the backend (last-saved snapshots)
  let draftsLoaded = false; // the clash check needs the other drafts, so picks wait for them
  let creatingSeed = false; // guards the "no drafts yet → make one" bootstrap
  const ui = (() => { try { return JSON.parse(localStorage.getItem(COMPILE_UI_KEY) || 'null') || {}; } catch { return {}; } })();
  let openIds = Array.isArray(ui.openIds) ? ui.openIds.slice() : [];
  let activeId = ui.activeId || null;
  let loadedWorkingId = null; // which draft the working copy currently reflects
  const saveUi = () => { try { localStorage.setItem(COMPILE_UI_KEY, JSON.stringify({ openIds, activeId })); } catch {} };
  const getDraft = (id) => drafts.find((d) => d.id === id);
  // The active round is frozen: the builder goes read-only until an admin unfreezes it.
  const activeFrozen = () => isFrozen(getDraft(activeId));

  function mergeComposition(comp) {
    return T.ROUND_COMPOSITION.map((c) => {
      const m = Array.isArray(comp) ? comp.find((x) => x.subject === c.subject) : null;
      return { subject: c.subject, pairs: m && Number.isFinite(m.pairs) ? m.pairs : c.pairs };
    });
  }

  let composition = mergeComposition(null);
  let slots = [];       // { key, subject, tu: q|null, b: q|null }
  let seq = 0;
  let all = [];         // finalized questions
  let byId = new Map(); // id → live finalized question
  let byLoaded = false; // true once the finalized pool has arrived at least once
  // Slot→id assignments awaiting hydration from the finalized-question load.
  let pendingHydrate = null;

  const buildSlots = (preserve = true) => {
    const old = slots;
    slots = [];
    for (const { subject, pairs } of composition) {
      const prior = preserve ? old.filter((s) => s.subject === subject) : [];
      for (let i = 0; i < pairs; i++) {
        const p = prior[i];
        slots.push({ key: 'slot-' + (seq++), subject, tu: p ? p.tu : null, b: p ? p.b : null });
      }
    }
  };
  buildSlots(false);

  // Restore saved slot→id assignments (aligned by index to freshly built slots).
  const hydrateSlots = (saved) => {
    slots.forEach((s, i) => {
      const sv = Array.isArray(saved) ? saved[i] : null;
      s.tu = sv && sv.tu ? byId.get(sv.tu) || null : null;
      s.b = sv && sv.b ? byId.get(sv.b) || null : null;
    });
  };

  // Push the working copy to the backend under the active draft (debounced).
  // The name is deliberately left out: renames are saved on their own, so an
  // autosave from a stale snapshot can't write an old name back.
  const flushSave = async () => {
    if (!activeId || loadedWorkingId !== activeId || pendingHydrate) return;
    if (activeFrozen()) return; // nothing to save — the round can't change
    try {
      const payload = {
        id: activeId,
        composition: composition.map((c) => ({ subject: c.subject, pairs: c.pairs })),
        slots: workingRows(),
        ...workingOpts(),
      };
      // Questions this save takes out of the draft (✕, Clear, fewer pairs) give
      // up their placement claim right away, so they can go into another round.
      const kept = new Set(payload.slots.flatMap((sl) => [sl.tu, sl.b]).filter(Boolean));
      const dropped = base ? [...new Set([...base.cells.values()].filter((v) => v && !kept.has(v)))] : [];
      base = snapshotOf(payload); // what everyone will see once this lands
      const saved = await S().saveCompileDraft(payload);
      for (const qid of dropped) S().releaseClaim(qid, payload.id);
      // Update the draft that was SAVED — by the time the save returns, the person
      // may have switched tabs, and copying this onto the new active draft would
      // give it the old draft's id, name and questions on screen.
      const cur = getDraft(payload.id);
      if (cur) Object.assign(cur, saved); // keep the local snapshot fresh (updatedAt)
    } catch (e) { console.error('saveCompileDraft', e); toast('Couldn’t save the draft.', 'warn'); }
  };
  const queueSave = debounce(flushSave, 700);

  // ── Merging other people's edits ──
  // Drafts are shared, so several people may work in the same round at once.
  // `base` is the draft as last synced (loaded or saved). When someone else saves,
  // each cell (subject + pair number + TU/B) keeps the local value if this person
  // changed it since `base`, and otherwise takes theirs — a three-way merge, so
  // neither side's placements get thrown away.
  let base = null;
  let remoteWaiting = false; // a merge deferred until a drag finishes
  const workingRows = () => slots.map((s) => ({ subject: s.subject, tu: s.tu?.id || null, b: s.b?.id || null }));
  // `shuffle` is still written so older clients keep a sensible checkbox.
  const workingOpts = () => ({ roundNumber: titleInp.value.trim(), exportOrder: orderSel.value, shuffle: orderSel.value === 'shuffle', fullDoc: fullDocChk.checked });
  const cellMap = (rows) => {
    const m = new Map(); const n = {};
    for (const r of rows || []) {
      const i = (n[r.subject] = (n[r.subject] ?? -1) + 1);
      m.set(`${r.subject}#${i}|tu`, r.tu || null);
      m.set(`${r.subject}#${i}|b`, r.b || null);
    }
    return m;
  };
  const compOf = (comp) => Object.fromEntries(mergeComposition(comp).map((c) => [c.subject, c.pairs]));
  const snapshotOf = (d) => ({
    cells: cellMap(d.slots),
    comp: compOf(d.composition),
    opts: { roundNumber: String(d.roundNumber ?? '').trim(), exportOrder: exportOrderOf(d), fullDoc: d.fullDoc !== false },
  });
  const sameCells = (a, b) => { for (const k of new Set([...a.keys(), ...b.keys()])) if ((a.get(k) ?? null) !== (b.get(k) ?? null)) return false; return true; };
  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sameSnap = (a, b) => sameCells(a.cells, b.cells) && sameJson(a.comp, b.comp) && sameJson(a.opts, b.opts);

  const mergeRemote = (d) => {
    if (!d || !base || pendingHydrate || !byLoaded) return;
    if (dragSrc) { remoteWaiting = true; return; }
    const remote = snapshotOf(d);
    if (sameSnap(remote, base)) return; // nothing new from anyone else
    const local = snapshotOf({ slots: workingRows(), composition, ...workingOpts() });
    const pick = (l, b, r) => (l !== b ? l : r);
    const known = new Map();
    for (const s of slots) for (const q of [s.tu, s.b]) if (q) known.set(q.id, q);
    const lookup = (id) => (id ? byId.get(id) || writtenHere.get(id) || known.get(id) || null : null);

    setComposition(composition.map((c) => ({ subject: c.subject, pairs: pick(local.comp[c.subject], base.comp[c.subject], remote.comp[c.subject]) })));
    updateCompTotal();
    buildSlots(false);
    const n = {};
    for (const s of slots) {
      const i = (n[s.subject] = (n[s.subject] ?? -1) + 1);
      for (const role of ['tu', 'b']) {
        const k = `${s.subject}#${i}|${role}`;
        s[role] = lookup(pick(local.cells.get(k) ?? null, base.cells.get(k) ?? null, remote.cells.get(k) ?? null));
      }
    }
    titleInp.value = pick(local.opts.roundNumber, base.opts.roundNumber, remote.opts.roundNumber);
    orderSel.value = pick(local.opts.exportOrder, base.opts.exportOrder, remote.opts.exportOrder);
    fullDocChk.checked = pick(local.opts.fullDoc, base.opts.fullDoc, remote.opts.fullDoc);
    base = remote;
    drawAll();
    // If this person had unsaved changes on top, save the merged result.
    if (!sameSnap(snapshotOf({ slots: workingRows(), composition, ...workingOpts() }), remote)) queueSave();
    if (d.updatedByUid && d.updatedByUid !== app.user.uid) toast(`${d.updatedByName || 'Someone'} updated this round — merged in.`);
  };

  const usedIds = () => new Set(slots.flatMap((s) => [s.tu?.id, s.b?.id].filter(Boolean)));
  // Ids placed more than once in this round (only possible via older drafts or
  // concurrent edits — assign() refuses it).
  const dupeIds = () => {
    const seen = new Set(), dup = new Set();
    for (const s of slots) for (const q of [s.tu, s.b]) if (q) (seen.has(q.id) ? dup : seen).add(q.id);
    return dup;
  };
  // A question may sit in only one round draft. Map every question placed in some
  // OTHER draft (by its last-saved snapshot) → that draft's name(s).
  const otherDraftUse = () => {
    const m = new Map();
    for (const d of drafts) {
      if (d.id === activeId) continue;
      const name = d.name || 'another draft';
      for (const sl of d.slots || []) for (const id of [sl.tu, sl.b]) {
        if (!id) continue;
        const prev = m.get(id);
        if (!prev) m.set(id, name);
        else if (!prev.split(', ').includes(name)) m.set(id, prev + ', ' + name);
      }
    }
    return m;
  };
  // Per draft: how many of its questions also sit in another draft (or twice in it).
  const draftClashCounts = () => {
    const owners = new Map(); // id → Set of draft ids
    const counts = new Map();
    for (const d of drafts) for (const sl of d.slots || []) for (const id of [sl.tu, sl.b]) {
      if (!id) continue;
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push(d.id);
    }
    for (const ds of owners.values()) if (ds.length > 1) for (const did of new Set(ds)) counts.set(did, (counts.get(did) || 0) + 1);
    return counts;
  };

  const snippet = (t, len = 120) => {
    const s = (t || '').replace(/\$[^$]*\$/g, '∎').replace(/\\[a-zA-Z]+\{([^}]*)\}/g, '$1');
    return s.length > len ? s.slice(0, len) + '…' : s;
  };

  // ── Pool (left) ──
  // `status` picks which questions the pool draws from: finalized (default),
  // unfinalized (anything still in the pipeline), or all.
  const filters = { status: 'finalized', subject: '', subcat: '', tub: '', difficulty: '', q: '' };
  const statusSel = el('select', { class: 'inp sm' });
  fillSelect(statusSel, [
    { value: 'finalized', label: '★ Finalized' },
    { value: 'unfinalized', label: 'Unfinalized' },
    { value: 'all', label: 'All questions' },
  ], { value: (x) => x.value, label: (x) => x.label, selected: 'finalized' });
  statusSel.addEventListener('change', () => { filters.status = statusSel.value; drawPool(); });
  const subjectSel = el('select', { class: 'inp sm' });
  fillSelect(subjectSel, T.SUBJECTS, { placeholder: 'All subjects' });
  const subcatSel = el('select', { class: 'inp sm' });
  fillSelect(subcatSel, [], { placeholder: 'All subcategories' });
  const tubSel = el('select', { class: 'inp sm' });
  fillSelect(tubSel, T.TUB, { value: (x) => x.value, label: (x) => x.label, placeholder: 'TU & B' });
  const diffSel = el('select', { class: 'inp sm' });
  fillSelect(diffSel, T.DIFFICULTIES, { value: (x) => x.value, label: (x) => x.label, placeholder: 'All difficulties' });
  const search = el('input', { class: 'inp sm grow', placeholder: 'Search question text…' });
  subjectSel.addEventListener('change', () => {
    filters.subject = subjectSel.value; filters.subcat = '';
    fillSelect(subcatSel, T.subcatsFor(subjectSel.value), { placeholder: 'All subcategories' });
    drawPool();
    drawRound(); // surface the filtered subject at the top of the builder
  });
  const bindF = (node, key, ev = 'change') => node.addEventListener(ev, () => { filters[key] = node.value; drawPool(); });
  bindF(subcatSel, 'subcat'); bindF(tubSel, 'tub'); bindF(diffSel, 'difficulty'); bindF(search, 'q', 'input');

  const poolCount = el('span', { class: 'muted sm' });
  const poolList = el('div', { class: 'compile-pool' });

  // Why `q` can't go into this round right now, or null if it can.
  const placeBlocker = (q) => {
    if (draftsLoaded && !drafts.length) return 'There’s no round draft yet — an admin needs to create one.';
    if (!draftsLoaded || loadedWorkingId !== activeId) return 'Still loading round drafts — try again in a moment.';
    if (activeFrozen()) return `Round ${draftLabel(getDraft(activeId))} is frozen — an admin must unfreeze it first.`;
    if (usedIds().has(q.id)) return 'That question is already in the round.';
    const elsewhere = otherDraftUse().get(q.id);
    if (elsewhere) return `That question is already used in draft “${elsewhere}”.`;
    return null;
  };
  // Claim `q` for the active draft in the database, then (if nothing changed
  // while waiting) put it into the slot `pickSlot()` returns and save at once.
  // This is the hard guarantee that a question sits in only one round: the claim
  // can't succeed for two drafts at the same time. Resolves to an error message,
  // or null on success.
  const placing = new Set(); // question ids with a claim in flight
  const claimAndPlace = async (q, role, pickSlot) => {
    let err = placeBlocker(q);
    if (err) return err;
    if (typeof pickSlot() === 'string') return pickSlot();
    if (placing.has(q.id)) return 'Already placing that question…';
    const draftId = activeId;
    placing.add(q.id);
    let res;
    try { res = await S().claimForDraft(q.id, draftId); }
    catch (e) { console.error('claimForDraft', e); return 'Couldn’t reserve that question: ' + explainError(e); }
    finally { placing.delete(q.id); }
    if (!res.ok) return `That question is already used in draft “${res.draftName}”.`;
    // Re-check: the draft, the slot or the round may have changed meanwhile.
    const slot = activeId === draftId ? pickSlot() : 'You switched drafts, so it wasn’t placed.';
    err = typeof slot === 'string' ? slot : (usedIds().has(q.id) ? 'That question is already in the round.' : null);
    if (err) { S().releaseClaim(q.id, draftId); return err; }
    slot[role] = q;
    drawAll();
    flushSave(); // save now (not debounced) so the claim is backed by the draft right away
    return null;
  };
  // Visual Bonuses only fill the Bonus slot, and only in rounds 12–14.
  const visualRound = () => T.isVisualBonusRound(titleInp.value);
  const vbBlocker = (q, role) => {
    if (q.tub !== 'VB') return null;
    if (role === 'tu') return `#${q.humanId} is a Visual Bonus — it can only go in a Bonus slot.`;
    if (!visualRound()) return `#${q.humanId} is a Visual Bonus — those only go in rounds ${T.VISUAL_BONUS_ROUNDS.join(', ')}.`;
    return null;
  };
  // Put `q` into one specific slot.
  const placeInto = (slot, role, q) => claimAndPlace(q, role, () => {
    if (!slot || !slots.includes(slot)) return 'That slot no longer exists in this draft.';
    if (slot.subject !== q.subject) return `#${q.humanId} is ${q.subject || 'missing a subject'}, but that slot is ${slot.subject}.`;
    const vb = vbBlocker(q, role); if (vb) return vb;
    if (slot[role]) return 'Someone already filled that slot.';
    return slot;
  });
  // Put `q` into the first open slot of `role` whose subject matches.
  const placeNext = (q, role) => claimAndPlace(q, role, () =>
    vbBlocker(q, role)
    || slots.find((s) => s.subject === q.subject && s[role] == null)
    || `No open ${role === 'tu' ? 'Toss-up' : 'Bonus'} slot for ${q.subject || 'that subject'}.`);
  const assign = async (q, role) => { const err = await placeNext(q, role); if (err) toast(err, 'warn'); };

  // Questions written from this view. The shared question feed can take a moment
  // to include them, so slot refreshes keep these instead of dropping them.
  const writtenHere = new Map(); // id → question
  const liveQ = (q) => (q ? byId.get(q.id) || writtenHere.get(q.id) || null : null);

  // Pick an existing question for one specific slot.
  const openPicker = (slot, role) => {
    const key = slot.key;
    const roleLabel = role === 'tu' ? 'Toss-up' : 'Bonus';
    const wantTubs = role === 'tu' ? ['TU'] : visualRound() ? ['B', 'VB'] : ['B'];
    const pf = { status: 'all', onlyRole: true, q: '' };
    const statusPick = el('select', { class: 'inp sm' });
    fillSelect(statusPick, [
      { value: 'all', label: 'All questions' },
      { value: 'finalized', label: '★ Finalized' },
      { value: 'unfinalized', label: 'Unfinalized' },
    ], { value: (x) => x.value, label: (x) => x.label, selected: 'all' });
    const roleChk = el('input', { type: 'checkbox', checked: true });
    const searchPick = el('input', { class: 'inp sm grow', placeholder: 'Search question or answer…' });
    const list = el('div', { class: 'compile-pool compile-picker' });
    const count = el('span', { class: 'muted sm' });
    const draw = () => {
      const used = usedIds(); const taken = otherDraftUse();
      const needle = pf.q.toLowerCase();
      const rows = all.filter((q) => q.subject === slot.subject && !used.has(q.id) && !taken.has(q.id)
        && (!pf.onlyRole || wantTubs.includes(q.tub))
        && (pf.status === 'all' || (pf.status === 'finalized' ? q.state === 'finalized' : q.state !== 'finalized'))
        && (!needle || (q.questionText || '').toLowerCase().includes(needle) || (q.answerLine || '').toLowerCase().includes(needle)));
      count.textContent = `${rows.length} available`;
      clear(list);
      if (!rows.length) { list.appendChild(el('p', { class: 'muted sm', style: 'padding:8px', text: 'No unused questions match. Try “All questions”, untick the Toss-up/Bonus filter, or write a new one.' })); return; }
      for (const q of rows) {
        list.appendChild(el('div', { class: 'compile-poolrow' }, [
          el('div', { class: 'compile-poolrow-main' }, [
            el('div', { class: 'compile-chips' }, [
              el('span', { class: 'chip subtle', text: '#' + q.humanId }),
              q.subcat ? el('span', { class: 'chip subtle', text: q.subcat }) : null,
              el('span', { class: 'chip subtle', text: q.tub }),
              el('span', { class: 'chip subtle', text: q.type }),
              q.difficulty ? el('span', { class: 'chip subtle', text: 'D' + q.difficulty }) : null,
              q.state !== 'finalized' ? el('span', { class: 'chip warn', text: 'not final' }) : null,
            ]),
            el('div', { class: 'compile-qtext', text: snippet(q.questionText, 200) }),
          ]),
          el('div', { class: 'compile-poolrow-actions' }, [
            el('button', { class: 'btn ghost xs', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
            el('button', { class: 'btn primary xs', text: 'Place here', onclick: async () => {
              const err = await placeInto(findSlot(key), role, q);
              if (err) { toast(err, 'warn'); return; }
              toast(`Placed #${q.humanId} as a ${slot.subject} ${roleLabel}.`, 'success');
              m.close();
            } }),
          ]),
        ]));
      }
    };
    statusPick.addEventListener('change', () => { pf.status = statusPick.value; draw(); });
    roleChk.addEventListener('change', () => { pf.onlyRole = roleChk.checked; draw(); });
    searchPick.addEventListener('input', () => { pf.q = searchPick.value; draw(); });
    draw();
    const m = modal(`Pick a ${slot.subject} ${roleLabel}`, el('div', {}, [
      el('div', { class: 'filters wrap', style: 'margin-bottom:10px' }, [
        statusPick,
        el('label', { class: 'compile-check' }, [roleChk, el('span', { class: 'sm', text: `Only ${roleLabel}s` })]),
        searchPick, count,
      ]),
      list,
      el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
        el('button', { class: 'btn ghost', text: 'Write a new one instead', onclick: () => { m.close(); writeInto(findSlot(key) || slot, role); } }),
      ]),
    ]), { wide: true });
  };

  // Write a new question straight into a slot (or, with no slot, into the next
  // open slot that fits it).
  const writeInto = (slot, role) => {
    if (activeFrozen()) { toast(`Round ${draftLabel(getDraft(activeId))} is frozen — an admin must unfreeze it first.`, 'warn'); return; }
    const draftId = activeId;
    const draftName = getDraft(draftId)?.name || 'this draft';
    const key = slot ? slot.key : null;
    const initial = slot
      ? { subject: slot.subject, tub: role === 'tu' ? 'TU' : 'B' }
      : { subject: filters.subject || '', subcat: filters.subcat || '', tub: filters.tub || '', difficulty: filters.difficulty ? Number(filters.difficulty) : undefined };
    const context = slot
      ? `This question goes into “${draftName}” as a ${slot.subject} ${role === 'tu' ? 'Toss-up' : 'Bonus'}. Submit it for review, or save it as a draft to finish later — either way it’s placed in the round now.`
      : `This question goes into the next open slot in “${draftName}” that matches its subject and Toss-up/Bonus.`;
    openWriteForRound(initial, {
      context,
      onCreated: async (created, submitted) => {
        writtenHere.set(created.id, created);
        const q = byId.get(created.id) || created;
        const what = submitted ? 'submitted for review' : 'saved as a draft';
        if (activeId !== draftId) { toast(`#${q.humanId} ${what}. You switched drafts, so it wasn’t placed — find it in the pool.`, 'warn'); return; }
        const r = slot ? role : (q.tub === 'B' || q.tub === 'VB' ? 'b' : 'tu');
        const target = key ? findSlot(key) : null;
        const err = target && target.subject === q.subject && !target[r] ? await placeInto(target, r, q) : await placeNext(q, r);
        if (err) {
          // Leave it visible in the pool so it can be placed by hand.
          if (filters.status === 'finalized') { filters.status = 'unfinalized'; statusSel.value = 'unfinalized'; drawPool(); }
          toast(`#${q.humanId} ${what}, but not placed: ${err} It’s in the pool.`, 'warn');
          return;
        }
        toast(`#${q.humanId} ${what} and placed in the round.`, 'success');
      },
    });
  };

  const matchesStatus = (q) => filters.status === 'all'
    || (filters.status === 'finalized' ? q.state === 'finalized' : q.state !== 'finalized');

  const drawPool = () => {
    const used = usedIds();
    const taken = otherDraftUse();
    const rows = all.filter((q) => matchesStatus(q)
      && (!filters.subject || q.subject === filters.subject)
      && (!filters.subcat || q.subcat === filters.subcat)
      && (!filters.tub || q.tub === filters.tub)
      && (!filters.difficulty || String(q.difficulty) === filters.difficulty)
      && (!filters.q || (q.questionText || '').toLowerCase().includes(filters.q.toLowerCase()) || (q.answerLine || '').toLowerCase().includes(filters.q.toLowerCase())));
    // Questions already placed in a round (this draft or another) sink to the
    // bottom; the stable sort keeps the existing order within each group.
    const placed = (q) => (used.has(q.id) || taken.has(q.id) ? 1 : 0);
    rows.sort((a, b) => placed(a) - placed(b));
    const noun = filters.status === 'finalized' ? 'finalized' : filters.status === 'unfinalized' ? 'unfinalized' : 'question' + (rows.length === 1 ? '' : 's');
    poolCount.textContent = `${rows.length} ${noun}`;
    clear(poolList);
    if (!rows.length) { poolList.appendChild(el('p', { class: 'muted sm', style: 'padding:8px', text: `No ${filters.status === 'all' ? '' : filters.status + ' '}questions match these filters.` })); return; }
    for (const q of rows) {
      const inRound = used.has(q.id);
      const takenBy = taken.get(q.id);
      poolList.appendChild(el('div', { class: 'compile-poolrow' + (inRound || takenBy ? ' is-used' : '') }, [
        el('div', { class: 'compile-poolrow-main' }, [
          el('div', { class: 'compile-chips' }, [
            el('span', { class: 'chip subtle', text: '#' + q.humanId }),
            el('span', { class: 'chip subtle', text: q.subject }),
            q.subcat ? el('span', { class: 'chip subtle', text: q.subcat }) : null,
            el('span', { class: 'chip subtle', text: q.tub }),
            el('span', { class: 'chip subtle', text: q.type }),
            q.difficulty ? el('span', { class: 'chip subtle', text: 'D' + q.difficulty }) : null,
            q.state !== 'finalized' ? el('span', { class: 'chip warn', title: 'Not finalized yet — ' + (STATE_META[q.state]?.label || q.state), text: 'not final' }) : null,
          ]),
          el('div', { class: 'compile-qtext', text: snippet(q.questionText) }),
        ]),
        el('div', { class: 'compile-poolrow-actions' }, inRound
          ? [
              el('span', { class: 'chip', text: '✓ in round' }),
              takenBy ? el('span', { class: 'chip danger', title: 'Also placed in round draft “' + takenBy + '” — remove it from one of them', text: 'also in ' + takenBy }) : null,
            ]
          : takenBy
          ? [
              el('button', { class: 'btn ghost xs', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
              el('span', { class: 'chip subtle', title: 'Already placed in round draft “' + takenBy + '”', text: 'in ' + takenBy }),
            ]
          : [
              el('button', { class: 'btn ghost xs', text: 'View', onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
              el('button', { class: 'btn ghost xs', text: '✎', title: 'Edit #' + q.humanId, onclick: () => editFromCompile(q) }),
              el('button', { class: 'btn ghost xs', text: '⚖', title: 'Review / suggest edits for #' + q.humanId, onclick: () => reviewFromCompile(q) }),
              el('button', { class: 'btn ghost xs', text: '→ TU', title: 'Add as the next open Toss-up for ' + q.subject, onclick: () => assign(q, 'tu') }),
              el('button', { class: 'btn ghost xs', text: '→ B', title: 'Add as the next open Bonus for ' + q.subject, onclick: () => assign(q, 'b') }),
            ]),
      ]));
    }
  };

  // ── Builder (middle) ──
  const roundHost = el('div', { class: 'compile-round' });
  const roundSummary = el('span', { class: 'muted sm' });
  const compTotal = el('span', { class: 'muted sm' });
  const compRow = el('div', { class: 'compile-comp' });
  const compInputs = {}; // subject → number input, so drafts can reset the values
  for (const c of composition) {
    const subject = c.subject;
    const inp = el('input', { type: 'number', min: '0', max: '20', value: String(c.pairs), class: 'inp sm', style: 'width:58px' });
    inp.addEventListener('change', () => {
      const v = Math.max(0, parseInt(inp.value, 10) || 0); inp.value = String(v);
      const cur = composition.find((x) => x.subject === subject); if (cur) cur.pairs = v;
      applyComposition();
    });
    compInputs[subject] = inp;
    compRow.appendChild(el('label', { class: 'compile-comp-item' }, [el('span', { class: 'sm', text: subject }), inp]));
  }
  const setComposition = (comp) => {
    composition = mergeComposition(comp);
    for (const c of composition) { const inp = compInputs[c.subject]; if (inp) inp.value = String(c.pairs); }
  };

  // Drag a filled Toss-up/Bonus onto another slot of the SAME subject to re-pair:
  // an empty target moves the question; an occupied target swaps the two.
  const findSlot = (key) => slots.find((s) => s.key === key);
  let dragSrc = null; // { key, role, subject }
  const applyMove = (srcKey, srcRole, dstKey, dstRole) => {
    if (srcKey === dstKey && srcRole === dstRole) return;
    if (activeFrozen()) return;
    const src = findSlot(srcKey); const dst = findSlot(dstKey);
    if (!src || !dst || !src[srcRole]) return;
    if (src.subject !== dst.subject) { toast('You can only re-pair within the same subject.', 'warn'); return; }
    const moving = src[srcRole];
    src[srcRole] = dst[dstRole] || null; // swap back whatever was there (or clear)
    dst[dstRole] = moving;
    redraw();
  };

  const slotTarget = (slot, role) => {
    const q = slot[role];
    const roleLabel = role === 'tu' ? 'Toss-up' : 'Bonus';
    const node = el('div', { class: 'compile-target ' + (q ? 'filled' : 'empty') });
    // Every target accepts a drop from the same subject.
    node.addEventListener('dragover', (e) => {
      if (!dragSrc || dragSrc.subject !== slot.subject) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move'; node.classList.add('drag-over');
    });
    node.addEventListener('dragleave', () => node.classList.remove('drag-over'));
    node.addEventListener('drop', (e) => {
      e.preventDefault(); node.classList.remove('drag-over');
      if (!dragSrc) return;
      applyMove(dragSrc.key, dragSrc.role, slot.key, role);
    });
    const locked = activeFrozen();
    if (!q && locked) {
      node.append(el('span', { class: 'compile-target-role', text: roleLabel }), el('span', { class: 'muted sm', text: '(empty)' }));
      return node;
    }
    if (!q) {
      node.append(
        el('span', { class: 'compile-target-role', text: roleLabel }),
        el('span', { class: 'compile-empty-actions' }, [
          el('button', { class: 'btn ghost xs', text: '＋ Pick', title: `Choose an existing ${slot.subject} question for this ${roleLabel} slot`, onclick: () => openPicker(slot, role) }),
          el('button', { class: 'btn ghost xs', text: '✎ Write', title: `Write a new ${slot.subject} ${roleLabel} for this slot`, onclick: () => writeInto(slot, role) }),
        ]),
      );
      return node;
    }
    const mismatch = (role === 'tu' && q.tub !== 'TU') || (role === 'b' && q.tub !== 'B' && q.tub !== 'VB');
    const vbOutOfRound = q.tub === 'VB' && role === 'b' && !visualRound();
    const alsoIn = otherDraftUse().get(q.id); // a clash from an older/concurrent edit
    const twice = dupeIds().has(q.id);
    if (!locked) node.setAttribute('draggable', 'true');
    node.title = locked ? 'This round is frozen' : 'Drag to re-pair (same subject)';
    node.addEventListener('dragstart', (e) => { dragSrc = { key: slot.key, role, subject: slot.subject }; node.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', slot.key + '|' + role); } catch {} });
    node.addEventListener('dragend', () => {
      dragSrc = null; node.classList.remove('dragging'); roundHost.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
      if (remoteWaiting) { remoteWaiting = false; mergeRemote(getDraft(activeId)); }
    });
    node.append(
      el('div', { class: 'compile-target-head' }, [
        locked ? el('span', { class: 'drag-grip', text: '🔒', title: 'Frozen' }) : el('span', { class: 'drag-grip', text: '⠿', title: 'Drag to re-pair' }),
        el('span', { class: 'compile-target-role', text: roleLabel }),
        el('span', { class: 'chip subtle', text: '#' + q.humanId }),
        q.difficulty ? el('span', { class: 'chip subtle', text: 'D' + q.difficulty }) : null,
        mismatch ? el('span', { class: 'chip warn', title: `Written as ${q.tub}`, text: 'written ' + q.tub }) : null,
        q.tub === 'VB' && !mismatch && !vbOutOfRound ? el('span', { class: 'chip subtle', text: 'VB' }) : null,
        vbOutOfRound ? el('span', { class: 'chip danger', title: `Visual Bonuses only go in rounds ${T.VISUAL_BONUS_ROUNDS.join(', ')}`, text: 'VB not allowed in this round' }) : null,
        q.state !== 'finalized' ? el('span', { class: 'chip warn', title: 'Not finalized yet — ' + (STATE_META[q.state]?.label || q.state), text: 'not final' }) : null,
        twice ? el('span', { class: 'chip danger', title: 'This question is placed more than once in this round — remove the extra', text: 'twice in round' }) : null,
        alsoIn ? el('span', { class: 'chip danger', title: 'Also placed in round draft “' + alsoIn + '” — remove it from one of them', text: 'also in ' + alsoIn }) : null,
        el('span', { style: 'margin-left:auto; display:flex; gap:2px' }, locked ? [
          el('button', { class: 'icon-btn sm', text: '👁', title: 'View #' + q.humanId, onclick: () => modal(`Question #${q.humanId}`, questionDetail(q), { wide: true }) }),
        ] : [
          el('button', { class: 'icon-btn sm', text: '✎', title: 'Edit #' + q.humanId, onclick: () => editFromCompile(q) }),
          el('button', { class: 'icon-btn sm', text: '⚖', title: 'Review / suggest edits for #' + q.humanId, onclick: () => reviewFromCompile(q) }),
          el('button', { class: 'icon-btn sm', text: '✕', title: 'Remove from the round (the question itself is kept)', onclick: () => { slot[role] = null; redraw(); } }),
        ]),
      ]),
      el('div', { class: 'compile-qtext', text: snippet(q.questionText, 90) }),
    );
    return node;
  };

  const drawRound = () => {
    clear(roundHost);
    const locked = activeFrozen();
    const ad = getDraft(activeId);
    roundHost.classList.toggle('is-frozen', locked);
    for (const inp of Object.values(compInputs)) inp.disabled = locked;
    resetBtn.disabled = locked;
    titleInp.disabled = locked; orderSel.disabled = locked; fullDocChk.disabled = locked;
    if (locked) {
      roundHost.appendChild(el('div', { class: 'frozen-banner' }, [
        el('strong', { text: '🔒 This round is frozen' }),
        el('span', { text: ` by ${ad.frozenByName || 'an admin'}${ad.frozenAt ? ' · ' + fmtDate(ad.frozenAt) : ''}. Nothing in it — slots, settings or its questions — can be changed until an admin unfreezes it.` }),
        isAdminUser ? el('button', { class: 'btn ghost sm', style: 'margin-left:auto', text: 'Unfreeze', onclick: () => toggleFreeze(activeId) }) : null,
      ]));
    }
    let filled = 0; const total = slots.length * 2;
    // Group slots by subject (keeping composition order), then render with the
    // pool's filtered subject surfaced first so it's quick to fill.
    const groups = [];   // [{ subject, slots: [] }]
    for (const slot of slots) {
      let g = groups.find((x) => x.subject === slot.subject);
      if (!g) { g = { subject: slot.subject, slots: [] }; groups.push(g); }
      g.slots.push(slot);
      if (slot.tu) filled++; if (slot.b) filled++;
    }
    if (filters.subject) groups.sort((a, b) => (b.subject === filters.subject) - (a.subject === filters.subject));
    for (const g of groups) {
      const surfaced = filters.subject && g.subject === filters.subject;
      const head = el('h4', { class: 'compile-group-h' + (surfaced ? ' is-surfaced' : '') }, [
        `${g.subject} · ${g.slots.length} pair${g.slots.length === 1 ? '' : 's'}`,
        surfaced ? el('span', { class: 'chip', style: 'margin-left:8px', text: 'filtered' }) : null,
      ]);
      const groupEl = el('div', { class: 'compile-group' }, [head]);
      g.slots.forEach((slot, i) => {
        const nCell = el('div', { class: 'compile-pair-n' }, [
          el('span', { text: '#' + (i + 1) }),
          (slot.tu || slot.b) && !activeFrozen() ? el('button', { class: 'icon-btn sm', text: '⇄', title: 'Swap this pair’s Toss-up and Bonus', onclick: () => { const t = slot.tu; slot.tu = slot.b; slot.b = t; redraw(); } }) : null,
        ]);
        groupEl.appendChild(el('div', { class: 'compile-pair' }, [
          nCell,
          slotTarget(slot, 'tu'),
          slotTarget(slot, 'b'),
        ]));
      });
      roundHost.appendChild(groupEl);
    }
    roundSummary.textContent = `${filled} / ${total} filled · ${slots.length} pairs`;
  };

  const updateCompTotal = () => {
    const total = composition.reduce((n, c) => n + c.pairs, 0);
    compTotal.textContent = `${total} pairs · ${total * 2} questions`;
  };
  const applyComposition = () => {
    updateCompTotal();
    buildSlots(true);
    redraw();
  };

  // ── Draft tabs ──
  const draftBar = el('div', { class: 'compile-drafts' });
  let refreshManager = null; // set while the drafts manager modal is open

  // Load a draft's saved contents into the editable working copy. Does NOT save —
  // it's a read into the builder (live remote edits reach non-active drafts, but
  // the active draft's working copy is only replaced when the person switches to a
  // different one, so in-progress edits are never clobbered).
  const loadWorkingFromDraft = (id) => {
    const d = getDraft(id);
    if (!d) { loadedWorkingId = null; return; }
    loadedWorkingId = id;
    base = snapshotOf(d);
    setComposition(d.composition);
    titleInp.value = d.roundNumber ?? '';
    orderSel.value = exportOrderOf(d);
    fullDocChk.checked = d.fullDoc !== false;
    updateCompTotal();
    buildSlots(false);
    if (byLoaded) { hydrateSlots(d.slots); pendingHydrate = null; }
    else pendingHydrate = d.slots || null;
    drawDraftBar();
    refreshManager?.();
    drawAll();
  };

  const loadDraft = (id) => {
    if (id === activeId && loadedWorkingId === id) return;
    flushSave();                          // persist the outgoing draft first
    activeId = id;
    if (!openIds.includes(id)) openIds.push(id);
    saveUi();
    loadWorkingFromDraft(id);
  };

  const openSavedDraft = async (state, refresh) => {
    await flushSave();
    let saved;
    try { saved = await S().saveCompileDraft(state); }
    catch (e) { console.error('create draft', e); toast('Couldn’t create the draft.', 'warn'); return; }
    drafts = [saved, ...drafts.filter((d) => d.id !== saved.id)];
    if (!openIds.includes(saved.id)) openIds.push(saved.id);
    activeId = saved.id;
    saveUi();
    loadWorkingFromDraft(saved.id);
    if (refresh) refreshManager?.();
  };

  // ── Shared draft order ──
  // Drafts carry an `order` number that everyone sees (tabs and the Manage list
  // follow it). Only admins create, delete or reorder drafts — firestore.rules
  // enforces the same.
  const isAdminUser = app.user.role === 'admin';
  const sortedDrafts = () => [...drafts].sort((a, b) => {
    // Drafts without a saved position (made before ordering existed) come first,
    // oldest first; new drafts get max+1, so they land at the end.
    const ao = Number.isFinite(a.order) ? a.order : -Infinity;
    const bo = Number.isFinite(b.order) ? b.order : -Infinity;
    return ao !== bo ? ao - bo : (a.createdAt || 0) - (b.createdAt || 0);
  });
  const nextOrder = () => drafts.reduce((m, d) => (Number.isFinite(d.order) ? Math.max(m, d.order) : m), -1) + 1;
  // Move draft `dragId` to just before/after `targetId`, then save the order.
  const moveDraft = async (dragId, targetId, after) => {
    if (!isAdminUser || dragId === targetId) return;
    const ids = sortedDrafts().map((d) => d.id).filter((id) => id !== dragId);
    const at = ids.indexOf(targetId);
    if (at < 0) return;
    ids.splice(after ? at + 1 : at, 0, dragId);
    ids.forEach((id, i) => { const d = getDraft(id); if (d) d.order = i; }); // optimistic
    drawDraftBar(); refreshManager?.();
    try { await S().reorderCompileDrafts(ids); }
    catch (e) { console.error('reorder drafts', e); toast('Couldn’t save the new order: ' + explainError(e), 'warn'); }
  };
  // Make `node` draggable to reorder drafts (admins only). Uses pointer events
  // rather than native drag-and-drop, which won't start from the <button>s these
  // tabs/rows are made of in every browser. A press that moves less than a few
  // pixels stays a normal click. While dragging, the other drafts slide aside
  // live to show where it will land; letting go saves that order (Esc or a
  // cancelled pointer puts everything back). `horizontal`: tabs vs. rows.
  let reorderActive = false;   // a drag is in progress — hold off redraws
  let redrawAfterDrag = false; // a redraw arrived mid-drag; run it on release
  const makeDraftDraggable = (node, id, horizontal) => {
    if (!isAdminUser) return node;
    node.classList.add('draft-draggable');
    node.dataset.draftId = id;
    node.addEventListener('pointerdown', (down) => {
      if (down.button !== 0 || down.target.closest('.draft-tab-x, .row-end')) return; // ✕ and row buttons stay plain clicks
      const container = node.parentElement;
      const items = () => [...container.children].filter((n) => n.dataset.draftId);
      const startOrder = items();
      let dragging = false;
      // Where an element sits in the layout, ignoring the slide animation's
      // transform (getBoundingClientRect would include it).
      const layoutBox = (n) => {
        const op = n.offsetParent;
        const pr = op ? op.getBoundingClientRect() : { left: 0, top: 0 };
        const left = pr.left + n.offsetLeft - (op ? op.scrollLeft - op.clientLeft : 0);
        const top = pr.top + n.offsetTop - (op ? op.scrollTop - op.clientTop : 0);
        return { left, top, right: left + n.offsetWidth, bottom: top + n.offsetHeight };
      };
      // How many of the other drafts come before the pointer. Tabs can wrap onto
      // several lines, so a tab on an earlier line counts as before. This is
      // stable: moving the dragged draft past one only pushes it further away.
      const targetIndex = (x, y) => {
        let i = 0;
        for (const n of items()) {
          if (n === node) continue;
          const b = layoutBox(n);
          const before = horizontal
            ? (y >= b.bottom || (y >= b.top && x > (b.left + b.right) / 2))
            : y > (b.top + b.bottom) / 2;
          if (before) i++;
        }
        return i;
      };
      // Move `node` to position `i` among the others, then slide each sibling from
      // where it was to its new spot (FLIP).
      const placeAt = (i) => {
        const others = items().filter((n) => n !== node);
        if (items().indexOf(node) === i) return;
        const old = new Map(others.map((n) => [n, n.getBoundingClientRect()]));
        container.insertBefore(node, others[i] || null);
        for (const n of others) {
          const a = old.get(n), b = n.getBoundingClientRect();
          const dx = a.left - b.left, dy = a.top - b.top;
          if (dx || dy) n.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 160, easing: 'ease-out' });
        }
      };
      const move = (e) => {
        if (!dragging) {
          if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 5) return;
          dragging = true; reorderActive = true;
          node.classList.add('dragging'); document.body.classList.add('is-reordering');
        }
        e.preventDefault();
        placeAt(targetIndex(e.clientX, e.clientY));
      };
      const finish = (commit) => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
        document.removeEventListener('keydown', onKey);
        if (!dragging) return;
        reorderActive = false;
        node.classList.remove('dragging'); document.body.classList.remove('is-reordering');
        // Swallow the click that follows a drag so it doesn't also switch tabs.
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
        const now = items();
        const changed = now.some((n, i) => n !== startOrder[i]);
        if (commit && changed) {
          // Place it next to its new neighbour in the full shared order (the tab
          // bar shows only open drafts, so neighbours there may not be adjacent).
          const i = now.indexOf(node);
          if (now[i + 1]) moveDraft(id, now[i + 1].dataset.draftId, false);
          else if (now[i - 1]) moveDraft(id, now[i - 1].dataset.draftId, true);
          redrawAfterDrag = false;
          return;
        }
        if (!commit && changed) for (const n of startOrder) container.appendChild(n); // put it back
        if (redrawAfterDrag) { redrawAfterDrag = false; drawDraftBar(); refreshManager?.(); }
      };
      const onUp = (e) => { if (dragging) placeAt(targetIndex(e.clientX, e.clientY)); finish(true); };
      const onCancel = () => finish(false);
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
      document.addEventListener('keydown', onKey, true);
    });
    return node;
  };

  const newDraft = async () => {
    if (!isAdminUser) { toast('Only admins can create round drafts.', 'warn'); return; }
    const name = await promptDialog('Name this draft', { value: 'Draft ' + (drafts.length + 1), confirmText: 'Create' });
    if (!name) return;
    await openSavedDraft({ ...newDraftState(name), order: nextOrder() }, true);
  };

  const duplicateDraft = (id) => {
    if (!isAdminUser) { toast('Only admins can create round drafts.', 'warn'); return; }
    const src = getDraft(id); if (!src) return;
    // Questions can only live in one draft, so the copy keeps the composition and
    // export options but starts with empty slots.
    openSavedDraft({ ...newDraftState('Copy of ' + src.name, { ...src, slots: [] }), order: nextOrder() }, true);
    toast('Duplicated the layout — questions stay in the original draft.');
  };

  // Admin: freeze / unfreeze a round for everyone.
  const toggleFreeze = async (id) => {
    const d = getDraft(id); if (!d || !isAdminUser) return;
    const freezing = !isFrozen(d);
    const msg = freezing
      ? `Freeze round ${draftLabel(d)}? Nobody — admins included — can change its slots, settings or name, delete it, or edit, review or remove the questions in it until an admin unfreezes it.`
      : `Unfreeze round ${draftLabel(d)}? Everyone can edit it and its questions again.`;
    if (!(await confirmDialog(msg, { confirmText: freezing ? 'Freeze' : 'Unfreeze' }))) return;
    if (freezing && id === activeId) await flushSave(); // keep the last edits made here
    try {
      const res = await S().setCompileDraftFrozen(id, freezing);
      Object.assign(d, res); // optimistic; the watch confirms
      // Keep the global copy in step too, so the question guards apply at once.
      const g = app.allDrafts.find((x) => x.id === id); if (g) Object.assign(g, res);
    } catch (e) { console.error('freeze draft', e); toast('Couldn’t ' + (freezing ? 'freeze' : 'unfreeze') + ' the round: ' + explainError(e), 'warn'); return; }
    if (id === activeId) loadWorkingFromDraft(id); // drop any unsaved edits; show the saved round
    else { drawDraftBar(); refreshManager?.(); }
    toast(freezing ? `Froze ${draftLabel(d)}.` : `Unfroze ${draftLabel(d)}.`, 'success');
  };

  const renameDraft = async (id) => {
    const d = getDraft(id); if (!d) return;
    if (isFrozen(d)) { toast(`Round ${draftLabel(d)} is frozen — unfreeze it to rename.`, 'warn'); return; }
    const name = await promptDialog('Rename draft', { value: d.name });
    if (!name) return;
    d.name = name; // optimistic; the watch will confirm
    drawDraftBar(); refreshManager?.(); drawPool(); drawRound(); // "in <name>" chips
    // Writes only the name, so it never depends on (or clobbers) the working copy.
    try { await S().saveCompileDraft({ id, name }); }
    catch (e) { console.error('rename draft', e); toast('Couldn’t rename the draft.', 'warn'); }
  };

  const closeDraftTab = (id) => {
    if (openIds.length <= 1) { toast('At least one draft stays open.', 'warn'); return; }
    const wasActive = activeId === id;
    openIds = openIds.filter((x) => x !== id);
    saveUi();
    if (wasActive) { activeId = openIds[openIds.length - 1]; loadWorkingFromDraft(activeId); }
    else { drawDraftBar(); refreshManager?.(); }
  };

  const deleteDraft = async (id) => {
    const d = getDraft(id); if (!d || !isAdminUser) return false;
    if (isFrozen(d)) { toast(`Round ${draftLabel(d)} is frozen — unfreeze it before deleting.`, 'warn'); return false; }
    if (!(await confirmDialog(`Delete draft “${d.name}”? This deletes it for everyone and can’t be undone.`, { danger: true, confirmText: 'Delete' }))) return false;
    try { await S().deleteCompileDraft(id); }
    catch (e) { console.error('delete draft', e); toast('Couldn’t delete the draft.', 'warn'); return false; }
    drafts = drafts.filter((x) => x.id !== id);
    openIds = openIds.filter((x) => x !== id);
    if (!drafts.length) { activeId = null; openIds = []; saveUi(); await openSavedDraft({ ...newDraftState('Draft 1'), order: 0 }, true); return true; }
    if (activeId === id) {
      activeId = openIds[0] || sortedDrafts()[0].id;
      if (!openIds.includes(activeId)) openIds.push(activeId);
      saveUi();
      loadWorkingFromDraft(activeId);
    } else { saveUi(); drawDraftBar(); }
    refreshManager?.();
    return true;
  };

  const openDraftManager = () => {
    const listHost = el('div', { class: 'draft-manager' });
    const render = () => {
      if (reorderActive) { redrawAfterDrag = true; return; } // don't rebuild under a drag
      clear(listHost);
      if (!drafts.length) { listHost.appendChild(el('p', { class: 'muted sm', text: isAdminUser ? 'No drafts yet.' : 'No round drafts here yet — an admin needs to open Compile (or create one).' })); return; }
      if (isAdminUser) listHost.appendChild(el('p', { class: 'muted sm', style: 'margin:0 0 4px', text: 'Drag drafts (here or their tabs) to set the order everyone sees.' }));
      const clashes = draftClashCounts();
      for (const d of sortedDrafts()) {
        const isOpen = openIds.includes(d.id);
        const isActive = d.id === activeId;
        const filled = (d.slots || []).reduce((n, s) => n + (s.tu ? 1 : 0) + (s.b ? 1 : 0), 0);
        const by = d.updatedByName ? ` · by ${d.updatedByName}` : '';
        listHost.appendChild(makeDraftDraggable(el('div', { class: 'draft-manager-row' + (isActive ? ' active' : '') }, [
          isAdminUser ? el('span', { class: 'drag-grip', text: '⠿', title: 'Drag to reorder' }) : null,
          el('div', { class: 'grow' }, [
            el('strong', { text: d.name }),
            isFrozen(d) ? el('span', { class: 'chip frozen', style: 'margin-left:8px', title: 'Frozen by ' + (d.frozenByName || 'an admin'), text: '🔒 frozen' }) : null,
            isActive ? el('span', { class: 'chip', style: 'margin-left:8px', text: 'active' }) : (isOpen ? el('span', { class: 'chip subtle', style: 'margin-left:8px', text: 'open' }) : null),
            clashes.get(d.id) ? el('span', { class: 'chip danger', style: 'margin-left:8px', title: 'Questions also placed in another draft (or twice in this one)', text: `${clashes.get(d.id)} duplicate${clashes.get(d.id) === 1 ? '' : 's'}` }) : null,
            el('div', { class: 'muted sm', text: `Round ${d.roundNumber || '—'} · ${filled} question${filled === 1 ? '' : 's'} placed · updated ${fmtDate(d.updatedAt)}${by}` }),
          ]),
          el('div', { class: 'row-end gap' }, [
            el('button', { class: 'btn ' + (isActive ? 'ghost' : 'primary') + ' sm', text: isActive ? 'Active' : (isOpen ? 'Switch to' : 'Open'), disabled: isActive, onclick: () => loadDraft(d.id) }),
            el('button', { class: 'btn ghost sm', text: 'Rename', disabled: isFrozen(d), onclick: () => renameDraft(d.id) }),
            isAdminUser ? el('button', { class: 'btn ghost sm', text: isFrozen(d) ? 'Unfreeze' : 'Freeze', title: isFrozen(d) ? 'Allow edits to this round again' : 'Lock this round and its questions against edits', onclick: () => toggleFreeze(d.id) }) : null,
            isAdminUser ? el('button', { class: 'btn ghost sm', text: 'Duplicate', onclick: () => duplicateDraft(d.id) }) : null,
            isAdminUser ? el('button', { class: 'btn danger sm', text: 'Delete', disabled: isFrozen(d), onclick: () => deleteDraft(d.id) }) : null,
          ]),
        ]), d.id, false));
      }
    };
    render();
    refreshManager = render;
    modal('Round drafts', listHost, { wide: true, onClose: () => { refreshManager = null; } });
  };

  // Export one subject's questions from every draft (split by round) as LaTeX,
  // so editors can read a whole category side by side and spot overlap.
  const openCategoryExport = () => {
    const subjSel = el('select');
    fillSelect(subjSel, T.SUBJECTS, { value: (s) => s, label: (s) => T.subjectLabel(s) });
    const emptyChk = el('input', { type: 'checkbox' });
    const info = el('p', { class: 'muted sm', style: 'margin:8px 0' });
    const lookup = (id) => (id ? byId.get(id) || app.allQuestions.find((q) => q.id === id) || null : null);
    const gather = () => {
      const subject = subjSel.value;
      return { subject, rounds: sortedDrafts().map((d) => {
        // The open draft may have unsaved edits; use its working copy.
        const rows = d.id === activeId && loadedWorkingId === activeId ? workingRows() : (d.slots || []);
        const pairs = rows.filter((s) => s.subject === subject)
          .map((s) => ({ tu: lookup(s.tu), b: lookup(s.b) }))
          .filter((p) => (emptyChk.checked ? true : p.tu || p.b));
        return { name: d.name, roundNumber: String(d.id === activeId ? titleInp.value.trim() : (d.roundNumber ?? '')).trim(), pairs };
      }) };
    };
    const update = () => {
      const { rounds } = gather();
      const n = rounds.reduce((k, r) => k + r.pairs.reduce((m, p) => m + (p.tu ? 1 : 0) + (p.b ? 1 : 0), 0), 0);
      info.textContent = `${n} question${n === 1 ? '' : 's'} placed across ${rounds.length} round draft${rounds.length === 1 ? '' : 's'}.`;
    };
    subjSel.addEventListener('change', update);
    emptyChk.addEventListener('change', update);
    update();
    let dlg;
    const go = () => {
      const { subject, rounds } = gather();
      if (!rounds.length) { toast('No round drafts yet.', 'warn'); return; }
      dlg.close();
      showTexModal(buildCategoryTex(subject, rounds), subject + ' all rounds');
    };
    dlg = modal('Category across rounds', el('div', {}, [
      el('p', { class: 'muted sm', style: 'margin:0 0 10px', text: 'Download every question of one category from all round drafts, split under round headers, to check for overlap.' }),
      labeled('Category', subjSel),
      el('label', { class: 'row-mid', style: 'gap:6px;margin-top:8px' }, [emptyChk, el('span', { text: 'Include empty slots' })]),
      info,
      el('div', { class: 'row-end gap' }, [el('button', { class: 'btn primary', text: '📄 Build LaTeX', onclick: go })]),
    ]));
  };

  function drawDraftBar() {
    if (reorderActive) { redrawAfterDrag = true; return; } // don't rebuild under a drag
    clear(draftBar);
    draftBar.appendChild(el('span', { class: 'filter-label', text: 'Drafts' }));
    const tabs = el('div', { class: 'draft-tabs' });
    if (draftsLoaded && !drafts.length && !isAdminUser) tabs.appendChild(el('span', { class: 'muted sm', text: 'No round drafts here yet — an admin needs to open Compile (or create one).' }));
    for (const d of sortedDrafts().filter((x) => openIds.includes(x.id))) {
      const id = d.id;
      const isActive = id === activeId;
      tabs.appendChild(makeDraftDraggable(el('div', { class: 'draft-tab' + (isActive ? ' active' : ''), title: isAdminUser ? 'Drag to reorder' : '' }, [
        // The first click of a double-click switches tabs and rebuilds this bar, so
        // `dblclick` never reaches the new button; read the click count instead.
        el('button', { class: 'draft-tab-name', text: (isFrozen(d) ? '🔒 ' : '') + d.name, title: (isFrozen(d) ? 'Frozen by ' + (d.frozenByName || 'an admin') + ' · ' : '') + 'Updated ' + fmtDate(d.updatedAt) + ' · double-click to rename', onclick: (e) => (e.detail === 2 ? renameDraft(id) : loadDraft(id)) }),
        el('button', { class: 'draft-tab-x', text: '✕', title: 'Close tab (the draft is kept)', onclick: (e) => { e.stopPropagation(); closeDraftTab(id); } }),
      ]), id, true));
    }
    draftBar.appendChild(tabs);
    if (isAdminUser) draftBar.appendChild(el('button', { class: 'btn ghost sm', text: '+ New', title: 'Start a new round draft', onclick: newDraft }));
    const ad = getDraft(activeId);
    if (isAdminUser && ad) draftBar.appendChild(el('button', { class: 'btn ghost sm', text: isFrozen(ad) ? '🔓 Unfreeze' : '🔒 Freeze', title: isFrozen(ad) ? 'Allow edits to this round again' : 'Lock this round and its questions so nobody can change them until an admin unfreezes it', onclick: () => toggleFreeze(activeId) }));
    draftBar.appendChild(el('button', { class: 'btn ghost sm', text: '⋯ Manage', title: isAdminUser ? 'Open, rename, reorder, duplicate or delete round drafts' : 'Open or rename round drafts', onclick: openDraftManager }));
    draftBar.appendChild(el('button', { class: 'btn ghost sm', text: '📚 By category', title: 'Download one category from every round as LaTeX, to check for overlap', onclick: openCategoryExport }));
  }

  // Reconcile the live shared draft list into local UI state. Keeps the active
  // working copy intact unless the active draft changed or vanished.
  const applyDraftsSnapshot = async (rows) => {
    drafts = rows;
    draftsLoaded = true;
    if (!rows.length) {
      if (!isAdminUser) {
        // Only admins create drafts; show the empty state until one exists.
        activeId = null; loadedWorkingId = null; openIds = [];
        buildSlots(false); drawDraftBar(); refreshManager?.(); drawAll();
        return;
      }
      if (creatingSeed) return;
      creatingSeed = true;
      const migrated = await migrateLegacyDrafts();
      if (!migrated) { try { await S().saveCompileDraft({ ...newDraftState('Draft 1'), order: 0 }); } catch (e) { console.error('seed draft', e); } }
      creatingSeed = false;
      return; // the next snapshot carries the created draft(s)
    }
    openIds = openIds.filter((id) => drafts.some((d) => d.id === id));
    if (!openIds.length) openIds = [sortedDrafts()[0].id];
    if (!openIds.includes(activeId)) activeId = openIds[0];
    saveUi();
    // A frozen round can't hold unsaved edits: always show it as saved.
    if (loadedWorkingId !== activeId || activeFrozen()) loadWorkingFromDraft(activeId);
    else {
      mergeRemote(getDraft(activeId)); // someone else may have edited this round
      drawDraftBar(); refreshManager?.(); drawPool(); drawRound(); // other drafts' picks changed
    }
  };

  // ── Preview (right) — rendered round in export order (build order) ──
  const previewHost = el('div', { class: 'compile-preview' });

  const previewQ = (n, q) => {
    if (!q) return el('div', { class: 'pv-q muted', text: `${n}) (empty)` });
    const head = el('div', { class: 'pv-qhead' }, [
      el('span', { class: 'pv-num', text: n + ')' }),
      el('span', { class: 'pv-subj', html: `${escapeHtml(q.subject)} — <em>${q.type === 'SA' ? 'Short Answer' : 'Multiple Choice'}</em>` }),
      activeFrozen() ? null : el('span', { style: 'margin-left:auto; display:flex; gap:2px' }, [
        el('button', { class: 'icon-btn sm', text: '✎', title: 'Edit #' + q.humanId, onclick: () => editFromCompile(q) }),
        el('button', { class: 'icon-btn sm', text: '⚖', title: 'Review / suggest edits for #' + q.humanId, onclick: () => reviewFromCompile(q) }),
      ]),
    ]);
    const body = el('div', { class: 'render-block pv-body', html: renderMixedToString(q.questionText) });
    const kids = [head, body];
    if (q.type === 'MC') {
      kids.push(el('div', { class: 'pv-choices' }, T.MC_SLOTS.map((s) => el('div', {
        class: 'pv-choice' + (q.mcAnswer === s ? ' correct' : ''),
      }, [el('span', { class: 'pv-choice-key', text: s + ')' }), el('span', { html: renderMixedToString(q.choices?.[s] || '') })]))));
      const caps = q.mcAnswerText || allCapsPreservingLatex(q.choices?.[q.mcAnswer] || '');
      kids.push(el('div', { class: 'pv-answer' }, [el('strong', { text: 'ANSWER: ' + (q.mcAnswer || '') + ') ' }), el('span', { html: renderMixedToString(caps) })]));
    } else {
      kids.push(el('div', { class: 'pv-answer' }, [el('strong', { text: 'ANSWER: ' }), el('span', { html: renderMixedToString(allCapsPreservingLatex(q.answerLine || '')) })]));
    }
    return el('div', { class: 'pv-q' }, kids);
  };

  const drawPreview = () => {
    clear(previewHost);
    let n = 0; let incomplete = 0;
    for (const slot of slots) {
      if (slot.tu && slot.b) {
        n++;
        previewHost.appendChild(el('div', { class: 'pv-pair' }, [
          el('div', { class: 'pv-tag', text: 'TOSS-UP' }), previewQ(n, slot.tu),
          el('div', { class: 'pv-tag', text: 'BONUS' }), previewQ(n, slot.b),
          el('hr', { class: 'pv-rule' }),
        ]));
      } else if (slot.tu || slot.b) {
        incomplete++;
        previewHost.appendChild(el('div', { class: 'pv-pair pv-incomplete' }, [
          el('div', { class: 'muted sm', text: `Incomplete ${slot.subject} pair — fill both a Toss-up and a Bonus` }),
        ]));
      }
    }
    if (!n && !incomplete) previewHost.appendChild(emptyState('Assign questions on the left to preview the round here.'));
    else if (!n) previewHost.appendChild(el('p', { class: 'muted sm', text: 'No complete pairs yet.' }));
  };

  const drawAll = () => { drawPool(); drawRound(); drawPreview(); };
  const redraw = () => { drawAll(); queueSave(); };

  // ── Export controls (live in the preview panel) ──
  const titleInp = el('input', { class: 'inp sm', value: '1', placeholder: 'e.g. 3', style: 'width:80px' });
  const orderSel = el('select', { class: 'inp sm', title: 'Order of the pairs in the exported round' },
    EXPORT_ORDERS.map((o) => el('option', { value: o.value, text: o.label })));
  const fullDocChk = el('input', { type: 'checkbox', checked: true });
  titleInp.addEventListener('input', () => { queueSave(); drawRound(); }); // redraw: VB slots depend on the round number
  orderSel.addEventListener('change', queueSave);
  fullDocChk.addEventListener('change', queueSave);

  // The last shuffled export order, reused while the round's pairs are unchanged
  // so the LaTeX and JSON exports of the same round come out in the same order.
  let lastOrder = null;
  const pairKey = (s) => s.tu.id + '|' + s.b.id;
  const orderPairs = (complete) => {
    if (orderSel.value === 'listed') return complete;
    if (orderSel.value === 'fixed') {
      const keep = new Set(complete);
      return fixedOrder(slots).filter((s) => keep.has(s));
    }
    const keys = complete.map(pairKey);
    if (lastOrder && lastOrder.length === keys.length && keys.every((k) => lastOrder.includes(k))) {
      const byKey = new Map(complete.map((s) => [pairKey(s), s]));
      return lastOrder.map((k) => byKey.get(k));
    }
    const ordered = interleaveShuffle(complete);
    lastOrder = ordered.map(pairKey);
    return ordered;
  };

  // Shared checks for every export; resolves to the ordered complete pairs, or null.
  const exportPairs = async () => {
    const complete = slots.filter((s) => s.tu && s.b);
    const missing = slots.length - complete.length;
    if (!complete.length) { toast('Fill at least one full Toss-up + Bonus pair first.', 'warn'); return null; }
    const dup = dupeIds();
    if (dup.size) {
      const ids = [...dup].map((id) => '#' + (byId.get(id)?.humanId ?? '?')).join(', ');
      toast(`Can’t compile: ${ids} ${dup.size === 1 ? 'is' : 'are'} placed more than once in this round.`, 'warn');
      return null;
    }
    const taken = otherDraftUse();
    const clash = complete.flatMap((s) => [s.tu, s.b]).filter((q) => taken.has(q.id));
    if (clash.length) {
      toast(`Can’t compile: ${clash.map((q) => '#' + q.humanId + ' (in “' + taken.get(q.id) + '”)').join(', ')} ${clash.length === 1 ? 'is' : 'are'} also used in another draft.`, 'warn');
      return null;
    }
    if (missing > 0) {
      const ok = await confirmDialog(`${missing} pair${missing === 1 ? ' is' : 's are'} incomplete and will be skipped. Compile the ${complete.length} complete pair${complete.length === 1 ? '' : 's'}?`, { confirmText: 'Compile' });
      if (!ok) return null;
    }
    return orderPairs(complete);
  };

  const compile = async () => {
    const ordered = await exportPairs();
    if (!ordered) return;
    const round = titleInp.value.trim();
    const tex = buildRoundTex(ordered, { roundNumber: round, fullDocument: fullDocChk.checked });
    showTexModal(tex, round ? 'Round ' + round : 'Round');
  };
  const compileJson = async () => {
    const ordered = await exportPairs();
    if (!ordered) return;
    const round = titleInp.value.trim();
    const draftName = getDraft(activeId)?.name || 'Round';
    const packet = buildRoundMoss(ordered, { packet: round ? 'Round ' + round : 'Round', source: draftName });
    showJsonModal(JSON.stringify(packet, null, 2), draftName);
  };
  const compileBtn = el('button', { class: 'btn primary sm', text: '📄 Compile LaTeX', onclick: compile });
  const compileJsonBtn = el('button', { class: 'btn ghost sm', text: '{ } Compile JSON', title: 'Export this round as a MoSS packet (.json)', onclick: compileJson });
  const resetBtn = el('button', { class: 'btn ghost sm', text: 'Clear', onclick: async () => {
    if (slots.some((s) => s.tu || s.b) && !(await confirmDialog('Clear all assigned questions from this round?', { danger: true, confirmText: 'Clear' }))) return;
    buildSlots(false); redraw();
  } });

  // ── Three-panel layout with draggable gutters + show/hide ──
  const PANEL_META = { pool: 'Pool', builder: 'Builder', preview: 'Preview' };
  const saved = (() => { try { return JSON.parse(localStorage.getItem('sbq-compile-layout') || '{}'); } catch { return {}; } })();
  const panels = [
    { key: 'pool', grow: saved.pool?.grow ?? 1, hidden: saved.pool?.hidden ?? false, node: el('section', { class: 'compile-panel' }, [
      el('div', { class: 'compile-col-head' }, [
        el('h3', { text: 'Question pool' }),
        el('span', { class: 'row-mid', style: 'gap:8px' }, [poolCount, el('button', { class: 'btn ghost xs', text: '＋ Write new', title: 'Write a new question and drop it into the next open slot that fits', onclick: () => writeInto(null, null) })]),
      ]),
      el('div', { class: 'filters wrap' }, [statusSel, subjectSel, subcatSel, tubSel, diffSel, search]),
      poolList,
    ]) },
    { key: 'builder', grow: saved.builder?.grow ?? 1.25, hidden: saved.builder?.hidden ?? false, node: el('section', { class: 'compile-panel' }, [
      el('div', { class: 'compile-col-head' }, [el('h3', { text: 'Round' }), roundSummary]),
      el('div', { class: 'compile-comp-bar' }, [compRow, el('div', { class: 'spacer' }), compTotal, resetBtn]),
      roundHost,
    ]) },
    { key: 'preview', grow: saved.preview?.grow ?? 1.1, hidden: saved.preview?.hidden ?? false, node: el('section', { class: 'compile-panel' }, [
      el('div', { class: 'compile-col-head' }, [el('h3', { text: 'Preview' }), el('div', { class: 'compile-export-btns' }, [compileBtn, compileJsonBtn])]),
      el('div', { class: 'compile-options' }, [
        field('Round #', titleInp),
        field('Order', orderSel),
        el('label', { class: 'compile-check' }, [fullDocChk, el('span', { class: 'sm', text: 'Full document' })]),
      ]),
      previewHost,
    ]) },
  ];
  const persist = () => { try { localStorage.setItem('sbq-compile-layout', JSON.stringify(Object.fromEntries(panels.map((p) => [p.key, { grow: p.grow, hidden: p.hidden }])))); } catch {} };

  const splitHost = el('div', { class: 'compile-split' });
  const layout = () => {
    clear(splitHost);
    const vis = panels.filter((p) => !p.hidden);
    vis.forEach((p, i) => {
      p.node.style.flex = `${p.grow} 1 0`;
      splitHost.appendChild(p.node);
      if (i < vis.length - 1) splitHost.appendChild(makeGutter(p, vis[i + 1]));
    });
  };
  function makeGutter(left, right) {
    const g = el('div', { class: 'compile-gutter', title: 'Drag to resize' });
    g.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const rect = splitHost.getBoundingClientRect();
      const startX = e.clientX;
      const total = left.grow + right.grow;
      const lStart = left.grow;
      const sumGrow = panels.filter((p) => !p.hidden).reduce((s, p) => s + p.grow, 0);
      g.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const deltaGrow = ((ev.clientX - startX) / rect.width) * sumGrow;
        const l = Math.max(0.25, Math.min(total - 0.25, lStart + deltaGrow));
        left.grow = l; right.grow = total - l;
        left.node.style.flexGrow = String(l); right.node.style.flexGrow = String(total - l);
      };
      const up = () => { g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); persist(); };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up);
    });
    return g;
  }

  const toggleBar = el('div', { class: 'compile-toggles' }, [el('span', { class: 'filter-label', text: 'Panels:' })]);
  for (const p of panels) {
    const btn = el('button', { class: 'btn ghost sm' + (p.hidden ? '' : ' active'), text: PANEL_META[p.key] });
    btn.addEventListener('click', () => {
      if (!p.hidden && panels.filter((x) => !x.hidden).length === 1) { toast('At least one panel must stay open.', 'warn'); return; }
      p.hidden = !p.hidden;
      btn.classList.toggle('active', !p.hidden);
      layout(); persist();
    });
    toggleBar.appendChild(btn);
  }

  host.appendChild(el('div', { class: 'page compile-page' }, [
    el('div', { class: 'page-head' }, [
      el('h1', { text: 'Compile a round' }),
      el('p', { class: 'muted', text: 'Fill Toss-up / Bonus pairs from the pool, or use an empty slot’s “Pick” to choose an existing question or “Write” to write a new one straight into the round. ✎ edits a question — save the change directly or send it to the author as a suggestion to review; ⚖ opens the full review. Drafts are shared with everyone and autosave — changes from others merge in live. Drag the gutters to resize; use Panels to hide sections.' }),
    ]),
    draftBar,
    toggleBar,
    splitHost,
  ]));

  drawDraftBar();
  layout();
  applyComposition();

  // Two live subscriptions: the full question pool (so admin edits and
  // (un)finalizing reflect immediately) and the shared set of round drafts.
  const unsubs = [];
  app.unsub = () => { for (const fn of unsubs) { try { fn(); } catch {} } };

  // Watch every non-archived question so the pool's status dropdown can draw from
  // finalized or still-in-pipeline questions; drawPool() filters by filters.status.
  unsubs.push(watchQuestions({}, (rows) => {
    all = rows;
    byId = new Map(rows.map((r) => [r.id, r]));
    byLoaded = true;
    if (pendingHydrate) {
      // Restore the draft's saved assignments by question id. Slots were rebuilt
      // from the draft's composition, so they line up by index.
      hydrateSlots(pendingHydrate);
      pendingHydrate = null;
    } else {
      // Live-refresh existing slot references so admin edits/(un)finalizing show.
      for (const id of [...writtenHere.keys()]) if (app.allQuestions.some((x) => x.id === id)) writtenHere.delete(id);
      for (const s of slots) {
        s.tu = liveQ(s.tu);
        s.b = liveQ(s.b);
      }
    }
    drawAll(); // a finalized-pool change shouldn't rewrite the draft
  }));

  unsubs.push(S().watchCompileDrafts((rows) => { applyDraftsSnapshot(rows); }));
}

function showTexModal(tex, title) {
  const ta = el('textarea', { class: 'inp', style: 'width:100%;min-height:340px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem;white-space:pre' });
  ta.value = tex;
  const body = el('div', {}, [
    el('p', { class: 'muted sm', style: 'margin:0 0 10px', text: 'Copy the LaTeX below or download it as a .tex file.' }),
    ta,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', { class: 'btn ghost', text: 'Copy', onclick: async () => {
        try { await navigator.clipboard.writeText(tex); toast('Copied LaTeX to clipboard.', 'success'); }
        catch { ta.select(); document.execCommand('copy'); toast('Copied.', 'success'); }
      } }),
      el('button', { class: 'btn primary', text: '⬇ Download .tex', onclick: () => {
        const name = (title || 'round').replace(/[^a-z0-9._-]+/gi, '_') + '.tex';
        triggerDownload(new Blob([tex], { type: 'application/x-tex' }), name);
      } }),
    ]),
  ]);
  modal('Compiled round — LaTeX', body, { wide: true });
}

function showJsonModal(json, title) {
  const ta = el('textarea', { class: 'inp', style: 'width:100%;min-height:340px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem;white-space:pre' });
  ta.value = json;
  const body = el('div', {}, [
    el('p', { class: 'muted sm', style: 'margin:0 0 10px', text: 'MoSS packet format. Copy the JSON below or download it as a .json file.' }),
    ta,
    el('div', { class: 'row-end gap', style: 'margin-top:14px' }, [
      el('button', { class: 'btn ghost', text: 'Copy', onclick: async () => {
        try { await navigator.clipboard.writeText(json); toast('Copied JSON to clipboard.', 'success'); }
        catch { ta.select(); document.execCommand('copy'); toast('Copied.', 'success'); }
      } }),
      el('button', { class: 'btn primary', text: '⬇ Download .json', onclick: () => {
        const name = (title || 'round').replace(/[^a-z0-9._-]+/gi, '_') + '.json';
        triggerDownload(new Blob([json], { type: 'application/json' }), name);
      } }),
    ]),
  ]);
  modal('Compiled round — MoSS JSON', body, { wide: true });
}

// ── View: Converter (round LaTeX ⇄ MoSS JSON) ─────────────────────────────────────
// Reads rounds written in the Compile → LaTeX layout (see js/texround.js) and
// turns them into the same MoSS packet JSON as Compile → JSON, and MoSS packets
// back into that LaTeX — one round at a time, or a whole .zip / folder at once.

// Same shape as buildRoundMoss; a half-pair is kept rather than dropped.
function roundTexToMoss(parsed, { packet, source, year }) {
  const questions = [];
  parsed.pairs.forEach((p, i) => {
    if (p.tu) questions.push(questionToMoss(p.tu, questions.length + 1, i + 1, 'TOSSUP', source));
    if (p.b) questions.push(questionToMoss(p.b, questions.length + 1, i + 1, 'BONUS', source));
  });
  return { packet, year, questions };
}

const texBaseName = (path) => String(path || '').split('/').pop().replace(/\.tex$/i, '');
// "Round N" from \roundnumber, else from a number in the file name, else the file name.
function defaultPacketName(parsed, path) {
  if (parsed.roundNumber) return 'Round ' + parsed.roundNumber;
  const base = texBaseName(path);
  const num = /(\d+)/.exec(base);
  return num ? 'Round ' + Number(num[1]) : base || 'Round';
}

function warningsList(warnings) {
  if (!warnings.length) return null;
  return el('details', { class: 'muted sm', style: 'margin-top:8px' }, [
    el('summary', { text: `${warnings.length} warning${warnings.length === 1 ? '' : 's'}` }),
    el('ul', { style: 'margin:6px 0 0;padding-left:20px' }, warnings.map((w) => el('li', { text: w }))),
  ]);
}

function viewConverter() {
  const host = clear(view());
  let tab = 'tex';
  const tabs = el('div', { class: 'subtabs' });
  const content = el('div');
  const tabBtn = (key, label) => el('button', { class: 'subtab' + (tab === key ? ' active' : ''), text: label, onclick: () => { tab = key; draw(); } });
  const draw = () => {
    clear(tabs).append(
      tabBtn('tex', 'TeX → JSON'), tabBtn('texBatch', 'Overleaf project → JSON'),
      tabBtn('json', 'JSON → TeX'), tabBtn('jsonBatch', 'JSON files → TeX'),
    );
    const panel = { tex: converterSingle, texBatch: () => converterBatch(TEX_TO_JSON), json: converterJsonSingle, jsonBatch: () => converterBatch(JSON_TO_TEX) }[tab];
    clear(content).appendChild(panel());
  };
  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [
      el('h1', { text: '⇄ Converter' }),
      el('p', { class: 'muted', text: 'Convert between round LaTeX (the layout Compile → LaTeX writes) and the MoSS JSON that Compile → JSON exports, one round at a time or a whole folder at once.' }),
    ]),
    tabs, content,
  ]));
  draw();
}

// A MoSS packet → the same round LaTeX Compile → LaTeX writes. Pairs missing a
// half are left out (mossToRound has already warned about them).
function mossRoundToTex(round, { roundNumber = round.roundNumber, fullDocument = true } = {}) {
  return buildRoundTex(round.pairs.filter((p) => p.tu && p.b), { roundNumber, fullDocument });
}

const MONO = 'width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem;white-space:pre';

// Copy + download buttons for a converted text (getText returns '' until there is one).
function outputButtons(getText, getName, type, ext) {
  return el('div', { class: 'row-end gap' }, [
    el('button', { class: 'btn ghost', text: 'Copy', onclick: async () => {
      const t = getText();
      if (!t) { toast('Convert a round first.', 'warn'); return; }
      try { await navigator.clipboard.writeText(t); toast('Copied to clipboard.', 'success'); }
      catch { toast('Couldn’t copy — select the text and copy it instead.', 'warn'); }
    } }),
    el('button', { class: 'btn primary', text: `⬇ Download ${ext}`, onclick: () => {
      const t = getText();
      if (!t) { toast('Convert a round first.', 'warn'); return; }
      triggerDownload(new Blob([t], { type }), (getName() || 'round').replace(/[^a-z0-9._-]+/gi, '_') + ext);
    } }),
  ]);
}

function converterSingle() {
  const texInp = el('textarea', { class: 'inp', style: MONO + ';min-height:260px', placeholder: 'Paste a round’s LaTeX here, or open a .tex file…' });
  const packetInp = el('input', { class: 'inp', placeholder: 'e.g. Round 3' });
  const sourceInp = el('input', { class: 'inp', placeholder: 'e.g. Round 3 draft' });
  const yearInp = el('input', { class: 'inp', type: 'number', value: String(new Date().getFullYear()) });
  const out = el('textarea', { class: 'inp', style: MONO + ';min-height:260px', readOnly: true });
  const status = el('div', { class: 'muted sm' });
  let fileName = '';
  let touched = { packet: false, source: false, year: false };
  let json = '';

  const convert = () => {
    clear(status);
    json = '';
    out.value = '';
    if (!texInp.value.trim()) { status.textContent = 'Nothing to convert yet.'; return; }
    const parsed = parseRoundTex(texInp.value);
    if (!touched.packet) packetInp.value = defaultPacketName(parsed, fileName);
    if (!touched.source) sourceInp.value = fileName ? texBaseName(fileName) : packetInp.value;
    if (!touched.year && parsed.year) yearInp.value = String(parsed.year);
    if (!parsed.questionCount) {
      status.append(el('span', { class: 'chip danger', text: 'No questions found' }), ' Expected “\\begin{center} \\textbf{TOSS-UP} \\end{center}” / “BONUS” headings before each question.');
      return;
    }
    const packet = roundTexToMoss(parsed, { packet: packetInp.value.trim() || 'Round', source: sourceInp.value.trim(), year: Number(yearInp.value) || new Date().getFullYear() });
    json = JSON.stringify(packet, null, 2);
    out.value = json;
    status.append(
      el('span', { class: 'chip' + (parsed.warnings.length ? ' warn' : ''), text: `${parsed.pairs.length} pair${parsed.pairs.length === 1 ? '' : 's'} · ${packet.questions.length} questions` }),
      warningsList(parsed.warnings) || '',
    );
  };
  const reconvert = debounce(convert, 250);
  texInp.addEventListener('input', reconvert);
  for (const [key, inp] of [['packet', packetInp], ['source', sourceInp], ['year', yearInp]]) {
    inp.addEventListener('input', () => { touched[key] = true; reconvert(); });
  }

  const fileInp = el('input', { type: 'file', accept: '.tex,text/x-tex,text/plain', style: 'display:none', onchange: async () => {
    const f = fileInp.files[0];
    if (!f) return;
    fileName = f.name;
    touched = { packet: false, source: false, year: false };
    texInp.value = await f.text();
    fileInp.value = '';
    convert();
  } });

  return el('div', { class: 'card' }, [
    el('div', { class: 'row-end gap', style: 'justify-content:space-between;margin-bottom:10px' }, [
      el('span', { class: 'field-label', text: 'Round LaTeX' }),
      el('button', { class: 'btn ghost sm', text: '📂 Open .tex file', onclick: () => fileInp.click() }),
    ]),
    fileInp,
    texInp,
    el('div', { class: 'grid-3', style: 'margin-top:14px' }, [field('Packet name', packetInp), field('Source', sourceInp), field('Year', yearInp)]),
    status,
    el('div', { class: 'field', style: 'margin-top:14px' }, [el('span', { class: 'field-label', text: 'MoSS JSON' }), out]),
    outputButtons(() => json, () => packetInp.value.trim(), 'application/json', '.json'),
  ]);
}

function converterJsonSingle() {
  const jsonInp = el('textarea', { class: 'inp', style: MONO + ';min-height:260px', placeholder: 'Paste a MoSS packet (.json) here, or open a .json file…' });
  const roundInp = el('input', { class: 'inp', placeholder: 'e.g. 3' });
  const fullDocChk = el('input', { type: 'checkbox', checked: true });
  const out = el('textarea', { class: 'inp', style: MONO + ';min-height:260px', readOnly: true });
  const status = el('div', { class: 'muted sm' });
  let touchedRound = false;
  let tex = '';

  const convert = () => {
    clear(status);
    tex = '';
    out.value = '';
    if (!jsonInp.value.trim()) { status.textContent = 'Nothing to convert yet.'; return; }
    let round;
    try { round = mossToRound(JSON.parse(jsonInp.value)); }
    catch (err) { status.append(el('span', { class: 'chip danger', text: err instanceof SyntaxError ? 'Not valid JSON' : 'Can’t convert' }), ' ' + err.message); return; }
    if (!touchedRound) roundInp.value = round.roundNumber;
    const complete = round.pairs.filter((p) => p.tu && p.b).length;
    if (!complete) { status.append(el('span', { class: 'chip danger', text: 'No complete toss-up + bonus pairs' })); return; }
    tex = mossRoundToTex(round, { roundNumber: roundInp.value.trim(), fullDocument: fullDocChk.checked });
    out.value = tex;
    status.append(
      el('span', { class: 'chip' + (round.warnings.length ? ' warn' : ''), text: `${complete} pair${complete === 1 ? '' : 's'} · ${complete * 2} questions` }),
      warningsList(round.warnings) || '',
    );
  };
  const reconvert = debounce(convert, 250);
  jsonInp.addEventListener('input', reconvert);
  roundInp.addEventListener('input', () => { touchedRound = true; reconvert(); });
  fullDocChk.addEventListener('change', convert);

  const fileInp = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none', onchange: async () => {
    const f = fileInp.files[0];
    if (!f) return;
    touchedRound = false;
    jsonInp.value = await f.text();
    fileInp.value = '';
    convert();
  } });

  return el('div', { class: 'card' }, [
    el('div', { class: 'row-end gap', style: 'justify-content:space-between;margin-bottom:10px' }, [
      el('span', { class: 'field-label', text: 'MoSS JSON' }),
      el('button', { class: 'btn ghost sm', text: '📂 Open .json file', onclick: () => fileInp.click() }),
    ]),
    fileInp,
    jsonInp,
    el('div', { class: 'row-end gap', style: 'justify-content:flex-start;margin-top:14px' }, [
      field('Round number', roundInp),
      el('label', { class: 'muted sm', style: 'display:flex;gap:6px;align-items:center' }, [fullDocChk, 'Full document (preamble + title page)']),
    ]),
    el('p', { class: 'muted sm', style: 'margin:0', text: 'MoSS JSON doesn’t store subcategories, Visual Bonus labels or \\emph styling, so those can’t come back. Chemistry and pronunciation guides are restored as \\ce{…} and \\pron{…}.' }),
    status,
    el('div', { class: 'field', style: 'margin-top:14px' }, [el('span', { class: 'field-label', text: 'Round LaTeX' }), out]),
    outputButtons(() => tex, () => (roundInp.value.trim() ? 'Round ' + roundInp.value.trim() : 'Round'), 'application/x-tex', '.tex'),
  ]);
}

// What the batch panel converts. convert(text, path) returns
// { text, label, count, warnings }, or null to skip a file that isn't a round.
const TEX_TO_JSON = {
  from: '.tex', to: '.json', suffix: 'json',
  intro: 'In Overleaf use Menu → Download → Source to get the project as a .zip, or unzip it and choose the folder. Every .tex file with round questions becomes a .json file in the same place in the tree; you get them all in one .zip folder.',
  convert(text, path) {
    const parsed = parseRoundTex(text);
    if (!parsed.questionCount) return null;
    const packet = roundTexToMoss(parsed, {
      packet: defaultPacketName(parsed, path), source: texBaseName(path), year: parsed.year || new Date().getFullYear(),
    });
    return { text: JSON.stringify(packet, null, 2) + '\n', label: packet.packet, count: packet.questions.length, warnings: parsed.warnings };
  },
};
const JSON_TO_TEX = {
  from: '.json', to: '.tex', suffix: 'tex',
  intro: 'Choose a .zip or a folder of MoSS packets (.json). Each one becomes a compilable round .tex file in the same place in the tree; you get them all in one .zip folder. JSON files that aren’t MoSS packets are skipped.',
  convert(text) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('not valid JSON'); }
    if (!Array.isArray(data?.questions)) return null;
    const round = mossToRound(data);
    const complete = round.pairs.filter((p) => p.tu && p.b).length;
    if (!complete) return null;
    return { text: mossRoundToTex(round), label: round.packet || '—', count: complete * 2, warnings: round.warnings };
  },
};

function converterBatch(spec) {
  const zipInp = el('input', { type: 'file', accept: '.zip,application/zip', style: 'display:none' });
  const dirInp = el('input', { type: 'file', multiple: true, style: 'display:none' });
  dirInp.setAttribute('webkitdirectory', '');
  const results = el('div', { style: 'margin-top:16px' });
  let outputs = []; // [{ path, text }]
  let projectName = 'overleaf';
  const outZip = () => `${projectName}-${spec.suffix}`;
  const fromRe = new RegExp('\\' + spec.from + '$', 'i');

  // files: [{ path, read: () => Promise<string> }], paths relative to the project root.
  const run = async (files) => {
    clear(results).appendChild(el('p', { class: 'muted', text: 'Converting…' }));
    outputs = [];
    const rows = [];
    const inputs = files.filter((f) => fromRe.test(f.path) && !/(^|\/)(__MACOSX|\.)/.test(f.path))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    for (const f of inputs) {
      let res;
      try { res = spec.convert(await f.read(), f.path); }
      catch (err) { rows.push({ path: f.path, error: err.message || String(err) }); continue; }
      if (!res) { rows.push({ path: f.path, skipped: true }); continue; }
      const outPath = f.path.replace(fromRe, spec.to);
      outputs.push({ path: `${outZip()}/${outPath}`, text: res.text });
      rows.push({ path: f.path, outPath, res });
    }
    drawResults(rows, inputs.length);
  };

  const drawResults = (rows, inCount) => {
    clear(results);
    if (!inCount) { results.appendChild(emptyState(`No ${spec.from} files found there.`)); return; }
    const ok = rows.filter((r) => r.res);
    const tbody = el('tbody', {}, rows.map((r) => el('tr', {}, [
      el('td', { text: r.path }),
      el('td', { text: r.res ? r.res.label : '—' }),
      el('td', { text: r.res ? String(r.res.count) : '—' }),
      el('td', {}, [
        r.error ? el('span', { class: 'chip danger', text: 'Error: ' + r.error })
          : r.skipped ? el('span', { class: 'chip subtle', text: 'Skipped — no round in it' })
          : el('span', { class: 'chip' + (r.res.warnings.length ? ' warn' : ''), text: '→ ' + r.outPath }),
        r.res ? warningsList(r.res.warnings) : null,
      ]),
    ])));
    results.append(
      el('div', { class: 'row-end gap', style: 'justify-content:space-between;margin-bottom:10px' }, [
        el('span', { class: 'muted', text: `${ok.length} round${ok.length === 1 ? '' : 's'} converted from ${inCount} ${spec.from} file${inCount === 1 ? '' : 's'}.` }),
        el('button', { class: 'btn primary', text: `⬇ Download ${outZip()}.zip`, disabled: !ok.length, onclick: () => {
          triggerDownload(makeZip(outputs), `${outZip()}.zip`);
        } }),
      ]),
      el('div', { class: 'table-host' }, [el('table', { class: 'qtable' }, [
        el('thead', {}, [el('tr', {}, ['File', 'Packet', 'Questions', 'Result'].map((h) => el('th', { text: h })))]),
        tbody,
      ])]),
    );
  };

  const fail = (err) => { clear(results); toast(err.message || String(err), 'error'); };
  const safeName = (s) => (s || 'overleaf').replace(/[^a-z0-9._-]+/gi, '_');

  zipInp.addEventListener('change', async () => {
    const f = zipInp.files[0];
    zipInp.value = '';
    if (!f) return;
    projectName = safeName(f.name.replace(/\.zip$/i, ''));
    try {
      const entries = (await readZip(await f.arrayBuffer())).filter((e) => !/(^|\/)__MACOSX\//.test(e.path));
      // A zip of a folder puts everything under that folder; drop it so it isn't repeated in the output.
      const top = entries[0]?.path.split('/')[0];
      if (top && entries.every((e) => e.path.startsWith(top + '/'))) for (const e of entries) e.path = e.path.slice(top.length + 1);
      const dec = new TextDecoder('utf-8');
      await run(entries.map((e) => ({ path: e.path, read: async () => dec.decode(e.bytes) })));
    } catch (err) { fail(err); }
  });
  dirInp.addEventListener('change', async () => {
    const list = [...dirInp.files];
    dirInp.value = '';
    if (!list.length) return;
    // webkitRelativePath starts with the chosen folder's name; use it as the project name.
    projectName = safeName(list[0].webkitRelativePath.split('/')[0]);
    try {
      await run(list.map((f) => ({ path: f.webkitRelativePath.split('/').slice(1).join('/') || f.name, read: () => f.text() })));
    } catch (err) { fail(err); }
  });

  return el('div', { class: 'card' }, [
    el('p', { class: 'muted', style: 'margin-top:0', text: spec.intro }),
    el('div', { class: 'row-end gap', style: 'justify-content:flex-start' }, [
      el('button', { class: 'btn primary', text: '📦 Choose .zip', onclick: () => zipInp.click() }),
      el('button', { class: 'btn ghost', text: '📁 Choose folder', onclick: () => dirInp.click() }),
    ]),
    zipInp, dirInp,
    results,
  ]);
}

// ── View: Admin (sub-tabs: Users / Import / Backups) ─────────────────────────────
function viewAdmin() {
  const host = clear(view());
  let tab = 'users';
  const content = el('div', {});
  const tabBtn = (key, label) => el('button', { class: 'subtab' + (tab === key ? ' active' : ''), text: label, onclick: () => { tab = key; draw(); } });
  const tabs = el('div', { class: 'subtabs' });
  const draw = () => {
    cleanupSub(); // tear down a previous sub-tab's listeners (e.g. backups)
    clear(tabs); tabs.append(tabBtn('users', 'Users & roles'), tabBtn('import', 'Import spreadsheet'), tabBtn('backups', 'Backups'));
    clear(content);
    if (tab === 'users') adminUsers(content);
    else if (tab === 'import') adminImport(content);
    else adminBackups(content);
  };
  host.appendChild(el('div', { class: 'page' }, [
    el('div', { class: 'page-head' }, [el('h1', { text: 'Admin' }), el('p', { class: 'muted', text: 'Manage users, bulk-import questions, and manage backups.' })]),
    tabs, content,
  ]));
  draw();
}

function adminUsers(host) {
  clear(host);
  const wrap = el('div', {});
  host.appendChild(wrap);

  const reload = () => { invalidatePending(); renderHeader(); load(); };

  const approveRow = (u, buttons) => el('div', { class: 'approve-row' }, [
    el('div', {}, [el('strong', { text: u.email }), el('span', { class: 'muted sm', text: ` · ${u.displayName || '—'}${u.initials ? ' (' + u.initials + ')' : ''}` })]),
    el('div', { class: 'row-end gap' }, buttons),
  ]);

  const load = () => {
    S().listUsers().then((users) => {
      clear(wrap);
      const pending = users.filter((u) => u.role === 'pending');
      const members = users.filter((u) => isApprovedRole(u.role));
      const declined = users.filter((u) => u.role === 'rejected');

      // — Pending approvals —
      const pendHost = el('div', { class: 'admin-section' });
      pendHost.appendChild(el('h3', {}, ['Pending approval ', pending.length ? el('span', { class: 'nav-badge inline', text: String(pending.length) }) : el('span', { class: 'muted', text: '(none)' })]));
      for (const u of pending) {
        pendHost.appendChild(approveRow(u, [
          el('button', { class: 'btn primary sm', text: '✓ Approve', onclick: async () => { await S().setUserRole(u.uid, 'writer'); toast(`${u.email} approved.`, 'success'); reload(); } }),
          el('button', { class: 'btn ghost sm', text: 'Decline', onclick: async () => { await S().setUserRole(u.uid, 'rejected'); toast(`${u.email} declined.`); reload(); } }),
        ]));
      }
      wrap.appendChild(pendHost);

      // — Members —
      const memHost = el('div', { class: 'admin-section' });
      memHost.appendChild(el('h3', { text: `Members (${members.length})` }));
      const body = el('tbody', {}, members.map((u) => {
        const isSelf = u.uid === app.user.uid;
        const sel = el('select', { class: 'inp sm', disabled: isSelf });
        fillSelect(sel, [['writer', 'Writer'], ['reviewer', 'Reviewer'], ['admin', 'Admin']], { value: (x) => x[0], label: (x) => x[1], selected: u.role });
        sel.addEventListener('change', async () => { await S().setUserRole(u.uid, sel.value); toast(`${u.email} is now ${sel.value}.`, 'success'); });
        const remove = el('button', { class: 'btn ghost xs', text: 'Remove access', disabled: isSelf, onclick: async () => { if (await confirmDialog(`Remove ${u.email}'s access?`, { danger: true, confirmText: 'Remove' })) { await S().setUserRole(u.uid, 'rejected'); toast('Access removed.'); reload(); } } });
        return el('tr', {}, [el('td', { text: u.email }), el('td', { text: u.displayName || '—' }), el('td', { text: u.initials || '—' }), el('td', {}, [sel]), el('td', {}, [remove])]);
      }));
      memHost.appendChild(el('div', { class: 'table-host' }, [el('table', { class: 'qtable' }, [el('thead', {}, [el('tr', {}, ['Email', 'Name', 'Initials', 'Role', ''].map((h) => el('th', { text: h })))]), body])]));
      wrap.appendChild(memHost);

      // — Declined —
      if (declined.length) {
        const decHost = el('div', { class: 'admin-section' });
        decHost.appendChild(el('h3', { text: `Declined (${declined.length})` }));
        for (const u of declined) {
          decHost.appendChild(approveRow(u, [el('button', { class: 'btn ghost sm', text: 'Restore', onclick: async () => { await S().setUserRole(u.uid, 'writer'); toast(`${u.email} restored.`, 'success'); reload(); } })]));
        }
        wrap.appendChild(decHost);
      }
    }).catch((e) => {
      clear(wrap);
      wrap.appendChild(el('div', { class: 'err-box' }, [
        el('strong', { text: 'Couldn’t load users. ' }),
        el('span', { text: explainError(e) }),
      ]));
    });
  };
  load();
}

function adminImport(host) {
  clear(host);
  const fileInp = el('input', { type: 'file', accept: '.csv,text/csv', class: 'inp' });
  const assignSel = el('select', { class: 'inp sm' });
  const skipBad = el('input', { type: 'checkbox', checked: true });
  const info = el('div', { class: 'import-info' });
  const previewHost = el('div', { class: 'table-host', style: 'margin-top:12px' });
  const importBtn = el('button', { class: 'btn primary', text: 'Import', disabled: true });
  let parsed = { questions: [], missing: ['(choose a file)'] };
  let users = [];

  const pickDefault = () => users.find((u) => u.email?.toLowerCase() === (CONFIG.mainAccountEmail || '').toLowerCase())
    || users.find((u) => u.uid === app.user.uid) || users[0];

  S().listUsers().then((us) => {
    users = us;
    fillSelect(assignSel, users, { value: (u) => u.uid, label: (u) => `${u.email}${u.initials ? ' (' + u.initials + ')' : ''}`, selected: pickDefault()?.uid });
  });

  const validityOf = (q) => validateQuestion(q);

  const renderPreview = () => {
    clear(info); clear(previewHost);
    if (parsed.missing && parsed.missing.length) {
      importBtn.disabled = true;
      info.appendChild(el('div', { class: 'err-box' }, [el('strong', { text: 'Can’t read that file. ' }), el('span', { text: 'Missing required column(s): ' + parsed.missing.join(', ') + '. Use the same headers as the Master Sheet.' })]));
      return;
    }
    const qs = parsed.questions;
    if (!qs.length) { importBtn.disabled = true; info.textContent = 'No question rows found.'; return; }
    const bad = qs.filter((q) => !validityOf(q).ok).length;
    importBtn.disabled = false;
    info.appendChild(el('p', {}, [
      el('strong', { text: `${qs.length} question${qs.length === 1 ? '' : 's'} ready to import. ` }),
      el('span', { class: bad ? 'warn-text' : 'muted', text: bad ? `${bad} have LaTeX issues.` : 'All pass LaTeX validation.' }),
    ]));
    const head = el('tr', {}, ['', 'ID', 'TU/B', 'Subject', 'Type', 'Diff', 'Question', 'LaTeX'].map((h) => el('th', { text: h })));
    const rows = qs.slice(0, 25).map((q, i) => {
      const v = validityOf(q);
      return el('tr', {}, [
        el('td', { text: String(i + 1) }),
        el('td', { text: q.csvId != null ? '#' + q.csvId : 'new' }),
        el('td', { text: q.tub || '—' }),
        el('td', { text: q.subject || '—' }),
        el('td', { text: q.type || '—' }),
        el('td', { text: q.difficulty ?? '—' }),
        el('td', { class: 'q-cell', text: (q.questionText || '').replace(/\s+/g, ' ').slice(0, 80) }),
        el('td', {}, [v.ok ? el('span', { class: 'ok-text', text: '✓' }) : el('span', { class: 'bad-text', text: '✕', title: v.errors[0] })]),
      ]);
    });
    previewHost.appendChild(el('table', { class: 'qtable' }, [el('thead', {}, [head]), el('tbody', {}, rows)]));
    if (qs.length > 25) previewHost.appendChild(el('p', { class: 'muted sm', text: `…and ${qs.length - 25} more.` }));
  };

  fileInp.addEventListener('change', async () => {
    const f = fileInp.files[0];
    if (!f) return;
    try { parsed = csvToQuestions(await f.text()); }
    catch (e) { parsed = { questions: [], missing: ['(could not parse file: ' + e.message + ')'] }; }
    renderPreview();
  });

  importBtn.addEventListener('click', async () => {
    let list = parsed.questions;
    if (skipBad.checked) list = list.filter((q) => validityOf(q).ok);
    if (!list.length) { toast('Nothing to import (all rows were skipped).', 'error'); return; }
    const owner = users.find((u) => u.uid === assignSel.value) || pickDefault();
    if (!owner) { toast('Pick an account to assign to.', 'error'); return; }
    if (!(await confirmDialog(`Import ${list.length} questions and assign them to ${owner.email}? They will enter the review queue.`, { confirmText: 'Import' }))) return;
    importBtn.disabled = true;
    try {
      const n = await S().bulkImport(list, owner);
      toast(`Imported ${n} questions into the review queue.`, 'success');
      fileInp.value = ''; parsed = { questions: [], missing: ['(choose a file)'] }; renderPreview();
    } catch (e) { toast('Import failed: ' + e.message, 'error'); }
    importBtn.disabled = false;
  });

  host.appendChild(el('div', { class: 'card' }, [
    el('p', { class: 'muted', text: 'Upload a spreadsheet (CSV) using the same columns as the Master Sheet (TU/B, Subject, Type, Subcat, Question Text, IF SA - Answer Line, W, X, Y, Z, IF MC - Answer, Difficulty, Status, ID, Source, Writer Initials). Imported questions enter at “in review” and are assigned to the account below.' }),
    el('div', { class: 'grid-3' }, [
      labeled('CSV file', fileInp),
      labeled('Assign all to (“main” account)', assignSel),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Options' }), el('label', { class: 'check-row' }, [skipBad, el('span', { text: 'Skip rows with LaTeX errors' })])]),
    ]),
    info, previewHost,
    el('div', { class: 'row-end', style: 'margin-top:14px' }, [importBtn]),
  ]));
}

function adminBackups(host) {
  clear(host);
  const listHost = el('div', { class: 'table-host' });
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const sizeText = (s) => plural(s.count, 'question') + (s.draftCount != null ? ` · ${plural(s.draftCount, 'round')}` : ' (no rounds)');
  const stamp = (at) => new Date(at).toISOString().slice(0, 19).replace(/:/g, '-');

  // Restore = upsert: saved questions and rounds overwrite the current ones with
  // the same ID (or come back if deleted); anything newer is left alone.
  const restore = async (snap, when) => {
    const { questions, drafts } = snap;
    const what = drafts.length ? `${plural(questions.length, 'question')} and ${plural(drafts.length, 'round')}` : plural(questions.length, 'question');
    const msg = `Restore ${what} from ${when}? Existing questions${drafts.length ? ' and rounds' : ''} with the same ID will be overwritten. Anything created since is kept.`
      + (drafts.length ? '' : ' This backup has no rounds, so rounds are left as they are.');
    if (!(await confirmDialog(msg, { confirmText: 'Restore', danger: true }))) return;
    try {
      if (questions.length) await S().bulkUpsert(questions);
      if (drafts.length) await S().restoreCompileDrafts(drafts);
      toast('Backup restored.', 'success');
    } catch (e) { console.error('restore', e); toast(explainError(e), 'error'); }
  };

  const refresh = () => {
    const snaps = Backup.listSnapshots();
    clear(listHost);
    if (!snaps.length) { listHost.appendChild(emptyState('No backups yet. One is taken automatically every few minutes.')); return; }
    const body = el('tbody', {}, snaps.map((s) => el('tr', {}, [
      el('td', { text: fmtDate(s.at) }),
      el('td', { text: sizeText(s) }),
      el('td', {}, [
        el('button', { class: 'btn ghost xs', text: '⬇ Download', onclick: async () => { const snap = await Backup.getSnapshotData(s.at); if (snap) Backup.downloadJson(Backup.toBackupFile(snap), `sbq-backup-${stamp(s.at)}.json`); } }),
        el('button', { class: 'btn ghost xs', text: '↺ Restore', style: 'margin-left:6px', onclick: async () => {
          const snap = await Backup.getSnapshotData(s.at);
          if (snap) await restore(snap, fmtDate(s.at));
        } }),
      ]),
    ])));
    listHost.appendChild(el('table', { class: 'qtable' }, [el('thead', {}, [el('tr', {}, ['When', 'Size', 'Actions'].map((h) => el('th', { text: h })))]), body]));
  };

  const onBackup = () => refresh();
  document.addEventListener('sbq-backup', onBackup);
  // stop listening when leaving the view
  app.unsub = () => document.removeEventListener('sbq-backup', onBackup);

  const fileInp = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
  fileInp.addEventListener('change', async () => {
    const f = fileInp.files[0];
    fileInp.value = '';
    if (!f) return;
    let snap;
    try { snap = Backup.parseBackup(JSON.parse(await f.text())); }
    catch (e) { toast(e instanceof SyntaxError ? 'That file is not valid JSON.' : e.message, 'error'); return; }
    await restore(snap, snap.at ? `${fmtDate(snap.at)} (${f.name})` : f.name);
  });

  host.appendChild(el('div', { class: 'card' }, [
    el('p', { class: 'muted', text: `Questions and compiled rounds are automatically snapshotted to this browser every ${CONFIG.backup.intervalMinutes} minutes (keeping the last ${CONFIG.backup.keep}). Download a snapshot to keep an off-device copy, or restore one (from this list or a downloaded file) if something goes wrong.` }),
    el('div', { class: 'row-end gap', style: 'margin-bottom:14px' }, [
      el('button', { class: 'btn ghost', text: '⬇ Download all current', onclick: () => Backup.downloadJson(Backup.toBackupFile({ questions: app.allQuestions, drafts: app.allDrafts }), `sbq-backup-${stamp(Date.now())}.json`) }),
      el('button', { class: 'btn ghost', text: '⬆ Restore from file…', onclick: () => fileInp.click() }),
      el('button', { class: 'btn primary', text: '＋ Back up now', onclick: async () => { await Backup.snapshotNow({ force: true }); refresh(); toast('Backup created.', 'success'); } }),
      fileInp,
    ]),
    listHost,
  ]));
  refresh();
}
