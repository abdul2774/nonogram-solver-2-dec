# Nonogram solver v1 — practice report

Bounty: `nonogram-solver-01-run-20261202` ("Build the best nonogram solver, 2 December 2026").
Entry: `main.ts` only (plus this report). Node 22, TypeScript (erasable syntax), stdlib only.

## Practice-set score: 600,000 / 1,000,000

| Instance | Size | Points | Wall (this machine) | How it solved |
|---|---|---|---|---|
| i001 | 22×17 | 1000 | 215 ms | line solve + probe |
| i002 | 23×20 | 1000 | 208 ms | line solve + probe + short DFS |
| i003 | 30×24 | 1000 | 210 ms | line solve + probe |
| i004 | 26×21 | 1000 | 265 ms | line solve + probe + short DFS |
| i005 | 44×43 | 1000 | 1,738 ms | full probe (1874 → 26 unknowns) + DFS |
| i006 | 49×40 | 1000 | 403 ms | full probe (1851 → 25 unknowns) + DFS |
| i007 | 61×66 | 0 | 2,689 ms | unsolved (see below) |
| i008 | 60×67 | 0 | 5,213 ms | unsolved (see below) |
| i009 | 65×69 | 0 | 2,266 ms | unsolved (see below) |
| i010 | 65×68 | 0 | 6,839 ms | unsolved (see below) |

Total wall for the whole set: ~18 s (two full runs: 18.0 s / 18.2 s in `grade-local`, 30% of the 60 s budget — inside the kit's recommended third). All 10 instances answered in valid format (`answered: 10`, `passed: 1`).

## Baseline comparison (house line-guess 1.0.0, same practice set)

| | Score | Solved | Wall |
|---|---|---|---|
| House baseline (line-guess 1.0.0) | 200,000 | i001, i003 | 3.1 s |
| This entry (v1) | **600,000** | i001–i006 | ~18 s |

v1 scores 3× the baseline, so it clears the "strictly above the house baseline" bar for a paid place on a set like the practice one.

## Determinism

Two full runs of the solver on the practice set wrote byte-identical outputs for all 10 instances (`diff -r` clean). `grade-local` also reports "L1 regrade reproduced byte for byte". All limits are fixed work counts (line solves / search nodes / annealing steps / descent sweeps), never wall-clock decisions; the clock is read only as a 45 s emergency net between puzzles, which never triggered.

## `grade-local` result

`node cli/makefun.mjs grade-local --kit . --bot <entry> --driver process --worktree`:

- scores: `{"answered":10,"passed":1,"score":600000}` (i001–i006 at 1,000,000 each in the scorer's per-instance scale, i007–i010 at 0)
- time: execution 1: 18.0 s, execution 2: 18.2 s of the 60 s wall budget
- size: 35,193 bytes over 1 file (main.ts)
- eligible: ranked yes, prize yes
- result_sha256: `a16ce4b93613404c53bcaf5940bce587f7897ed8812ad0e20927e3268cc76e74` (process driver on node v24.22.1 here; the server grades on Node 22.23.4, so the server hash will differ — that is expected and does not change the score)

Note: grade-local printed `authored 0.000000000 of 794 counted lines` with `cost unpriced over 0 usage lines (provenance none)` because no transcript bundle was passed to grade-local. The code was written with file tools throughout (never via shell), so the parent should bundle the build transcripts at submit time and the authorship check should then read them. RULES.txt states this competition requires no transcripts, so no transcript gate runs — but bundling them is the safe move if the parent chooses to.

## Why i007–i010 are unsolved

The four 60–70 grids are a different kind of hard from the rest:

- Line solving alone leaves ~99% of cells unknown (e.g. i007: 4024 of 4026).
- Full probing barely moves them either (i007: 4024 → 4023 unknowns; i008: 4006 → 3937; i009: 4484 → 4484; i010: 4416 → 4128). The kit's own reference solver (`baselines/line-guess/nonogram.mjs`, probing DFS) also fails i007: 5,000,000 line solves / 183 s without a solution, and propagate-only DFS fails all four at 1,000,000 line solves each.
- v1's extra phases for these puzzles — coordinate descent (whole-line re-placement against exact min-flip repair costs, 200 sweeps) and simulated annealing (80,000 fixed-seed steps) — both plateau well short of a solution (best exact repair cost ≈ 560–590 total flips over 127 lines, from ~1,200 at the start). Single-line moves and single-cell flips cannot coordinate the multi-line changes these grids need.

What v1 does for them instead: a capped probe (150k line solves), then coordinate descent + annealing within fixed budgets, then answers the best-so-far grid (a valid-format answer, 0 points). They consume ~2.7–6.8 s each and cannot eat the run: the whole set stays at ~18 s.

## Solver design (main.ts)

1. **Exact line solver** — DP over block placements (forward/backward fit tables), deduces every cell all placements agree on. Scratch tables are preallocated and reused; propagation is seeded (a trial re-solves only its own row/column first, deductions spread via dirty flags).
2. **Propagation** to a fixed point, then **full probing** (every unknown cell tried filled and empty; contradictions rule values out, agreement sets cells).
3. **DFS** branching on the first unknown cell of the line with fewest unknowns, filled first, probing at the root and at nearly-settled nodes, propagate-only deeper.
4. **Coordinate descent** (hard puzzles): whole-line re-placement minimising exact min-flip repair costs of the other direction, frozen "wants" per half-sweep, fixed-seed perturbations on stalls, 200 sweeps.
5. **Simulated annealing** (last resort): single-cell flips against a per-line block-structure cost, fixed-seed PRNG, geometric temperature schedule, 80,000 steps.
6. **Budgets**: fixed line-solve budget per puzzle scaled by size (60k–250k), 20k search nodes, 200 descent sweeps, 80k annealing steps. Best-so-far grid is always written, unknowns as `.`.

## Open items for v2 (polish)

- The big grids are the whole remaining prize (400,000 points). Ideas not yet cracked: marginal-counting "wants" (fraction of optimal repairs filling each cell instead of one arbitrary repair), nested probing, or a stronger search. None of these is a small change; v2 should be a focused attempt at one of them, tested on i007–i010 before submitting.
- The final set is drawn fresh (drand round 34527612) and may be harder or easier than practice; the ~18 s total leaves ~3× headroom on the 60 s wall, but a harder final set could still push the big-grid phases against their caps — the caps, not the clock, decide the answers, so outputs stay deterministic.
