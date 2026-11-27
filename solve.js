// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly
// makefun-diff 1.0.0's patch of { old, new } as one JSON string, but faster.
//
// Same rule as the reference (vendor/makefun-diff/index.js, Myers with
// make.fun's tie-break: deletion wins ties, no edge pruning, snakes followed
// as far as they go), re-implemented for speed:
//  - lines are interned to integer ids once (one Map per call), so every
//    comparison in the search is an int compare, never a string compare;
//  - the search stores only the furthest x per (d, k) in sentinel-padded
//    Int32Array rows (no path objects, no allocation per step), then
//    backtracks to the exact first path the reference finds (same d order,
//    same k order, same tie-break), rebuilding the same runs;
//  - a one-sided middle (one text's middle empty) is answered without any
//    search: every line is deleted or inserted;
//  - the patch rendering is the reference's own code, unchanged.
//
// Pure: no clock, no randomness, no locale, nothing kept between calls.

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
/** No path on a diagonal: larger than any line count, so it fails both candidate tests. */
const BIG = 0x40000000;

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Tokenize + intern: each distinct line gets one integer id, shared by both
  // texts, so line equality is an int compare. Lines keep their "\n" (the
  // last one without, when the text does not end in one), exactly as the
  // reference's tokenize cuts them.
  const intern = new Map();
  let nextId = 0;
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  let start = 0;
  for (;;) {
    const i = oldText.indexOf('\n', start);
    if (i === -1) {
      if (start < oldText.length) {
        const line = oldText.slice(start);
        aLines.push(line);
        let id = intern.get(line);
        if (id === undefined) { id = nextId++; intern.set(line, id); }
        aIds.push(id);
      }
      break;
    }
    const line = oldText.slice(start, i + 1);
    aLines.push(line);
    let id = intern.get(line);
    if (id === undefined) { id = nextId++; intern.set(line, id); }
    aIds.push(id);
    start = i + 1;
  }
  start = 0;
  for (;;) {
    const i = newText.indexOf('\n', start);
    if (i === -1) {
      if (start < newText.length) {
        const line = newText.slice(start);
        bLines.push(line);
        let id = intern.get(line);
        if (id === undefined) { id = nextId++; intern.set(line, id); }
        bIds.push(id);
      }
      break;
    }
    const line = newText.slice(start, i + 1);
    bLines.push(line);
    let id = intern.get(line);
    if (id === undefined) { id = nextId++; intern.set(line, id); }
    bIds.push(id);
    start = i + 1;
  }

  const nA = aIds.length;
  const nB = bIds.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < nA && prefix < nB && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < nA - prefix && suffix < nB - prefix && aIds[nA - 1 - suffix] === bIds[nB - 1 - suffix]) suffix++;
  const n = nA - prefix - suffix;
  const m = nB - prefix - suffix;
  const po = prefix;
  const nEnd = po + n; // the middle section's end in aIds
  const mEnd = po + m; // the middle section's end in bIds

  // The runs of the edit script, in order (the reference's runs).
  let runs;
  if (n === 0 || m === 0) {
    // One-sided middle: every line is deleted or inserted, no search.
    runs = [];
    if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
    if (n > 0) runs.push({ kind: DELETE, count: n });
    else if (m > 0) runs.push({ kind: INSERT, count: m });
    if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  } else {
    // Myers's greedy search on the middle section, in (x, y) positions:
    // rows[d] is an Int32Array of d + 3, 1-based: entry j (1..d+1) is the
    // furthest old lines consumed on diagonal k = -d + 2(j-1) after its
    // snake; entries 0 and d+2 are BIG (no path there).
    const rows = [];
    let D = 0;
    let kWin = 0;
    let found = false;
    {
      let x0 = 0;
      let y0 = 0;
      while (x0 < n && y0 < m && aIds[po + x0] === bIds[po + y0]) { x0++; y0++; }
      const row0 = new Int32Array(3);
      row0[0] = BIG; row0[1] = x0; row0[2] = BIG;
      rows.push(row0);
      if (x0 === n && y0 === m) found = true;
    }
    for (let d = 1; !found && d <= n + m; d++) {
      const prev = rows[d - 1];
      const row = new Int32Array(d + 3);
      row[0] = BIG; row[d + 2] = BIG;
      let left = prev[0];
      for (let k = -d, j = 1; k <= d; k += 2, j++) {
        const delPrev = left;
        const insPrev = prev[j];
        left = insPrev;
        // Deletion lands at delPrev + 1 (valid while delPrev < n); insertion
        // lands at insPrev (valid while its y, insPrev - (k + 1), is < m).
        // BIG fails both tests, so no path needs a separate check. Deletion
        // wins a tie, so the insertion only takes over when strictly further.
        const delCand = delPrev < n ? delPrev + 1 : -1;
        const insCand = insPrev - k - 1 < m ? insPrev : -1;
        let x = delCand >= insCand ? delCand : insCand;
        if (x < 0) { row[j] = BIG; continue; }
        let ai = po + x;
        let bi = ai - k;
        while (ai < nEnd && bi < mEnd && aIds[ai] === bIds[bi]) { ai++; bi++; }
        x = ai - po;
        row[j] = x;
        if (x === n && ai - k === mEnd) { D = d; kWin = k; found = true; break; }
      }
      rows.push(row);
    }
    if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');

    // Backtrack the first path the search found: at each d the move is the
    // same choice the forward pass made (same tie-break), and the snake is
    // what lies between the move's landing point and the row's x.
    const moves = new Int8Array(D + 1); // moves[d], d >= 1: 0 deletion, 1 insertion
    const snakes = new Int32Array(D + 1); // snakes[d], d >= 0: kept lines after move d
    {
      let k = kWin;
      for (let d = D; d >= 1; d--) {
        const row = rows[d];
        const prev = rows[d - 1];
        const j = ((k + d) >> 1) + 1;
        const x = row[j];
        const delPrev = prev[j - 1];
        const insPrev = prev[j];
        const delCand = delPrev < n ? delPrev + 1 : -1;
        const insCand = insPrev - k - 1 < m ? insPrev : -1;
        let xMid;
        if (delCand >= insCand) { moves[d] = 0; xMid = delCand; k = k - 1; }
        else { moves[d] = 1; xMid = insCand; k = k + 1; }
        snakes[d] = x - xMid;
      }
      snakes[0] = rows[0][1];
    }

    runs = [];
    if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
    if (snakes[0] > 0) runs.push({ kind: KEEP, count: snakes[0] });
    for (let d = 1; d <= D; d++) {
      const kind = moves[d] === 0 ? DELETE : INSERT;
      const last = runs[runs.length - 1];
      if (last !== undefined && last.kind === kind) last.count++;
      else runs.push({ kind, count: 1 });
      if (snakes[d] > 0) runs.push({ kind: KEEP, count: snakes[d] });
    }
    if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  }

  // The patch (the reference's rendering, unchanged).
  const a = aLines;
  const b = bLines;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${nA} new=${nB} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, nA - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}
