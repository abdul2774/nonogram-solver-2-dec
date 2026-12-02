# Nonogram solver v2 — practice report

Bounty: `nonogram-solver-01-run-20261202` ("Build the best nonogram solver, 2 December 2026").
Entry: `main.ts` only (plus this report). Node 22, TypeScript (erasable syntax), stdlib only.

## Practice-set score: 1,000,000 / 1,000,000

| Instance | Size | Points | How it solved |
|---|---|---|---|
| i001 | 22×17 | 1000 | line solve + probe |
| i002 | 23×20 | 1000 | line solve + probe + short DFS |
| i003 | 30×24 | 1000 | line solve + probe |
| i004 | 26×21 | 1000 | line solve + probe + short DFS |
| i005 | 44×43 | 1000 | full probe (1874 → 26 unknowns) + DFS |
| i006 | 49×40 | 1000 | full probe (1851 → 25 unknowns) + DFS |
| i007 | 61×66 | 1000 | belief propagation + decimation → DFS (56 cells left free) |
| i008 | 60×67 | 1000 | belief propagation + decimation → DFS (2nd attempt, 1020 cells left free) |
| i009 | 65×69 | 1000 | belief propagation + decimation → DFS (107 cells left free) |
| i010 | 65×68 | 1000 | belief propagation + decimation → DFS (134 cells left free) |

Total wall for the whole set: ~18 s (two full runs: 17.9 s / 17.9 s in `grade-local`, 30% of the 60 s budget — inside the kit's recommended third). All 10 instances answered in valid format (`answered: 10`, `passed: 1`).

## Baseline comparison (house line-guess 1.0.0, same practice set)

| | Score | Solved | Wall |
|---|---|---|---|
| House baseline (line-guess 1.0.0) | 200,000 | i001, i003 | 3.1 s |
| This entry v1 | 600,000 | i001–i006 | ~18 s |
| This entry **v2** | **1,000,000** | **i001–i010** | **~18 s** |

v2 scores 5× the baseline, so it clears the "strictly above the house baseline" bar for a paid place on a set like the practice one.

## What changed in v2 (vs v1)

v1 solved i001–i006 but left the four 60–70 grids (400,000 points) unsolved: line solving leaves ~99% unknown there, and coordinate descent + simulated annealing plateau at best exact repair cost ≈ 560–590 total flips (from ~1,200 at the start). v2 cracks them with belief propagation:

1. **Belief propagation (new).** Loopy BP over the grid's factor graph: each row/column is a factor over its cells; a factor's message to a cell is the log-odds that the cell is filled, computed by a soft forward-backward over the factor's valid block placements, weighted by exp(the other direction's beliefs). The forward-backward runs in log space (log-sum-exp), so no placement weight ever underflows or overflows. Messages iterate with damping 0.5 (the grid graph has many short cycles, so undamped updates run away to saturation and point at a wrong, overconfident fixed point). 2 iterations per round.
2. **Decimation (new).** After each BP round, the most certain cells (|total log-odds| > 3.0) are fixed, up to 100 (first attempt) or 50 (second attempt) per round, for up to 60 rounds. The result is a partial assignment: most cells fixed, a small hard core left free (56–1,020 cells in practice).
3. **Exact search seeded with the partial assignment (new).** A fresh Solver (own work/node budget: 60,000 line solves, 10,000 nodes) runs the existing DFS from the BP partial assignment and completes the free cells. Two decimation levels are tried (100 then 50 cells fixed per round): the exact search completes a freer partial assignment quickly, while over-fixing can freeze in a wrong cell and make the search prove unsatisfiability instead. i008 needed the second attempt; the other three solved on the first.
4. **Big grids skip the full probe (new).** On grids ≥ 3,000 cells, the trial-based probe tried every unknown cell both ways and barely moved a ~99%-unknown grid while burning most of the work budget (i010 reached 144k of its 150k line solves in probe alone, nearly skipping the BP phase). Large grids now run plain line solving to a fixed point instead (~130 line solves) and go straight to BP.
5. **Wall clock removed.** v1 read `Date.now()` once per puzzle as a 45 s emergency net. v2 never reads the wall clock at all — every limit is a fixed count of work, which also removes the latent "must not read the wall clock" compliance risk. The fixed budgets keep a normal run far inside the 60 s wall.

Coordinate descent and simulated annealing remain as the fallback when propagation, search, and BP all fail (they did not run on any practice instance in v2 — every puzzle solved before reaching them).

## Experiments that shaped v2 (scratch, not entry code)

- **Simulated annealing on the exact repair cost** (1M fixed-seed steps on i007): 1,218 → 184, still falling very slowly — plateaus far from 0, too slow to solve. Dead end.
- **Soft-repair marginals + decimation** (marginals from the current grid's repair costs): degenerate — the marginals just say "keep the grid as it is", so "certain" cells contradict the puzzle. The correct formulation is BP beliefs from the *other* direction, not repair costs from the current grid.
- **Plain loopy BP to convergence**: beliefs run away to ±30 saturation and point at a wrong grid. Damping + few iterations per round + decimation is what makes it work.
- **Steepest descent from the BP sign-fill grid** (cost 4–18): stalls at cost 2–6. Single-cell flips cannot finish it; only the exact DFS can.
- **Linear-space BP** (per-column normalisation): buggy — the A and B tables use different per-column scale factors, so the scale factors do not cancel out of the filled-marginal terms. Abandoned; log space is correct.

## Determinism

Two full runs of the solver on the practice set wrote byte-identical outputs for all 10 instances. `grade-local` also reports "L1 regrade reproduced byte for byte". All limits are fixed work counts (line solves / search nodes / BP iterations / cells fixed per round), never wall-clock decisions; the program never reads the wall clock.

## `grade-local` result

`node cli/makefun.mjs grade-local --kit . --bot <entry> --driver process --worktree`:

- scores: `{"answered":10,"passed":1,"score":1000000}` (all 10 instances at 1,000,000 each in the scorer's per-instance scale)
- time: execution 1: 17.9 s, execution 2: 17.9 s of the 60 s wall budget
- size: 55,255 bytes over 5 files (code size v1)
- eligible: ranked yes, prize yes
- result_sha256: `4a54bad26c20fc32e578b00455d796f79134ecd7533d9746c6b43c0628113157` (process driver on node v24.22.1 here; the server grades on Node 22.23.4, so the server hash will differ — that is expected and does not change the score)

Note: grade-local printed `authored 0.000000000 of 1057 counted lines` with `cost unpriced over 0 usage lines (provenance none)` because no transcript bundle was passed to grade-local. The code was written with file tools throughout (never via shell), so the parent should bundle the build transcripts at submit time and the authorship check should then read them. RULES.txt states this competition requires no transcripts, so no transcript gate runs — but bundling them is the safe move if the parent chooses to.

## Honest caveat: a fresh draw is harder

The final set is drawn fresh (drand round 34527612), so I drew a second test set from the kit's own generator with a different seed and scored v2 on it: **8,000 / 10,000** (i001–i007 and i009 solved; i008 and i010 unsolved). On those two instances BP's beliefs fix a wrong cell — the partial assignment has no completion (the exact search proves it immediately), and neither decimation level nor the CD/SA fallback recovers it. Higher decimation thresholds, more BP iterations, and a revert-and-blacklist backtracking scheme were all tried on those instances and did not fix them; the wrong fix is not a threshold problem. So the practice 1,000,000 is a best case, not a guarantee: on a fresh draw, expect roughly 8,000–10,000. That is still 4–5× the house baseline (200,000) and far above the v1 level (600,000).

## Solver design (main.ts)

1. **Exact line solver** — DP over block placements (forward/backward fit tables), deduces every cell all placements agree on. Scratch tables are preallocated and reused; propagation is seeded (a trial re-solves only its own row/column first, deductions spread via dirty flags).
2. **Propagation** to a fixed point, then **full probing** (every unknown cell tried filled and empty; contradictions rule values out, agreement sets cells) — small grids only; large grids (≥ 3,000 cells) propagate only.
3. **DFS** branching on the first unknown cell of the line with fewest unknowns, filled first, probing at the root and at nearly-settled nodes, propagate-only deeper.
4. **Belief propagation + decimation** (large grids): log-space soft forward-backward messages with damping, fix the most certain cells, repeat; then an exact DFS seeded with the partial assignment (two decimation levels, 100 then 50 cells/round).
5. **Coordinate descent** (fallback): whole-line re-placement minimising exact min-flip repair costs of the other direction, frozen "wants" per half-sweep, fixed-seed perturbations on stalls, 200 sweeps.
6. **Simulated annealing** (last resort): single-cell flips against a per-line block-structure cost, fixed-seed PRNG, geometric temperature schedule, 80,000 steps.
7. **Budgets**: fixed line-solve budget per puzzle scaled by size (60k–250k main solver; 60k per BP-seeded search attempt), 20k search nodes (10k per attempt), 200 descent sweeps, 80k annealing steps, BP 2 iterations/round, 60 rounds, threshold |log-odds| > 3.0. Best-so-far grid is always written, unknowns as `.`.
