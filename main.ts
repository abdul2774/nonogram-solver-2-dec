// Nonogram solver — an original implementation written for this entry.
//
// Method: an exact line solver (dynamic programming over block placements)
// propagates deductions to a fixed point; full probing (try every unknown
// cell both ways, keep what both trials agree on) sharpens the grid; then a
// depth-first search branches on the first unknown cell of the line with the
// fewest unknowns, filled first. Probing runs at the root and at nodes whose
// grid is nearly settled; deeper nodes propagate only, because a full probe
// of a mostly-unknown grid costs more than the search it would save.
//
// The large (60-70) grids are planted random instances where line solving
// leaves ~99% of cells unknown, so propagation and search stall there. For
// those, belief propagation takes over: loopy BP over the grid's factor
// graph (each row/column a factor over its cells, messages computed by a
// soft forward-backward over the factor's valid placements) iterated with
// damping, then decimation — fix the most certain cells, repeat — until a
// small hard core is left. An exact depth-first search seeded with that
// partial assignment completes it. Two decimation aggressiveness levels are
// tried (100 then 50 cells fixed per round): the exact search completes a
// freer partial assignment quickly, while over-fixing can freeze in a wrong
// cell and make the search prove unsatisfiability instead.
//
// If propagation, search, and belief propagation all fail, coordinate
// descent (re-placing whole lines against the other direction's costs) and
// then simulated annealing (deterministic, fixed-seed) polish the best grid
// reached so far.
//
// Speed: propagation is seeded — a trial re-solves only its own row and
// column first, and deductions spread through dirty flags — and every line
// solve reuses preallocated scratch tables, so no tables are allocated on
// the hot path.
//
// Determinism: every limit is a fixed count of work (line solves / search
// nodes / BP iterations / cells fixed), never a wall-clock decision, so two
// runs write byte-identical answers. The program never reads the wall clock.
//
// Time: one 60 s wall budget covers the whole set of ten puzzles. Each
// puzzle gets a fixed work budget scaled by its size, so a hard puzzle can
// never eat the whole run; a puzzle that runs out of budget is still
// answered with its best-so-far grid (unknowns written as '.').

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Status = 'solved' | 'stuck' | 'contradiction';

interface Puzzle {
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

// Does a fully decided line match its clue? Cheap O(L) check used for lines
// that became full through the perpendicular direction.
function lineMatches(cells: Int8Array, clue: number[]): boolean {
  let b = 0;
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      if (b >= clue.length || clue[b] !== run) return false;
      b++;
      run = 0;
    }
  }
  if (run > 0) {
    if (b >= clue.length || clue[b] !== run) return false;
    b++;
  }
  return b === clue.length;
}

// ---------------------------------------------------------------------------
// Solver: exact line solving, propagation, probing, search
// ---------------------------------------------------------------------------

class Solver {
  p: Puzzle;
  // Fixed work budget for this puzzle, counted in line solves. Deterministic.
  budget: number;
  work = 0;
  out = false; // budget exhausted
  nodes = 0;
  nodeCap: number;
  solution: Int8Array | null = null;
  best: Int8Array; // grid with fewest unknowns seen so far
  bestUnknowns: number;
  // Diagnostics only (stderr, never the answer files).
  dbg = { probeUnk: -1, bpUnk: -1, bpSolved: false, cdCost: -1, cdInit: -1, cdSolved: false, saCost: -1, saSolved: false, saStepsUsed: 0 };
  // Scratch reused by every line solve (sized for the longest line).
  private sEmpty: Int32Array;
  private sFilled: Int32Array;
  private sPref: Uint8Array;
  private sSuff: Uint8Array;
  private sCanEmpty: Uint8Array;
  private sFillDelta: Int32Array;
  private sStride: number;
  private rowBuf: Int8Array;
  private rowOut: Int8Array;
  private colBuf: Int8Array;
  private colOut: Int8Array;

  constructor(p: Puzzle, budget: number, nodeCap: number) {
    this.p = p;
    this.budget = budget;
    this.nodeCap = nodeCap;
    this.best = new Int8Array(p.w * p.h);
    this.bestUnknowns = p.w * p.h;
    const maxL = Math.max(p.w, p.h);
    const maxK = Math.floor(maxL / 2) + 1;
    this.sStride = maxL + 1;
    this.sEmpty = new Int32Array(maxL + 1);
    this.sFilled = new Int32Array(maxL + 1);
    this.sPref = new Uint8Array((maxK + 1) * (maxL + 1));
    this.sSuff = new Uint8Array((maxK + 1) * (maxL + 1));
    this.sCanEmpty = new Uint8Array(maxL);
    this.sFillDelta = new Int32Array(maxL + 1);
    this.rowBuf = new Int8Array(p.w);
    this.rowOut = new Int8Array(p.w);
    this.colBuf = new Int8Array(p.h);
    this.colOut = new Int8Array(p.h);
  }

  private noteBest(grid: Int8Array): void {
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
    if (n < this.bestUnknowns) {
      this.bestUnknowns = n;
      this.best.set(grid);
    }
  }

  // Deduce everything one line forces on its own. `cells` holds the line's
  // current values; `out` receives the deduced values. Returns false when no
  // placement of the blocks fits the known cells at all.
  //
  // Two tables say where blocks can go. `pref[j][i]` means the first j
  // blocks fit inside cells[0..i); `suff[j][i]` means blocks j..k-1 fit
  // inside cells[i..L). A cell can be empty when some split of the blocks
  // around it fits both sides; a cell can be filled when some block
  // placement covering it fits both sides. A cell with exactly one option
  // is forced.
  private deduce(cells: Int8Array, clue: number[], out: Int8Array): boolean {
    const L = cells.length;
    const k = clue.length;
    const S = this.sStride;
    const emptyPref = this.sEmpty;
    const filledPref = this.sFilled;
    const pref = this.sPref;
    const suff = this.sSuff;
    const canEmpty = this.sCanEmpty;
    const fillDelta = this.sFillDelta;

    emptyPref[0] = 0;
    filledPref[0] = 0;
    // The tables are reused across calls: clear them whole first, so no
    // boundary cell (pref[j][0], suff[j][L]) keeps a stale value from an
    // earlier line with a different length or clue count.
    pref.fill(0);
    suff.fill(0);
    for (let i = 0; i < L; i++) {
      emptyPref[i + 1] = emptyPref[i] + (cells[i] === EMPTY ? 1 : 0);
      filledPref[i + 1] = filledPref[i] + (cells[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] === 0;
    const noFilled = (a: number, b: number): boolean => filledPref[b] - filledPref[a] === 0;

    // pref[j * S + i]: blocks 0..j-1 fit in cells[0..i).
    for (let i = 0; i <= L; i++) pref[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * S;
      const prev = (j - 1) * S;
      for (let i = 1; i <= L; i++) {
        // Either cell i-1 stays empty and the j blocks already fit before it...
        let ok = cells[i - 1] !== FILLED && pref[base + i - 1] === 1;
        // ...or block j-1 ends exactly at i.
        if (!ok) {
          const s = i - len;
          if (s >= 0 && noEmpty(s, i)) {
            if (j === 1) ok = pref[s] === 1;
            else ok = s >= 1 && cells[s - 1] !== FILLED && pref[prev + s - 1] === 1;
          }
        }
        pref[base + i] = ok ? 1 : 0;
      }
    }
    if (pref[k * S + L] !== 1) return false;

    // suff[j * S + i]: blocks j..k-1 fit in cells[i..L).
    for (let i = 0; i <= L; i++) suff[k * S + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * S;
      const next = (j + 1) * S;
      for (let i = L - 1; i >= 0; i--) {
        // Either cell i stays empty and blocks j.. fit after it...
        let ok = cells[i] !== FILLED && suff[base + i + 1] === 1;
        // ...or block j starts exactly at i.
        if (!ok) {
          const e = i + len;
          if (e <= L && noEmpty(i, e)) {
            if (j === k - 1) ok = suff[k * S + e] === 1;
            else ok = e < L && cells[e] !== FILLED && suff[next + e + 1] === 1;
          }
        }
        suff[base + i] = ok ? 1 : 0;
      }
    }

    // A cell can be empty when the blocks split around it.
    canEmpty.fill(0, 0, L);
    for (let j = 0; j <= k; j++) {
      const pb = j * S;
      const sb = j * S;
      for (let c = 0; c < L; c++) {
        if (pref[pb + c] === 1 && suff[sb + c + 1] === 1) canEmpty[c] = 1;
      }
    }

    // A cell can be filled when some block placement covers it: mark every
    // placement that fits on both sides with a difference array.
    fillDelta.fill(0, 0, L + 1);
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left = j === 0
          ? pref[s] === 1
          : s >= 1 && cells[s - 1] !== FILLED && pref[j * S + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right = j === k - 1
          ? suff[k * S + e] === 1
          : e < L && cells[e] !== FILLED && suff[(j + 1) * S + e + 1] === 1;
        if (!right) continue;
        fillDelta[s]++;
        fillDelta[e]--;
      }
    }

    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillDelta[c];
      const canFill = run > 0;
      const ce = canEmpty[c] === 1;
      if (!canFill && !ce) return false;
      if (cells[c] !== UNKNOWN) {
        out[c] = cells[c];
        continue;
      }
      out[c] = canFill && ce ? UNKNOWN : canFill ? FILLED : EMPTY;
    }
    return true;
  }

  // Line solving to a fixed point. Only lines dirtied since their last
  // solve are revisited; a trial seeds just its own row and column.
  // Returns 'solved' when the grid is full and consistent.
  propagate(grid: Int8Array, seedRow = -1, seedCol = -1): Status {
    const { w: W, h: H, rows, cols } = this.p;
    const rowDirty = new Uint8Array(H);
    const colDirty = new Uint8Array(W);
    if (seedRow < 0) {
      rowDirty.fill(1);
      colDirty.fill(1);
    } else {
      rowDirty[seedRow] = 1;
      colDirty[seedCol] = 1;
    }
    const rowBuf = this.rowBuf;
    const rowOut = this.rowOut;
    const colBuf = this.colBuf;
    const colOut = this.colOut;
    for (;;) {
      let changed = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unk = 0;
        for (let x = 0; x < W; x++) {
          const v = grid[y * W + x];
          rowBuf[x] = v;
          if (v === UNKNOWN) unk++;
        }
        if (unk === 0) {
          if (!lineMatches(rowBuf, rows[y])) return 'contradiction';
          continue;
        }
        if (++this.work > this.budget) {
          this.out = true;
          return 'stuck';
        }
        if (!this.deduce(rowBuf, rows[y], rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (rowOut[x] !== rowBuf[x]) {
            grid[y * W + x] = rowOut[x];
            colDirty[x] = 1;
            changed = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unk = 0;
        for (let y = 0; y < H; y++) {
          const v = grid[y * W + x];
          colBuf[y] = v;
          if (v === UNKNOWN) unk++;
        }
        if (unk === 0) {
          if (!lineMatches(colBuf, cols[x])) return 'contradiction';
          continue;
        }
        if (++this.work > this.budget) {
          this.out = true;
          return 'stuck';
        }
        if (!this.deduce(colBuf, cols[x], colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (colOut[y] !== colBuf[y]) {
            grid[y * W + x] = colOut[y];
            rowDirty[y] = 1;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return 'solved';
  }

  // Full probing: every unknown cell is tried filled and empty (each trial
  // propagated from just that cell's row and column). A value that
  // contradicts is ruled out; cells both trials agree on are set. Repeats
  // until a whole pass moves nothing.
  probe(grid: Int8Array): Status {
    let st = this.propagate(grid);
    if (st !== 'stuck' || this.out) return st;
    const { w: W } = this.p;
    for (;;) {
      let moved = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.out) return 'stuck';
        const y = (cell / W) | 0;
        const x = cell % W;
        const gA = grid.slice();
        gA[cell] = FILLED;
        const sA = this.propagate(gA, y, x);
        if (sA === 'solved') {
          grid.set(gA);
          return 'solved';
        }
        const gB = grid.slice();
        gB[cell] = EMPTY;
        const sB = this.propagate(gB, y, x);
        if (sB === 'solved' && sA === 'contradiction') {
          grid.set(gB);
          return 'solved';
        }
        if (this.out) return 'stuck';
        if (sA === 'contradiction' && sB === 'contradiction') return 'contradiction';
        if (sA === 'contradiction') {
          grid.set(gB);
          moved = true;
        } else if (sB === 'contradiction') {
          grid.set(gA);
          moved = true;
        } else {
          let changed = false;
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) {
              grid[i] = gA[i];
              changed = true;
            }
          }
          if (changed) {
            moved = true;
            const s = this.propagate(grid);
            if (s !== 'stuck') return s;
            if (this.out) return 'stuck';
          }
        }
      }
      if (!moved) break;
    }
    return 'stuck';
  }

  // The unknown cell to branch on: the first unknown cell of the row or
  // column with the fewest unknown cells.
  private pickBranch(grid: Int8Array): number {
    const { w: W, h: H } = this.p;
    let best = -1;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    return best;
  }

  private countUnknown(grid: Int8Array): number {
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
    return n;
  }

  private dfs(grid: Int8Array, depth: number): boolean {
    if (this.out || this.solution) return false;
    if (++this.nodes > this.nodeCap) {
      this.out = true;
      return false;
    }
    // Probe only where it is cheap: at the root, and once the grid is
    // nearly settled. Deeper nodes on a mostly-unknown grid propagate only.
    const st = depth === 0 || this.countUnknown(grid) <= 300
      ? this.probe(grid)
      : this.propagate(grid);
    if (st === 'solved') {
      this.solution = grid.slice();
      return true;
    }
    if (st !== 'stuck' || this.out) return false;
    this.noteBest(grid);
    const cell = this.pickBranch(grid);
    if (cell < 0) return false;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      if (this.dfs(g, depth + 1)) return true;
      if (this.out || this.solution) return false;
    }
    return false;
  }

  solveSeeded(grid: Int8Array): Int8Array | null {
    // Depth-first search from a given partial assignment (e.g. the belief
    // propagation decimation below). Uses this Solver's own work/node
    // budgets; returns the solved grid or null when the budget runs out
    // or the assignment has no completion.
    this.dfs(grid, 0);
    return this.solution;
  }

  solve(): Int8Array {
    const grid = new Int8Array(this.p.w * this.p.h);
    // On the large grids, full probing tries every unknown cell both ways
    // and barely moves a ~99%-unknown grid, burning most of the work
    // budget for nothing; plain line solving to a fixed point is all the
    // exact phase can cheaply do there, and belief propagation takes over
    // after it. Small grids still get the full probe (it solves them).
    const big = this.p.w * this.p.h >= 3000;
    const st = big ? this.propagate(grid) : this.probe(grid);
    if (st === 'solved') return grid;
    this.noteBest(grid);
    this.dbg.probeUnk = this.countUnknown(grid);
    if (!this.out && this.countUnknown(grid) <= 400) {
      this.dfs(grid, 0);
      if (this.solution) return this.solution;
    }
    // Propagation and search stalled on a mostly-unknown grid: belief
    // propagation + decimation, then an exact search seeded with the
    // partial assignment it produces. Two decimation levels are tried:
    // aggressive first (it fixes the most cells), then conservative (a
    // freer assignment, which the search completes quickly and which
    // avoids freezing in a wrong cell). Each attempt gets a fresh Solver
    // with its own work/node budget.
    if (!this.out) {
      for (const fix of [100, 50]) {
        const partial = bpPartial(this.p, fix);
        if (!partial) continue;
        this.dbg.bpUnk = this.countUnknown(partial);
        const attempt = new Solver(this.p, 60_000, 10_000);
        const sol = attempt.solveSeeded(partial);
        if (sol) {
          this.dbg.bpSolved = true;
          return sol;
        }
        this.noteBest(attempt.best);
      }
    }
    // Propagation, search, and belief propagation all failed: try
    // coordinate descent (re-placing whole lines against the other
    // direction's costs), then the annealing local search. Both start from
    // their own row-satisfying grids and are bounded by fixed counts, so
    // neither can eat the run.
    const cdStats = { bestCost: -1, sweepsUsed: 0, initCost: -1 };
    const cdSeed = Number(process.env.NONOGRAM_CD_SEED ?? (seedForPuzzle(this.p) ^ 0x5f3759df));
    const cd = coordinateDescent(this.p, CD_SWEEPS, cdSeed, cdStats);
    this.dbg.cdCost = cdStats.bestCost;
    this.dbg.cdInit = cdStats.initCost;
    this.dbg.cdSolved = cd !== null;
    if (cd) return cd;
    const saStats = { bestCost: -1, stepsUsed: 0 };
    const sa = anneal(this.p, SA_STEPS, seedForPuzzle(this.p), saStats);
    this.dbg.saCost = saStats.bestCost;
    this.dbg.saStepsUsed = saStats.stepsUsed;
    this.dbg.saSolved = sa !== null;
    if (sa) return sa;
    // Nothing solved it: answer the best grid reached so far, unknowns
    // as '.' — still a valid-format answer.
    this.noteBest(grid);
    return this.best;
  }
}

const CD_SWEEPS = Number(process.env.NONOGRAM_CD_SWEEPS ?? 200);

// ---------------------------------------------------------------------------
// Belief propagation + decimation (for the large grids where line solving
// and probing barely move a mostly-unknown grid).
//
// Loopy belief propagation over the grid's factor graph: each row and column
// is a factor over its cells. A factor's message to a cell is the log-odds
// that the cell is filled, computed by a soft forward-backward over the
// factor's valid block placements, weighted by exp(the other direction's
// beliefs). The forward-backward runs in log space (log-sum-exp), so no
// placement weight ever underflows or overflows. Messages iterate with
// damping — the grid graph has many short cycles, so undamped updates run
// away to saturation and point at a wrong, overconfident fixed point.
// After a few iterations the most certain cells are fixed (decimation) and
// the process repeats, until no cell is certain enough or a round cap is
// reached. The result is a partial assignment; an exact search completes it.
//
// All limits are fixed counts, so the phase is deterministic and never reads
// the wall clock. A contradiction (some line has no valid placement under
// the fixed cells) returns null.
// ---------------------------------------------------------------------------

const BP_ITERS = 2;
const BP_DAMP = 0.5;
const BP_THRESHOLD = 3.0;
const BP_MAX_ROUNDS = 60;
const BP_HARD_BIAS = 30;

interface BpScratch {
  logA: Float64Array;
  logB: Float64Array;
  bPref: Float64Array;
  marg: Float64Array;
}

// Soft forward-backward for one line factor, in log space.
// `bias[i]` is the input log-odds that cell i is filled (from the other
// direction). Returns the per-cell fill marginals, or null when no valid
// placement of the blocks has finite weight (contradiction).
function bpLineMessages(bias: Float64Array, clue: number[], sc: BpScratch): Float64Array | null {
  const L = bias.length;
  const k = clue.length;
  const S = L + 1;
  const NEG = -1e100;
  const { logA, logB, bPref, marg } = sc;
  for (let i = 0; i < L; i++) bPref[i + 1] = bPref[i] + bias[i];
  const logaddexp = (a: number, b: number): number => {
    if (a === NEG) return b;
    if (b === NEG) return a;
    const m = a > b ? a : b;
    return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
  };
  logA.fill(NEG, 0, (k + 1) * S);
  logA[0] = 0;
  for (let i = 1; i <= L; i++) logA[i] = logA[i - 1];
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * S;
    const prev = (j - 1) * S;
    for (let i = 1; i <= L; i++) {
      let v = logA[base + i - 1];
      const s = i - len;
      if (s >= 0) {
        const pb = j === 1 ? logA[s] : s >= 1 ? logA[prev + s - 1] : NEG;
        if (pb !== NEG) v = logaddexp(v, pb + (bPref[i] - bPref[s]));
      }
      logA[base + i] = v;
    }
  }
  logB.fill(NEG, 0, (k + 1) * S);
  for (let i = 0; i <= L; i++) logB[k * S + i] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * S;
    const next = (j + 1) * S;
    for (let i = L - 1; i >= 0; i--) {
      let v = logB[base + i + 1];
      const e = i + len;
      if (e <= L) {
        const nb = j === k - 1 ? logB[k * S + e] : e < L ? logB[next + e + 1] : NEG;
        if (nb !== NEG) v = logaddexp(v, (bPref[e] - bPref[i]) + nb);
      }
      logB[base + i] = v;
    }
  }
  if (logA[k * S + L] === NEG || !isFinite(logA[k * S + L])) return null;
  for (let c = 0; c < L; c++) {
    let le = NEG;
    for (let j = 0; j <= k; j++) {
      const a = logA[j * S + c];
      const b = logB[j * S + c + 1];
      if (a !== NEG && b !== NEG) le = logaddexp(le, a + b);
    }
    let lf = NEG;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = Math.max(0, c - len + 1); s <= c && s + len <= L; s++) {
        const e = s + len;
        const ab = j === 0 ? logA[s] : s >= 1 ? logA[j * S + s - 1] : NEG;
        if (ab === NEG) continue;
        const nb = j === k - 1 ? logB[k * S + e] : e < L ? logB[(j + 1) * S + e + 1] : NEG;
        if (nb === NEG) continue;
        lf = logaddexp(lf, ab + (bPref[e] - bPref[s]) + nb);
      }
    }
    const tot = logaddexp(le, lf);
    marg[c] = tot === NEG ? 0.5 : 1 / (1 + Math.exp(le - lf));
  }
  return marg;
}

// Belief propagation + decimation. Returns a partial assignment
// (FILLED/EMPTY/UNKNOWN) or null on contradiction. `fixPerRound` controls
// how aggressively cells are fixed per round.
function bpPartial(p: Puzzle, fixPerRound: number): Int8Array | null {
  const W = p.w;
  const H = p.h;
  const N = W * H;
  const maxL = Math.max(W, H);
  const maxK = Math.floor(maxL / 2) + 1;
  const sc: BpScratch = {
    logA: new Float64Array((maxK + 1) * (maxL + 1)),
    logB: new Float64Array((maxK + 1) * (maxL + 1)),
    bPref: new Float64Array(maxL + 1),
    marg: new Float64Array(maxL),
  };
  const rMsg = new Float64Array(N);
  const cMsg = new Float64Array(N);
  const hard = new Int8Array(N); // -1 forced empty, 0 free, 1 forced filled
  const biasBuf = new Float64Array(maxL);
  const cert = new Float64Array(N);
  const idx: number[] = [];

  const runBP = (): boolean => {
    for (let it = 0; it < BP_ITERS; it++) {
      let maxDelta = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) biasBuf[x] = hard[y * W + x] !== 0 ? hard[y * W + x] * BP_HARD_BIAS : cMsg[y * W + x];
        const marg = bpLineMessages(biasBuf.subarray(0, W), p.rows[y], sc);
        if (!marg) return false;
        for (let x = 0; x < W; x++) {
          const pr = Math.min(0.9999999999, Math.max(1e-10, marg[x]));
          const m = Math.log(pr / (1 - pr));
          const nw = m - (hard[y * W + x] !== 0 ? 0 : cMsg[y * W + x]);
          const old = rMsg[y * W + x];
          const upd = (1 - BP_DAMP) * old + BP_DAMP * nw;
          rMsg[y * W + x] = upd;
          const d = Math.abs(upd - old);
          if (d > maxDelta) maxDelta = d;
        }
      }
      for (let x = 0; x < W; x++) {
        for (let y = 0; y < H; y++) biasBuf[y] = hard[y * W + x] !== 0 ? hard[y * W + x] * BP_HARD_BIAS : rMsg[y * W + x];
        const marg = bpLineMessages(biasBuf.subarray(0, H), p.cols[x], sc);
        if (!marg) return false;
        for (let y = 0; y < H; y++) {
          const pr = Math.min(0.9999999999, Math.max(1e-10, marg[y]));
          const m = Math.log(pr / (1 - pr));
          const nw = m - (hard[y * W + x] !== 0 ? 0 : rMsg[y * W + x]);
          const old = cMsg[y * W + x];
          const upd = (1 - BP_DAMP) * old + BP_DAMP * nw;
          cMsg[y * W + x] = upd;
          const d = Math.abs(upd - old);
          if (d > maxDelta) maxDelta = d;
        }
      }
      if (maxDelta < 0.01) break;
    }
    return true;
  };

  let totalFixed = 0;
  for (let round = 0; round < BP_MAX_ROUNDS; round++) {
    if (!runBP()) return null;
    // Rank unfixed cells by |total belief|, ties by index (deterministic).
    idx.length = 0;
    for (let i = 0; i < N; i++) {
      if (hard[i] === 0) {
        cert[i] = Math.abs(rMsg[i] + cMsg[i]);
        idx.push(i);
      }
    }
    idx.sort((a, b) => (cert[b] - cert[a]) || (a - b));
    let nFixed = 0;
    for (let t = 0; t < Math.min(fixPerRound, idx.length); t++) {
      const i = idx[t];
      if (cert[i] <= BP_THRESHOLD) break;
      hard[i] = rMsg[i] + cMsg[i] > 0 ? 1 : -1;
      nFixed++;
    }
    totalFixed += nFixed;
    if (nFixed === 0) break;
    if (totalFixed >= N) break;
  }
  const out = new Int8Array(N);
  for (let i = 0; i < N; i++) out[i] = hard[i] === 1 ? FILLED : hard[i] === -1 ? EMPTY : UNKNOWN;
  return out;
}

// ---------------------------------------------------------------------------
// Coordinate descent for puzzles where propagation and search stall.
//
// The grid is kept row-satisfying throughout (rows start packed left). One
// move re-places a whole line: for a row, each cell gets a weight equal to
// how much its column's cost changes if that cell were filled instead of
// empty, and a small dynamic program picks the placement of the row's blocks
// minimising the summed weights — the best single-line move against a
// linearised total cost. Rows and columns take turns; stalls are broken by
// perturbing the best grid seen. Fixed sweep count, fixed-seed noise: two
// runs write identical bytes.
// ---------------------------------------------------------------------------

// The placement of `clue`'s blocks in a line of length L minimising the sum
// of `w` over its filled cells. `dp` and `pref` are scratch, sized
// (maxK+1)*(maxL+1) and maxL+1. Writes 0/1 into `out`.
function bestPlacement(clue: number[], w: Int32Array, L: number, out: Int32Array, dp: Int32Array, pref: Int32Array): void {
  const k = clue.length;
  const S = L + 1;
  const INF = 1e9;
  pref[0] = 0;
  for (let i = 0; i < L; i++) pref[i + 1] = pref[i] + w[i];
  for (let i = 0; i <= L; i++) dp[i] = 0; // zero blocks: cost 0 anywhere
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * S;
    const prev = (j - 1) * S;
    for (let i = 0; i <= L; i++) {
      let best = INF;
      if (i > 0 && dp[base + i - 1] < INF) best = dp[base + i - 1]; // cell i-1 empty
      const s = i - len;
      if (s >= 0) {
        const prevCost = j === 1 ? dp[s] : s >= 1 ? dp[prev + s - 1] : INF;
        if (prevCost < INF) {
          const c = prevCost + (pref[i] - pref[s]);
          if (c < best) best = c;
        }
      }
      dp[base + i] = best;
    }
  }
  out.fill(0, 0, L);
  let j = k;
  let i = L;
  while (j > 0) {
    const len = clue[j - 1];
    const base = j * S;
    if (i > 0 && dp[base + i] === dp[base + i - 1]) {
      i--;
      continue;
    }
    const s = i - len;
    for (let x = s; x < i; x++) out[x] = 1;
    i = j === 1 ? s : s - 1;
    j--;
  }
}

// Minimum flips to make `line` (0/1 cells) satisfy `clue`, and which cells
// the cheapest repair fills: `want[i]` is 1 when the optimal alignment
// fills cell i. `dp` and `fPref` are scratch sized (maxK+1)*(maxL+1) and
// maxL+1. Returns the minimum flip count.
function editWant(line: Int8Array, clue: number[], want: Uint8Array, dp: Int32Array, fPref: Int32Array): number {
  const L = line.length;
  const k = clue.length;
  const S = L + 1;
  const INF = 1e9;
  fPref[0] = 0;
  for (let i = 0; i < L; i++) fPref[i + 1] = fPref[i] + line[i];
  // dp[j*S+i]: min flips to satisfy the first j blocks in the first i cells.
  for (let i = 0; i <= L; i++) dp[i] = fPref[i]; // zero blocks: empty the prefix
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * S;
    const prev = (j - 1) * S;
    for (let i = 0; i <= L; i++) {
      let best = INF;
      if (i > 0) {
        const c = dp[base + i - 1] + line[i - 1]; // cell i-1 empty
        if (c < best) best = c;
      }
      const s = i - len;
      if (s >= 0) {
        const fill = len - (fPref[i] - fPref[s]); // empties inside the block
        const prevCost = j === 1 ? dp[s] : s >= 1 ? dp[prev + s - 1] + line[s - 1] : INF;
        if (prevCost < INF) {
          const c = prevCost + fill;
          if (c < best) best = c;
        }
      }
      dp[base + i] = best;
    }
  }
  const total = dp[k * S + L];
  want.fill(0, 0, L);
  let j = k;
  let i = L;
  while (j > 0) {
    const len = clue[j - 1];
    const base = j * S;
    if (i > 0 && dp[base + i] === dp[base + i - 1] + line[i - 1]) {
      i--; // cell i-1 empty in the optimal repair
      continue;
    }
    const s = i - len;
    for (let x = s; x < i; x++) want[x] = 1;
    i = j === 1 ? s : s - 1;
    j--;
  }
  return total;
}

function coordinateDescent(p: Puzzle, sweeps: number, seed: number, stats?: { bestCost: number; sweepsUsed: number; initCost: number }): Int8Array | null {
  const W = p.w;
  const H = p.h;
  const rnd = mulberry32(seed);
  const g = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    let x = 0;
    for (const len of p.rows[y]) {
      for (let i = 0; i < len; i++) g[y * W + x + i] = 1;
      x += len + 1;
    }
  }
  const maxL = Math.max(W, H);
  const maxK = Math.floor(maxL / 2) + 1;
  const lineBuf = new Int8Array(maxL);
  const wantBuf = new Uint8Array(maxL);
  const editDp = new Int32Array((maxK + 1) * (maxL + 1));
  const editPref = new Int32Array(maxL + 1);
  const rowCost = new Int32Array(H);
  const colCost = new Int32Array(W);
  const rowWant = new Uint8Array(W * H); // rowWant[y*W+x]: row y's cheapest repair fills (y,x)
  const colWant = new Uint8Array(W * H); // colWant[x*H+y]: column x's cheapest repair fills (y,x)
  const wRow = new Int32Array(W);
  const wCol = new Int32Array(H);
  const place = new Int32Array(maxL);
  const dp = new Int32Array((maxK + 1) * (maxL + 1));
  const pref = new Int32Array(maxL + 1);

  if (process.env.NONOGRAM_CD_RANDOM_START === '1') {
    // Random row placements (fixed-seed): same row-satisfying start family,
    // a different basin. Used for tuning; the default stays left-packed.
    g.fill(0);
    for (let y = 0; y < H; y++) {
      const clue = p.rows[y];
      const k = clue.length;
      const sumLen = clue.reduce((a, b) => a + b, 0);
      let rem = W - sumLen - (k > 0 ? k - 1 : 0);
      const gaps = new Int32Array(k + 1);
      for (let gi = 0; gi <= k; gi++) {
        if (gi === k) {
          gaps[gi] = rem;
          break;
        }
        const take = (rnd() * (rem + 1)) | 0;
        gaps[gi] = take;
        rem -= take;
      }
      let x = gaps[0];
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < clue[j]; i++) g[y * W + x + i] = 1;
        x += clue[j] + 1 + gaps[j + 1];
      }
    }
  }

  // Exact repair cost of row y / column x (minimum flips to satisfy it).
  const costOfLine = (isRow: boolean, idx: number): number => {
    if (isRow) {
      for (let x = 0; x < W; x++) lineBuf[x] = g[idx * W + x];
      return editWant(lineBuf.subarray(0, W), p.rows[idx], wantBuf, editDp, editPref);
    }
    for (let y = 0; y < H; y++) lineBuf[y] = g[y * W + idx];
    return editWant(lineBuf.subarray(0, H), p.cols[idx], wantBuf, editDp, editPref);
  };
  const recomputeAll = (): number => {
    let t = 0;
    for (let y = 0; y < H; y++) {
      rowCost[y] = costOfLine(true, y);
      t += rowCost[y];
    }
    for (let x = 0; x < W; x++) {
      colCost[x] = costOfLine(false, x);
      t += colCost[x];
    }
    return t;
  };
  // Frozen "wants" for a half-sweep: for every column, the cells its
  // cheapest repair fills; likewise for every row.
  const computeColWants = (): void => {
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) lineBuf[y] = g[y * W + x];
      editWant(lineBuf.subarray(0, H), p.cols[x], wantBuf, editDp, editPref);
      for (let y = 0; y < H; y++) colWant[x * H + y] = wantBuf[y];
    }
  };
  const computeRowWants = (): void => {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) lineBuf[x] = g[y * W + x];
      editWant(lineBuf.subarray(0, W), p.rows[y], wantBuf, editDp, editPref);
      for (let x = 0; x < W; x++) rowWant[y * W + x] = wantBuf[x];
    }
  };
  const toSolved = (grid: Uint8Array): Int8Array => {
    const out = new Int8Array(grid.length);
    for (let i = 0; i < grid.length; i++) out[i] = grid[i] === 1 ? FILLED : EMPTY;
    return out;
  };

  let total = recomputeAll();
  if (total === 0) return toSolved(g);
  let bestCost = total;
  const best = new Uint8Array(g);
  if (stats) {
    stats.bestCost = bestCost;
    stats.initCost = total;
  }

  const rePlaceRow = (y: number): void => {
    for (let x = 0; x < W; x++) wRow[x] = colWant[x * H + y] === 1 ? -1 : 1;
    bestPlacement(p.rows[y], wRow, W, place, dp, pref);
    for (let x = 0; x < W; x++) g[y * W + x] = place[x];
  };
  const rePlaceCol = (x: number): void => {
    for (let y = 0; y < H; y++) wCol[y] = rowWant[y * W + x] === 1 ? -1 : 1;
    bestPlacement(p.cols[x], wCol, H, place, dp, pref);
    for (let y = 0; y < H; y++) g[y * W + x] = place[y];
  };

  let stall = 0;
  for (let sweep = 0; sweep < sweeps; sweep++) {
    const before = total;
    computeColWants();
    for (let y = 0; y < H; y++) rePlaceRow(y);
    computeRowWants();
    for (let x = 0; x < W; x++) rePlaceCol(x);
    total = recomputeAll();
    if (total === 0) {
      if (stats) {
        stats.bestCost = 0;
        stats.sweepsUsed = sweep + 1;
      }
      return toSolved(g);
    }
    if (total < bestCost) {
      bestCost = total;
      best.set(g);
      if (stats) stats.bestCost = bestCost;
    }
    if (total < before) {
      stall = 0;
    } else if (++stall >= 3) {
      // Stalled: restart from the best grid with a few random flips.
      g.set(best);
      const flips = Math.max(20, ((W * H) / 100) | 0);
      for (let i = 0; i < flips; i++) g[(rnd() * (W * H)) | 0] ^= 1;
      total = recomputeAll();
      stall = 0;
    }
  }
  if (stats) {
    stats.bestCost = bestCost;
    stats.sweepsUsed = sweeps;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Simulated annealing (deterministic) for puzzles where propagation and
// search stall: line solving and probing barely move a mostly-unknown grid,
// so a local search that flips single cells against a per-line cost is used
// instead. All randomness comes from a fixed-seed generator and every loop
// is bounded by a fixed step count, so two runs write identical bytes.
// ---------------------------------------------------------------------------

const SA_STEPS = Number(process.env.NONOGRAM_SA_STEPS ?? 80_000);

function seedForPuzzle(p: Puzzle): number {
  return ((p.w * 2654435761) ^ (p.h * 40503) ^ 0x1234567) >>> 0;
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return (): number => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Block lengths of a line of 0/1 cells, into `out`; returns the block count.
function blocksOf(cells: Int8Array, out: Int32Array): number {
  let m = 0;
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === 1) run++;
    else if (run > 0) {
      out[m++] = run;
      run = 0;
    }
  }
  if (run > 0) out[m++] = run;
  return m;
}

// Proxy cost of a line's blocks against its clue: zero exactly when the
// line is satisfied (same blocks, in order), larger the further its block
// structure is from the clue. O(line length); cheap enough to evaluate
// thousands of candidate flips a step.
function proxyCost(blocks: Int32Array, m: number, clue: number[]): number {
  const k = clue.length;
  let c = Math.abs(m - k) * 8;
  const n = Math.min(m, k);
  for (let i = 0; i < n; i++) c += Math.abs(blocks[i] - clue[i]);
  for (let i = n; i < m; i++) c += blocks[i];
  for (let i = n; i < k; i++) c += clue[i];
  return c;
}

// Anneal one puzzle. Returns a solved grid (FILLED/EMPTY values) or null.
// `stats` (when given) receives the best cost reached and steps used.
function anneal(p: Puzzle, steps: number, seed: number, stats?: { bestCost: number; stepsUsed: number }): Int8Array | null {
  const W = p.w;
  const H = p.h;
  const rnd = mulberry32(seed);
  const g = new Uint8Array(W * H);
  // Start with every row satisfied: blocks packed to the left.
  for (let y = 0; y < H; y++) {
    let x = 0;
    for (const len of p.rows[y]) {
      for (let i = 0; i < len; i++) g[y * W + x + i] = 1;
      x += len + 1;
    }
  }
  const rowScratch = new Int8Array(W);
  const colScratch = new Int8Array(H);
  const blk = new Int32Array(Math.max(W, H));
  const rowCost = new Int32Array(H);
  const colCost = new Int32Array(W);

  const rowCostOf = (y: number, flipX = -1): number => {
    for (let x = 0; x < W; x++) rowScratch[x] = g[y * W + x];
    if (flipX >= 0) rowScratch[flipX] ^= 1;
    return proxyCost(blk, blocksOf(rowScratch, blk), p.rows[y]);
  };
  const colCostOf = (x: number, flipY = -1): number => {
    for (let y = 0; y < H; y++) colScratch[y] = g[y * W + x];
    if (flipY >= 0) colScratch[flipY] ^= 1;
    return proxyCost(blk, blocksOf(colScratch, blk), p.cols[x]);
  };
  const toSolved = (grid: Uint8Array): Int8Array => {
    const out = new Int8Array(grid.length);
    for (let i = 0; i < grid.length; i++) out[i] = grid[i] === 1 ? FILLED : EMPTY;
    return out;
  };

  let total = 0;
  for (let y = 0; y < H; y++) {
    rowCost[y] = rowCostOf(y);
    total += rowCost[y];
  }
  for (let x = 0; x < W; x++) {
    colCost[x] = colCostOf(x);
    total += colCost[x];
  }
  if (total === 0) return toSolved(g);
  let bestCost = total;
  const best = new Uint8Array(g);
  if (stats) stats.bestCost = bestCost;

  const viol = new Int32Array(H + W); // rows as y, columns as H + x
  const T0 = 1.6;
  const T1 = 0.02;
  let sinceBest = 0;
  const stallLimit = Math.max(2000, (steps / 8) | 0);
  for (let step = 0; step < steps; step++) {
    if (total === 0) {
      if (stats) {
        stats.bestCost = 0;
        stats.stepsUsed = step;
      }
      return toSolved(g);
    }
    let nv = 0;
    for (let y = 0; y < H; y++) if (rowCost[y] > 0) viol[nv++] = y;
    for (let x = 0; x < W; x++) if (colCost[x] > 0) viol[nv++] = H + x;
    if (nv === 0) {
      if (stats) {
        stats.bestCost = 0;
        stats.stepsUsed = step;
      }
      return toSolved(g);
    }
    // Candidate flips: the best of a small sample drawn from violated
    // lines (a single draw half the time, for noise to escape minima).
    let bestDelta = Infinity;
    let bestY = -1;
    let bestX = -1;
    const tries = rnd() < 0.6 ? 6 : 1;
    for (let t = 0; t < tries; t++) {
      const v = viol[(rnd() * nv) | 0];
      let y: number;
      let x: number;
      if (v < H) {
        y = v;
        x = (rnd() * W) | 0;
      } else {
        x = v - H;
        y = (rnd() * H) | 0;
      }
      const d = rowCostOf(y, x) - rowCost[y] + (colCostOf(x, y) - colCost[x]);
      if (d < bestDelta) {
        bestDelta = d;
        bestY = y;
        bestX = x;
      }
    }
    const T = T0 * Math.pow(T1 / T0, step / steps);
    if (bestDelta <= 0 || rnd() < Math.exp(-bestDelta / T)) {
      g[bestY * W + bestX] ^= 1;
      rowCost[bestY] = rowCostOf(bestY);
      colCost[bestX] = colCostOf(bestX);
      total += bestDelta;
      if (total < bestCost) {
        bestCost = total;
        best.set(g);
        sinceBest = 0;
        if (stats) stats.bestCost = bestCost;
      } else {
        sinceBest++;
      }
    } else {
      sinceBest++;
    }
    if (sinceBest >= stallLimit) {
      // Stalled: restart from the best grid with a few random flips.
      g.set(best);
      const flips = Math.max(10, ((W * H) / 50) | 0);
      for (let i = 0; i < flips; i++) g[(rnd() * (W * H)) | 0] ^= 1;
      total = 0;
      for (let y = 0; y < H; y++) {
        rowCost[y] = rowCostOf(y);
        total += rowCost[y];
      }
      for (let x = 0; x < W; x++) {
        colCost[x] = colCostOf(x);
        total += colCost[x];
      }
      sinceBest = 0;
    }
  }
  if (stats) {
    stats.bestCost = bestCost;
    stats.stepsUsed = steps;
  }
  return total === 0 ? toSolved(g) : null;
}

// ---------------------------------------------------------------------------
// Budgets, parsing, driver
// ---------------------------------------------------------------------------

// Fixed work budget per puzzle, scaled by size. Tuned so the whole practice
// set runs well inside the wall: small puzzles solve in milliseconds, the
// mid-size ones get enough probe work to crush them, and the big grids get a
// capped probe (it barely moves them) with the annealing phase doing the
// real work there instead.
function budgetsFor(p: Puzzle): { work: number; nodes: number } {
  const cells = p.w * p.h;
  if (cells >= 3000) return { work: 150_000, nodes: 20_000 };
  const work = Math.min(250_000, Math.max(60_000, cells * 120));
  const nodes = 20_000;
  return { work, nodes };
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [w, h] = lines[0].split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + h).map(clue);
  const cols = lines.slice(1 + h, 1 + h + w).map(clue);
  return { w, h, rows, cols };
}

function gridText(grid: Int8Array, p: Puzzle): string {
  const out: string[] = [];
  for (let y = 0; y < p.h; y++) {
    let row = '';
    for (let x = 0; x < p.w; x++) row += grid[y * p.w + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Every limit in the solver is a fixed count of work, so a normal run stays
// far inside the 60 s wall and no clock is ever read.
for (const id of readdirSync(I).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  mkdirSync(join(O, id), { recursive: true });
  const { work, nodes } = budgetsFor(puzzle);
  const solver = new Solver(puzzle, work, nodes);
  const solvedGrid = solver.solve();
  if (process.env.NONOGRAM_DEBUG) {
    console.error(`${id}: work=${solver.work} nodes=${solver.nodes} out=${solver.out} probeUnk=${solver.dbg.probeUnk} bpUnk=${solver.dbg.bpUnk} bpSolved=${solver.dbg.bpSolved} cdInit=${solver.dbg.cdInit} cdCost=${solver.dbg.cdCost} cdSolved=${solver.dbg.cdSolved} saCost=${solver.dbg.saCost} saSolved=${solver.dbg.saSolved} saSteps=${solver.dbg.saStepsUsed} answered=${solver.solution !== null || solver.dbg.bpSolved || solver.dbg.cdSolved || solver.dbg.saSolved}`);
  }
  writeFileSync(join(O, id, 'solution.txt'), gridText(solvedGrid, puzzle));
}
