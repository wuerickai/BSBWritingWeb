// ────────────────────────────────────────────────────────────────────────────
//  Read a compiled round back from LaTeX.
//  Understands the layout Compile → LaTeX writes (and BSBcompile's
//  question_to_TeX.py, which it mirrors):
//
//    \begin{center} \textbf{TOSS-UP} \end{center}
//    1) Physics\;\;--\;\;\emph{Short Answer}\quad <text>\\ \newline ANSWER: <answer>
//    \begin{center} \textbf{BONUS} \end{center}
//    1) Math\;\;--\;\;\emph{Multiple Choice}\quad <text>\newline \\ W) a\\ X) b\\ Y) c\\ Z) d\\ \newline ANSWER: W) A
//
//  Spacing is matched loosely so hand-edited Overleaf files still parse.
//  Returns question objects shaped like the app's own ({ tub, subject, type,
//  questionText, answerLine, choices, mcAnswer, mcAnswerText }).
// ────────────────────────────────────────────────────────────────────────────

import { SUBJECTS } from './taxonomy.js';
import { allCapsPreservingLatex } from './latex.js';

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

// Drop "% comment" to end of line, keeping escaped "\%".
function stripComments(src) {
  return src.split('\n').map((line) => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '%') return line.slice(0, i);
    }
    return line;
  }).join('\n');
}

// Line breaks / spacing that separate parts of a question, trimmed off the ends of each part.
const SEP = String.raw`(?:\s|\\\\(?:\*?\[[^\]]*\])?|\\newline\b|\\par\b)`;
const TRAIL = new RegExp(SEP + '+$');
const LEAD = new RegExp('^' + SEP + '+');
const trimSep = (s) => s.replace(LEAD, '').replace(TRAIL, '');

const HEADER = /\\begin\{center\}\s*(?:\{\s*)?\\textbf\{\s*(TOSS[\s-]*UP|VISUAL\s+BONUS|BONUS)\s*\}\s*(?:\}\s*)?\\end\{center\}/gi;
// Page furniture between questions (it trails the previous question's block).
const FURNITURE_TAIL = new RegExp(String.raw`(?:\\(?:pagebreak|newpage|clearpage|hrulefill|bigskip|medskip|smallskip)\b|\\section\*?\{[^}]*\}|\\vspace\*?\{[^}]*\}|\\hfill\b|` + SEP.slice(3, -1) + ')+$');

const SUBJECT_ALIASES = {
  'earth & space': 'Earth and Space', 'earth and space science': 'Earth and Space', 'earth science': 'Earth and Space',
  'astronomy': 'Earth and Space', 'mathematics': 'Math', 'bio': 'Biology', 'chem': 'Chemistry',
};
function normSubject(s) {
  const t = s.replace(/\\[;,:! ]/g, ' ').replace(/\s+/g, ' ').trim();
  const hit = SUBJECTS.find((x) => x.toLowerCase() === t.toLowerCase());
  return hit || SUBJECT_ALIASES[t.toLowerCase()] || t;
}

// Parse one "N) Subject -- Type text ... ANSWER: ..." block.
function parseQuestion(raw, tub) {
  const warnings = [];
  let s = trimSep(raw.replace(FURNITURE_TAIL, ''));
  const numM = /^(\d+)\s*[).]\s*/.exec(s);
  const number = numM ? Number(numM[1]) : null;
  if (numM) s = s.slice(numM[0].length);
  // Category-export tag: \textcolor{gray}{\small [#ID · …]} \\
  if (/^\\textcolor\{gray\}\{/.test(s)) s = trimSep(s.slice(closeBrace(s, s.indexOf('{', 11))));

  // Subject, then the "\;\;--\;\;" dash, then \emph{Short Answer|Multiple Choice}.
  let subject = '';
  const typeRe = /\\(?:emph|textit|textbf)\{\s*(Short\s+Answer|Multiple\s+Choice)\s*\}\s*(?:\\quad\b|\\qquad\b|:)?\s*/i;
  const typeM = typeRe.exec(s);
  let type = '';
  if (typeM) {
    type = /short/i.test(typeM[1]) ? 'SA' : 'MC';
    subject = normSubject(s.slice(0, typeM.index).replace(/(?:\\[;,:! ]|\s|-|–|—|\\textendash\b|\\textemdash\b)+$/, ''));
    s = s.slice(typeM.index + typeM[0].length);
  } else {
    warnings.push('No “Short Answer” / “Multiple Choice” label found.');
  }

  // Split off the answer. Prefer the exact "\\ \newline ANSWER:" the exporter writes, then
  // an upper-case "ANSWER:" after a line break, then the last "answer:" of any case — so
  // "ANSWER:" inside question text or an answer line (DO NOT ACCEPT ANSWER: …) is left alone.
  const ansIdx = [
    /\\\\\s*\\newline\s*(ANSWER\s*:)/,
    /(?:\\\\|\\newline\b|\n)\s*(ANSWER\s*:)/,
  ].map((re) => { const m = re.exec(s); return m ? m.index + m[0].length - m[1].length : -1; }).find((i) => i !== -1)
    ?? s.search(/ANSWER\s*:(?![\s\S]*ANSWER\s*:)/i);
  let answer = '';
  if (ansIdx === -1) warnings.push('No “ANSWER:” line found.');
  else { answer = trimSep(s.slice(ansIdx).replace(/^ANSWER\s*:\s*/i, '')); s = s.slice(0, ansIdx); }

  // Multiple-choice options: W) X) Y) Z) in order, each after a line break.
  const choices = { W: '', X: '', Y: '', Z: '' };
  let body = s;
  const findOpt = (letter, from) => {
    const re = new RegExp(String.raw`(?:\\\\|\\newline\b|\n|\\par\b)\s*(?:(?:\\\\|\\newline\b)\s*)*` + letter + String.raw`\)\s*`, 'g');
    re.lastIndex = from;
    const m = re.exec(s);
    return m ? { start: m.index, end: m.index + m[0].length } : null;
  };
  const w = findOpt('W', 0);
  if (w && type !== 'SA') {
    body = s.slice(0, w.start);
    let prev = w;
    const letters = ['W', 'X', 'Y', 'Z'];
    for (let k = 0; k < 4; k++) {
      const next = k < 3 ? findOpt(letters[k + 1], prev.end) : null;
      choices[letters[k]] = trimSep(s.slice(prev.end, next ? next.start : s.length));
      if (k < 3 && !next) { warnings.push(`Missing choice ${letters[k + 1]}).`); break; }
      prev = next;
    }
    if (!type) type = 'MC';
  } else if (!type) type = 'SA';
  if (type === 'MC' && !w) warnings.push('Multiple choice, but no W) X) Y) Z) options found.');

  const q = { tub, subject, type, questionText: trimSep(body), answerLine: '', choices, mcAnswer: '', mcAnswerText: '' };
  if (type === 'MC') {
    const m = /^\(?([WXYZ])\)?(?:\s*[).:]\s*|\s+|$)([\s\S]*)$/.exec(answer);
    if (m) { q.mcAnswer = m[1]; q.mcAnswerText = trimSep(m[2]); }
    else if (answer) warnings.push('MC answer doesn’t start with W/X/Y/Z.');
  } else {
    q.answerLine = answer;
  }
  if (!q.subject) warnings.push('No subject found.');
  if (!q.questionText) warnings.push('Empty question text.');
  return { number, question: q, warnings };
}

// Parse a whole round. Returns { roundNumber, year, pairs: [{ number, tu, b }], warnings: [string] }.
// A pair may be missing its tu or b (reported in warnings).
export function parseRoundTex(src) {
  const text = stripComments(String(src || '').replace(/\r\n?/g, '\n'));
  const rn = /\\(?:newcommand|renewcommand|def)\s*\{?\\roundnumber\}?\s*\{([^}]*)\}/.exec(text);
  const roundNumber = rn ? rn[1].replace(/\\/g, '').trim() : '';
  const yr = /\\textbf\{\s*((?:19|20)\d\d)\b[^}]*Science Bowl/i.exec(text);
  const year = yr ? Number(yr[1]) : null;

  const begin = text.indexOf('\\begin{document}');
  const end = text.lastIndexOf('\\end{document}');
  const body = text.slice(begin === -1 ? 0 : begin + 15, end > begin ? end : text.length);

  const heads = [];
  HEADER.lastIndex = 0;
  let m;
  while ((m = HEADER.exec(body))) {
    const label = m[1].toUpperCase().replace(/\s+/g, ' ');
    heads.push({ tub: /^TOSS/.test(label) ? 'TU' : label === 'VISUAL BONUS' ? 'VB' : 'B', start: m.index, end: m.index + m[0].length });
  }

  const warnings = [];
  const pairs = [];
  let qCount = 0;
  heads.forEach((h, i) => {
    const chunk = body.slice(h.end, i + 1 < heads.length ? heads[i + 1].start : body.length);
    const { number, question, warnings: w } = parseQuestion(chunk, h.tub);
    qCount++;
    const label = `${h.tub === 'TU' ? 'Toss-up' : h.tub === 'VB' ? 'Visual bonus' : 'Bonus'} ${number ?? '?'}`;
    for (const x of w) warnings.push(`${label}: ${x}`);
    const isTu = h.tub === 'TU';
    const last = pairs[pairs.length - 1];
    // A bonus joins the open pair (toss-up with no bonus yet); otherwise it starts its own.
    if (!isTu && last && last.tu && !last.b && (number == null || last.number == null || last.number === number)) {
      last.b = question;
    } else {
      pairs.push({ number, tu: isTu ? question : null, b: isTu ? null : question });
    }
  });
  for (const p of pairs) {
    if (!p.tu) warnings.push(`Pair ${p.number ?? '?'}: bonus has no toss-up before it.`);
    if (!p.b) warnings.push(`Pair ${p.number ?? '?'}: toss-up has no bonus after it.`);
  }
  return { roundNumber, year, pairs, questionCount: qCount, warnings };
}

// ────────────────────────────────────────────────────────────────────────────
//  The other direction: a MoSS packet ({ packet, year, questions[] }, as
//  Compile → JSON writes) back to question objects that the app's round LaTeX
//  builder can print. MoSS text is a LaTeX subset, but the exporter rewrote a
//  few writer macros; those are turned back into LaTeX that compiles:
//    text-mode H_{2}SO_{4} / Fe^{3+}  → \ce{H2SO4} / \ce{Fe^3+}
//    \textbf{[pruh-NUN]}             → \pron{pruh-NUN}
//    (read: …)                       → \readas{…}
//    → / ⇌                           → \ce{->} / \ce{<=>}
//    NaCl in an answer line          → \ce{NaCl} (answers print in ALL CAPS otherwise)
//  so converting the LaTeX back to JSON gives the same JSON again. A bare
//  % & # (not valid LaTeX) is escaped. What MoSS never stored (subcategory, Visual Bonus,
//  \emph styling, a custom MC answer wording) can't come back.
// ────────────────────────────────────────────────────────────────────────────

const MOSS_SUBJECT = {
  BIOLOGY: 'Biology', CHEMISTRY: 'Chemistry', EARTH_SPACE: 'Earth and Space', EARTH_AND_SPACE: 'Earth and Space',
  ENERGY: 'Energy', MATH: 'Math', MATHEMATICS: 'Math', PHYSICS: 'Physics',
};
function subjectFromCategory(cat) {
  const key = String(cat || '').toUpperCase().replace(/\W+/g, '_');
  if (MOSS_SUBJECT[key]) return MOSS_SUBJECT[key];
  return key.toLowerCase().split('_').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

// Text-mode pieces only (outside $…$, $$…$$, \(…\), \[…\]); math is copied as-is.
function mapTextMode(src, fn) {
  let out = '';
  let buf = '';
  let i = 0;
  const flush = () => { out += fn(buf); buf = ''; };
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    let close = null;
    if (two === '$$') close = '$$';
    else if (c === '$') close = '$';
    else if (two === '\\(') close = '\\)';
    else if (two === '\\[') close = '\\]';
    else if (c === '\\') { buf += src.slice(i, i + 2); i += 2; continue; }
    if (close) {
      const open = close === '$' ? 1 : 2;
      let j = i + open;
      while (j < src.length && src.slice(j, j + close.length) !== close) j += src[j] === '\\' ? 2 : 1;
      flush();
      out += src.slice(i, Math.min(src.length, j + close.length));
      i = j + close.length;
      continue;
    }
    buf += c; i++;
  }
  flush();
  return out;
}

// A formula the exporter flattened, e.g. 2H_{2}O, (NH_{4})_{2}SO_{4}, SO_{4}^{2-} (not inside a \command name).
const CHEM_RUN = /(?<!\\[A-Za-z]*)[A-Za-z0-9()[\]]*(?:_\{\d+\}|\^\{\d*[+-]\})(?:[A-Za-z0-9()[\]]|_\{\d+\}|\^\{\d*[+-]\})*/g;
// A bare word made of element symbols with a lower-case letter, e.g. NaCl, Fe, (CH3)2Hg.
const FORMULA_WORD = /(?<![\\\w{^_])[A-Za-z0-9()]+(?![\w}])/g;
const isFormula = (w) => /[a-z]/.test(w) && /^(?:[A-Z][a-z]?|\d+|[()])+$/.test(w);
// answer: the text is an answer line, which the LaTeX export prints in ALL CAPS except
// inside \ce{…}; formula words are wrapped so NaCl doesn't come back as NACL.
function mossTextToTex(s, { answer = false } = {}) {
  if (!s) return '';
  return mapTextMode(String(s), (t) => {
    t = t
      .replace(/\\textbf\{\[([^\]{}]*)\]\}/g, '\\pron{$1}')
      .replace(/\(read: ([^()]*)\)/g, '\\readas{$1}')
      .replace(CHEM_RUN, (run) => '\\ce{' + run.replace(/_\{(\d+)\}/g, '$1').replace(/\^\{(\d*[+-])\}/g, '^$1') + '}')
      // The exporter writes \ce arrows as → / ⇌; \ce{->} / \ce{<=>} export back to exactly those.
      .replace(/⇌/g, '\\ce{<=>}').replace(/→/g, '\\ce{->}');
    if (answer) t = t.replace(FORMULA_WORD, (w) => (isFormula(w) ? '\\ce{' + w + '}' : w));
    return t.replace(/(?<!\\)[%&#]/g, '\\$&');
  });
}

// Returns { packet, roundNumber, year, pairs: [{ number, tu, b }], questionCount, warnings }.
export function mossToRound(data) {
  const warnings = [];
  const list = Array.isArray(data) ? data : data?.questions;
  if (!Array.isArray(list)) throw new Error('Not a MoSS packet: expected { "questions": [ … ] }.');
  const packet = Array.isArray(data) ? '' : String(data.packet ?? '');
  const rn = /^\s*round\s+(.+?)\s*$/i.exec(packet);
  const byPair = new Map();
  list.forEach((m, i) => {
    const label = `Question ${m?.id ?? i + 1}`;
    if (!m || typeof m !== 'object') { warnings.push(`${label}: not an object, skipped.`); return; }
    const mc = String(m.question_style || '').toUpperCase().startsWith('MULTIPLE');
    const isTu = String(m.question_type || '').toUpperCase().replace(/\W/g, '') === 'TOSSUP';
    const opts = Array.isArray(m.options) ? m.options : [];
    const q = {
      tub: isTu ? 'TU' : 'B',
      subject: subjectFromCategory(m.category),
      type: mc ? 'MC' : 'SA',
      questionText: mossTextToTex(m.question_text),
      answerLine: '', choices: { W: '', X: '', Y: '', Z: '' }, mcAnswer: '', mcAnswerText: '',
    };
    if (mc) {
      ['W', 'X', 'Y', 'Z'].forEach((L, k) => { q.choices[L] = mossTextToTex(opts[k] ?? ''); });
      if (opts.length !== 4) warnings.push(`${label}: multiple choice with ${opts.length} options (expected 4).`);
      const ans = String(m.correct_answer || '').trim().toUpperCase();
      if (/^[WXYZ]$/.test(ans)) {
        q.mcAnswer = ans;
        // The LaTeX answer line repeats the choice in ALL CAPS; keep formulas (NaCl) as written.
        q.mcAnswerText = allCapsPreservingLatex(mossTextToTex(opts['WXYZ'.indexOf(ans)] ?? '', { answer: true }));
      }
      else warnings.push(`${label}: correct_answer “${m.correct_answer ?? ''}” isn’t W, X, Y or Z.`);
    } else {
      q.answerLine = mossTextToTex(m.correct_answer, { answer: true });
    }
    if (!m.category) warnings.push(`${label}: no category.`);
    const key = m.pair_id ?? `#${i}`;
    if (!byPair.has(key)) byPair.set(key, { number: null, tu: null, b: null });
    const pair = byPair.get(key);
    const slot = isTu ? 'tu' : 'b';
    if (pair[slot]) warnings.push(`Pair ${m.pair_id}: more than one ${isTu ? 'toss-up' : 'bonus'}; the extra one is skipped.`);
    else pair[slot] = q;
  });
  const pairs = [...byPair.values()];
  pairs.forEach((p, i) => {
    p.number = i + 1;
    if (!p.tu) warnings.push(`Pair ${i + 1}: bonus has no toss-up — left out of the LaTeX.`);
    if (!p.b) warnings.push(`Pair ${i + 1}: toss-up has no bonus — left out of the LaTeX.`);
  });
  return {
    packet, roundNumber: rn ? rn[1] : '', year: Number(data?.year) || null,
    pairs, questionCount: list.length, warnings,
  };
}
