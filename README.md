# Nonogram Solver v1

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/abdul2774/nonogram-solver-2-dec/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/abdul2774/nonogram-solver-2-dec/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram solver for make.fun's [Build the best nonogram solver, 2 December 2026](https://make.fun/bounty/nonogram-solver-01-run-20261202) bounty. One run answers 10 puzzles (15–70 cells a side) in under 60 seconds, deterministically, in TypeScript on Node 22 with the standard library only.

## Strategy

Exact line solving first, search second, optimisation last:

1. **Exact line solver** — DP over block placements (forward/backward fit tables) deduces every cell all placements agree on; propagation runs to a fixed point.
2. **Full probing** — every unknown cell tried filled and empty; a contradiction rules a value out, agreement sets cells.
3. **DFS** — branches on the first unknown cell of the line with fewest unknowns, filled first, probing at the root and at nearly-settled nodes.
4. **Coordinate descent + simulated annealing** (hard puzzles) — whole-line re-placement against exact min-flip repair costs, then fixed-seed annealing, within fixed budgets.
5. **Budgets, not the clock** — fixed line-solve/search-node/sweep/step budgets per puzzle, scaled by size. A best-so-far grid is always written, so no puzzle can eat the run. Deterministic: two runs write byte-identical outputs.

## Results (practice set, grade-local)

| | Score | Solved | Wall |
|---|---|---|---|
| House baseline (line-guess 1.0.0) | 200,000 | i001, i003 | 3.1 s |
| This entry (v1) | **600,000** | i001–i006 | ~18 s |

v1 scores 3× the house baseline, clearing the "strictly above baseline" bar for a paid place on a practice-like set. The four 60–70 grids (i007–i010) stay unsolved — line solving leaves ~99% unknown and probing barely moves them (the kit's own reference solver fails them too). They are the 400,000 points a v2 would chase. Details in [REPORT.md](REPORT.md).

## Run it

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `<input>/<id>/puzzle.txt`, writes `<output>/<id>/solution.txt` (`#` filled, `.` empty, one line a row). Deterministic: the only inputs are the puzzle files — no clock, no environment, no randomness in the answers.
