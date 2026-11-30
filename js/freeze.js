// ────────────────────────────────────────────────────────────────────────────
//  Frozen rounds. An admin can freeze a round draft (Compile); until an admin
//  unfreezes it, nobody — admins included — can change the round itself
//  (its slots, composition, name, round number or export options, or delete
//  it), nor edit, review, archive or (un)finalize any question placed in it.
//
//  guardStore() wraps the backend so every such write is refused in one place,
//  whichever screen it comes from. Freezing/unfreezing itself, comments,
//  reordering the draft tabs and backup restores are not blocked.
// ────────────────────────────────────────────────────────────────────────────

export const isFrozen = (d) => !!(d && d.frozen === true);

// The frozen draft that holds question `qid`, or null.
export function frozenDraftHolding(drafts, qid) {
  if (!qid) return null;
  for (const d of drafts || []) {
    if (!isFrozen(d)) continue;
    if ((d.slots || []).some((s) => s && (s.tu === qid || s.b === qid))) return d;
  }
  return null;
}

export const draftLabel = (d) => '“' + ((d && d.name) || 'Untitled draft') + '”';

export function frozenQuestionMessage(d) {
  return `This question is in frozen round ${draftLabel(d)} — an admin must unfreeze the round before it can be changed.`;
}
export function frozenDraftMessage(d) {
  return `Round ${draftLabel(d)} is frozen — an admin must unfreeze it before it can be changed.`;
}

export class FrozenError extends Error {
  constructor(message) { super(message); this.name = 'FrozenError'; this.code = 'frozen'; }
}

// Store methods whose first argument is a question id and that change it.
export const QUESTION_WRITES = [
  'updateDraft', 'adminEdit', 'peerEdit', 'deleteQuestion', 'archiveQuestion',
  'submitForReview', 'requestChanges', 'approveReview', 'finalize', 'unfinalize',
  'addSuggestion', 'resolveSuggestion',
];

// Wrap `store` so writes touching a frozen round are refused with a FrozenError.
// `getDrafts()` returns the current shared round drafts.
export function guardStore(store, getDrafts) {
  const findDraft = (id) => (getDrafts() || []).find((d) => d.id === id) || null;
  const wrap = (name, check) => {
    const fn = store[name];
    if (typeof fn !== 'function') return undefined;
    return async (...args) => {
      const msg = check(...args);
      if (msg) throw new FrozenError(msg);
      return fn.apply(store, args);
    };
  };
  const guards = {};
  for (const name of QUESTION_WRITES) {
    guards[name] = wrap(name, (qid) => {
      const d = frozenDraftHolding(getDrafts(), qid);
      return d ? frozenQuestionMessage(d) : null;
    });
  }
  guards.saveCompileDraft = wrap('saveCompileDraft', (draft) => {
    const d = draft && draft.id ? findDraft(draft.id) : null;
    return isFrozen(d) ? frozenDraftMessage(d) : null;
  });
  guards.deleteCompileDraft = wrap('deleteCompileDraft', (id) => {
    const d = findDraft(id);
    return isFrozen(d) ? frozenDraftMessage(d) : null;
  });
  guards.claimForDraft = wrap('claimForDraft', (qid, draftId) => {
    const d = findDraft(draftId);
    return isFrozen(d) ? frozenDraftMessage(d) : null;
  });
  // Releasing a frozen round's claim would let its question go elsewhere; it's
  // best-effort cleanup, so skip it quietly rather than throw.
  if (typeof store.releaseClaim === 'function') {
    guards.releaseClaim = async (qid, draftId) => (isFrozen(findDraft(draftId)) ? undefined : store.releaseClaim(qid, draftId));
  }
  const out = { ...store };
  for (const [k, fn] of Object.entries(guards)) if (fn) out[k] = fn;
  return out;
}
