// Export order for a compiled round.
//   'shuffle' — random interleave of subjects (the original behaviour)
//   'fixed'   — the same subject rotation for every round (FIXED_ROTATION)
//   'listed'  — builder order: every pair of one subject, then the next
import { ROUND_COMPOSITION } from './taxonomy.js';

export const EXPORT_ORDERS = [
  { value: 'shuffle', label: 'Shuffled' },
  { value: 'fixed', label: 'Fixed rotation' },
  { value: 'listed', label: 'As listed' },
];

// A draft's export order. Drafts saved before `exportOrder` existed only have
// the `shuffle` flag: on → shuffled, off → as listed.
export function exportOrderOf(d) {
  if (d && EXPORT_ORDERS.some((o) => o.value === d.exportOrder)) return d.exportOrder;
  return d && d.shuffle === false ? 'listed' : 'shuffle';
}

// The agreed order for the standard 23-pair round: the taxonomy order lightly
// reshuffled in each cycle, Energy at 4, 12 and 20, and no subject twice in a row.
const B = 'Biology', C = 'Chemistry', ES = 'Earth and Space', M = 'Math', P = 'Physics', EN = 'Energy';
export const FIXED_ROTATION = [
  B, C, ES, EN, M, P,   // 1–6
  C, B, M, ES, P, EN,   // 7–12
  B, ES, C, P, M,       // 13–17
  C, B, EN, P, ES, M,   // 18–23
];

const countBy = (subjects) => {
  const m = new Map();
  for (const s of subjects) m.set(s, (m.get(s) || 0) + 1);
  return m;
};

const fitsRotation = (slots) => {
  const want = countBy(FIXED_ROTATION);
  const have = countBy(slots.map((s) => s.subject));
  return want.size === have.size && [...want].every(([k, n]) => have.get(k) === n);
};

// For a non-standard composition: spread each subject evenly across the round
// (pair k of n is due at (k + ½) / n), taking the earliest-due subject each time
// but never the same subject twice in a row when another is left. Ties go to
// taxonomy order, so the result is the same every time.
function spreadEvenly(slots) {
  const rank = (s) => {
    const i = ROUND_COMPOSITION.findIndex((c) => c.subject === s);
    return i < 0 ? ROUND_COMPOSITION.length : i;
  };
  const queues = new Map();
  for (const s of slots) {
    if (!queues.has(s.subject)) queues.set(s.subject, []);
    queues.get(s.subject).push(s);
  }
  const subjects = [...queues.keys()].sort((a, b) => rank(a) - rank(b));
  const total = new Map(subjects.map((s) => [s, queues.get(s).length]));
  const taken = new Map(subjects.map((s) => [s, 0]));
  const due = (s) => (taken.get(s) + 0.5) / total.get(s);
  const out = [];
  let prev = null;
  while (out.length < slots.length) {
    const left = subjects.filter((s) => taken.get(s) < total.get(s));
    const pool = left.length > 1 ? left.filter((s) => s !== prev) : left;
    const next = pool.reduce((best, s) => (due(s) < due(best) ? s : best));
    out.push(queues.get(next)[taken.get(next)]);
    taken.set(next, taken.get(next) + 1);
    prev = next;
  }
  return out;
}

// Order every slot of a round (complete or not) by the fixed rotation; within a
// subject, pairs keep their slot order (#1, #2, …). Callers drop incomplete
// pairs afterwards, so a missing pair leaves the others where they were.
export function fixedOrder(slots) {
  if (!fitsRotation(slots)) return spreadEvenly(slots);
  const queues = new Map();
  for (const s of slots) {
    if (!queues.has(s.subject)) queues.set(s.subject, []);
    queues.get(s.subject).push(s);
  }
  return FIXED_ROTATION.map((subject) => queues.get(subject).shift());
}
