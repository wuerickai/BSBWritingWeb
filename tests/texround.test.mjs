// Run with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRoundTex, mossToRound } from '../js/texround.js';
import { readZip, makeZip } from '../js/zip.js';

// The layout Compile → LaTeX writes (see buildRoundTex / questionToTex in app.js).
const ROUND = String.raw`\newcommand{\roundnumber}{7}%\def\draftmode{1}
%\newcommand{\timewarning}{9:00}
% INSERT ROUND NUMBER ABOVE

\documentclass[12pt]{article}
\newcommand{\pron}[1]{\textit{\textbf{[#1]}}}
\begin{document}
\begin{center}
  \begin{huge}
    {\fontfamily{lmss}\selectfont
      \textbf{2026 Berkeley Science Bowl}
      \vspace{10pt} \par Round \roundnumber
    }
  \end{huge}
\end{center}
\pagebreak

\begin{center} \textbf{TOSS-UP} \end{center}

1) Physics\;\;--\;\;\emph{Short Answer}\quad What is the SI unit of force, equal to 1 kg m/s$^2$ (50\% off)?\\ \newline ANSWER: NEWTON (ACCEPT: N)

\begin{center} \textbf{BONUS} \end{center}

1) Chemistry\;\;--\;\;\emph{Multiple Choice}\quad Which of the following is a noble gas?\newline \\ W) \ce{H2}\\ X) Neon\\ Y) $\mathrm{O_2}$\\ Z) Sodium\\ \newline ANSWER: X) NEON

\hrulefill

\begin{center} \textbf{TOSS-UP} \end{center}

2) Earth and Space\;\;--\;\;\emph{Multiple Choice}\quad Which planet is largest?\newline \\ W) Mars\\ X) Venus\\ Y) Jupiter\\ Z) Earth\\ \newline ANSWER: Y) JUPITER

\begin{center} \textbf{VISUAL BONUS} \end{center}

2) Biology\;\;--\;\;\emph{Short Answer}\quad Identify the organelle \pron{MY-toe-KON-dree-uh} in the image.\\ \newline ANSWER: MITOCHONDRION

\pagebreak

\end{document}
`;

test('parses a compiled round: round number, year, pairs and fields', () => {
  const r = parseRoundTex(ROUND);
  assert.equal(r.roundNumber, '7');
  assert.equal(r.year, 2026);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.questionCount, 4);
  assert.equal(r.pairs.length, 2);

  const [p1, p2] = r.pairs;
  assert.equal(p1.number, 1);
  assert.deepEqual(p1.tu, {
    tub: 'TU', subject: 'Physics', type: 'SA',
    questionText: 'What is the SI unit of force, equal to 1 kg m/s$^2$ (50\\% off)?',
    answerLine: 'NEWTON (ACCEPT: N)',
    choices: { W: '', X: '', Y: '', Z: '' }, mcAnswer: '', mcAnswerText: '',
  });
  assert.equal(p1.b.tub, 'B');
  assert.equal(p1.b.subject, 'Chemistry');
  assert.equal(p1.b.type, 'MC');
  assert.equal(p1.b.questionText, 'Which of the following is a noble gas?');
  assert.deepEqual(p1.b.choices, { W: '\\ce{H2}', X: 'Neon', Y: '$\\mathrm{O_2}$', Z: 'Sodium' });
  assert.equal(p1.b.mcAnswer, 'X');
  assert.equal(p1.b.mcAnswerText, 'NEON');

  assert.equal(p2.tu.subject, 'Earth and Space');
  assert.equal(p2.tu.mcAnswer, 'Y');
  assert.equal(p2.tu.choices.Z, 'Earth');
  assert.equal(p2.b.tub, 'VB');
  assert.equal(p2.b.answerLine, 'MITOCHONDRION');
  assert.match(p2.b.questionText, /\\pron\{MY-toe-KON-dree-uh\} in the image\.$/);
});

test('a body-only round (no preamble) and loose spacing still parse', () => {
  const body = String.raw`\begin{center}\textbf{Toss-up}\end{center}
3)   Math \; -- \; \emph{Short Answer} \quad What is $2+2$? \\
\newline
ANSWER:   4
\begin{center} \textbf{BONUS} \end{center}
3) Energy\;\;--\;\;\emph{Short Answer}\quad Name a renewable source.\\ \newline ANSWER: SOLAR`;
  const r = parseRoundTex(body);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.roundNumber, '');
  assert.equal(r.pairs.length, 1);
  assert.equal(r.pairs[0].tu.subject, 'Math');
  assert.equal(r.pairs[0].tu.questionText, 'What is $2+2$?');
  assert.equal(r.pairs[0].tu.answerLine, '4');
  assert.equal(r.pairs[0].b.answerLine, 'SOLAR');
});

test('category-export tags are skipped; unmatched halves are reported', () => {
  const src = String.raw`\begin{center} \textbf{TOSS-UP} \end{center}

1) \textcolor{gray}{\small [\#12 \textperiodcentered{} Optics \textperiodcentered{} Difficulty 2]} \\ Physics\;\;--\;\;\emph{Short Answer}\quad Q?\\ \newline ANSWER: A

\begin{center} \textbf{TOSS-UP} \end{center}

2) Physics\;\;--\;\;\emph{Short Answer}\quad R?\\ \newline ANSWER: B`;
  const r = parseRoundTex(src);
  assert.equal(r.pairs.length, 2);
  assert.equal(r.pairs[0].tu.subject, 'Physics');
  assert.equal(r.pairs[0].tu.questionText, 'Q?');
  assert.equal(r.warnings.filter((w) => /no bonus/.test(w)).length, 2);
});

test('a file with no questions gives no pairs', () => {
  const r = parseRoundTex('\\documentclass{article}\\begin{document}Hello\\end{document}');
  assert.equal(r.pairs.length, 0);
  assert.equal(r.questionCount, 0);
});

test('"ANSWER:" inside a question or answer line, and \\bigskip in text, are kept', () => {
  const src = String.raw`\begin{center} \textbf{TOSS-UP} \end{center}

1) Physics\;\;--\;\;\emph{Short Answer}\quad \bigskip spaced. The ANSWER: field is tricky.\\ \newline ANSWER: X (DO NOT ACCEPT ANSWER: Y)

\begin{center} \textbf{BONUS} \end{center}

1) Physics\;\;--\;\;\emph{Multiple Choice}\quad Give your answer: in joules.\newline \\ W) \bigskip a\\ X) any ANSWER: b\\ Y) c\\ Z) d\\ \newline ANSWER: X) ANY ANSWER: B

\bigskip
\hrulefill`;
  const r = parseRoundTex(src);
  assert.deepEqual(r.warnings, []);
  const { tu, b } = r.pairs[0];
  assert.equal(tu.questionText, '\\bigskip spaced. The ANSWER: field is tricky.');
  assert.equal(tu.answerLine, 'X (DO NOT ACCEPT ANSWER: Y)');
  assert.equal(b.questionText, 'Give your answer: in joules.');
  assert.deepEqual(b.choices, { W: '\\bigskip a', X: 'any ANSWER: b', Y: 'c', Z: 'd' });
  assert.equal(b.mcAnswer, 'X');
  assert.equal(b.mcAnswerText, 'ANY ANSWER: B');
});

// Shaped like Compile → JSON output.
const PACKET = {
  packet: 'Round 7', year: 2026,
  questions: [
    { id: 1, pair_id: 1, question_type: 'TOSSUP', question_style: 'SHORT_ANSWER', category: 'CHEMISTRY',
      question_text: 'Name (NH_{4})_{2}SO_{4}, made from SO_{4}^{2-} and Fe^{3+}. A → B ⇌ C; 5\\% of $x_{1}^{2}$ & more #1 \\textbf{[hel-i-case]} (read: D-N-A)',
      options: [], correct_answer: 'SODIUM CHLORIDE NaCl', source: 'S' },
    { id: 2, pair_id: 1, question_type: 'BONUS', question_style: 'MULTIPLE_CHOICE', category: 'EARTH_SPACE',
      question_text: 'Which is a salt?', options: ['H_{2}O', 'NaCl', '$\\mathrm{O_2}$', 'Neon'], correct_answer: 'X', source: 'S' },
    { id: 3, pair_id: 2, question_type: 'TOSSUP', question_style: 'SHORT_ANSWER', category: 'MATH',
      question_text: 'Unpaired', options: [], correct_answer: '4', source: 'S' },
  ],
};

test('MoSS JSON → question objects restores LaTeX the exporter flattened', () => {
  const r = mossToRound(PACKET);
  assert.equal(r.roundNumber, '7');
  assert.equal(r.year, 2026);
  assert.equal(r.pairs.length, 2);
  const { tu, b } = r.pairs[0];
  assert.equal(tu.tub, 'TU');
  assert.equal(tu.subject, 'Chemistry');
  assert.equal(tu.type, 'SA');
  assert.equal(tu.questionText, 'Name \\ce{(NH4)2SO4}, made from \\ce{SO4^2-} and \\ce{Fe^3+}. A \\ce{->} B \\ce{<=>} C; 5\\% of $x_{1}^{2}$ \\& more \\#1 \\pron{hel-i-case} \\readas{D-N-A}');
  assert.equal(tu.answerLine, 'SODIUM CHLORIDE \\ce{NaCl}');
  assert.equal(b.tub, 'B');
  assert.equal(b.subject, 'Earth and Space');
  assert.equal(b.type, 'MC');
  assert.deepEqual(b.choices, { W: '\\ce{H2O}', X: 'NaCl', Y: '$\\mathrm{O_2}$', Z: 'Neon' });
  assert.equal(b.mcAnswer, 'X');
  assert.equal(b.mcAnswerText, '\\ce{NaCl}');
  assert.equal(r.pairs[1].b, null);
  assert.deepEqual(r.warnings, ['Pair 2: toss-up has no bonus — left out of the LaTeX.']);
});

test('MoSS JSON problems are reported, not guessed', () => {
  assert.throws(() => mossToRound({ packet: 'x' }), /Not a MoSS packet/);
  const r = mossToRound({ questions: [
    { pair_id: 1, question_type: 'TOSSUP', question_style: 'MULTIPLE_CHOICE', category: 'PHYSICS', question_text: 'Q', options: ['a', 'b', 'c'], correct_answer: 'Q' },
    { pair_id: 1, question_type: 'BONUS', question_style: 'SHORT_ANSWER', category: 'ASTRONOMY', question_text: 'Q', options: [], correct_answer: 'A' },
  ] });
  assert.equal(r.roundNumber, '');
  assert.equal(r.pairs[0].b.subject, 'Astronomy');
  assert.deepEqual(r.warnings, [
    'Question 1: multiple choice with 3 options (expected 4).',
    'Question 1: correct_answer “Q” isn’t W, X, Y or Z.',
  ]);
});

test('makeZip output reads back with readZip', async () => {
  const blob = makeZip([{ path: 'out/round-1.json', text: '{"a":1}' }, { path: 'out/sub/r2.json', text: 'é' }]);
  const files = await readZip(await blob.arrayBuffer());
  assert.deepEqual(files.map((f) => f.path), ['out/round-1.json', 'out/sub/r2.json']);
  assert.equal(new TextDecoder().decode(files[1].bytes), 'é');
});

test('readZip inflates a deflated archive made by the zip tool', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'texround-'));
  mkdirSync(join(dir, 'proj', 'rounds'), { recursive: true });
  writeFileSync(join(dir, 'proj', 'rounds', 'round7.tex'), ROUND);
  try { execFileSync('zip', ['-qr', '-9', 'p.zip', 'proj'], { cwd: dir }); }
  catch { t.skip('zip tool not available'); return; }
  const files = await readZip(readFileSync(join(dir, 'p.zip')));
  const tex = files.find((f) => f.path === 'proj/rounds/round7.tex');
  assert.ok(tex);
  assert.equal(new TextDecoder().decode(tex.bytes), ROUND);
});
