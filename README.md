# Rubik's Cube Solver

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/khaliefk/rubiks-cube-solver-01-run-20261206-r2/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/khaliefk/rubiks-cube-solver-01-run-20261206-r2/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

A Node 22 program that solves ten scrambled 3x3x3 cubes in one run. It reads each cube's 54-letter facelet string from `<input>/<id>/cube.txt`, creates `<output>/<id>/`, and writes the solution as space-separated moves in `solution.txt`. Moves count in the half-turn metric, so U, U2 and U' each cost one move, and the score rewards short solutions.

## How it works

The solver follows Kociemba's two-phase split. Phase one brings the cube into the subgroup where every corner and edge is oriented and the four slice edges sit in the middle slice. Phase two then finishes the cube with moves that preserve those properties.

Work proceeds in three stages. First, shallow phase-one endings (up to ten moves) across six views of the cube produce a starting solution. The six views are three choices of phase-one axis, each also inverted, and the seed stage ranks them by the cheapest ending bound it saw. Next, phase-one endings are enumerated depth by depth, again across all views. Endings found at one depth are grouped by their phase-two lower bound and solved cheapest first, so the incumbent drops early and later endings face a tighter bound. Phase-two endings that end in a U or D move are skipped, since stripping that move leaves a shorter ending whose phase two starts with it. Children in the phase-one walk are visited in order of increasing lower bound. While an incumbent is still longer than 24 moves, enumeration targets at most 23 moves instead of one under the incumbent: the tighter target prunes the trees hard and keeps phase-two bounds short enough to finish, and the cap relaxes by one whenever every depth and view is exhausted under it.

One node pool serves all ten cubes. After every cube has its shallow enumeration, chunks of the pool go to the cube whose incumbent is worth most to shorten, ranked by the square of its length and discounted by what the cube has already spent, so chunks rotate through every cube. A chunk's allowance is soft between sweeps: a sweep that starts runs to completion under its own cap, because cutting a sweep short throws its covered region away and the retry pays for that region again. Only a sweep larger than the cap aborts, and its cap doubles for the retry.

At startup the program builds its own tables: move tables for the twist, flip, slice, corner-permutation, UD-edge, slice-permutation, edge-order and slice-order coordinates; breadth-first pruning tables for flip-slice, twist-slice, flip-twist, corner-slice and edge-slice pairs; exact distance tables for corner permutation, edge order and slice order; and a meet-in-the-middle table holding a shortest finish for every phase-two state within eight moves of solved. Two extra bound tables come from that meet-in-the-middle data. Each one prices a phase-one state by the cheapest route to an ending whose phase-two distance is at most eight (or at most five, for the deepest phase-one depths), plus that ending's phase-two bound. Enumeration uses those sharper bounds whenever the target length forces phase two under the matching cap. A slice-order bound prices the order the slice edges land in: the exact move count to bring them into the slice from each slice position and order, plus the cheapest phase-two slice cost of the order landed in.

Phase two runs IDA* against the pruning tables, checks the meet-in-the-middle table at every node whose bound leaves room for a hit, and caches exact results and proven lower bounds per state. Each ending's phase-two search carries a node cap, so one hard ending cannot eat the whole budget while the incumbent bound is still loose. Every candidate solution is replayed on the original cube before it may replace the incumbent, and a plain two-phase solve stands by as fallback, drawing on nodes reserved from the same pool so no run can spend past the budget. A reserved slice of the pool then tries to shorten incumbents directly: for each window of consecutive moves it searches exactly for a shorter word with the same net effect. All budgets count search nodes. Two runs on the same input produce identical output.

## Running it

The grader runs `node /bot/main.ts` with input under `/input` and output under `/output`. Locally, point the two environment variables at your own folders:

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Each instance folder needs a `cube.txt` with the 54-letter facelet string. A cube that is already solved gets an empty move list.

## Practice results

On the kit's practice instance the solver scores 702,992, solving all ten cubes. Move counts per instance, with par in brackets:

- i001: 19 (par 16)
- i002: 20 (par 14)
- i003: 20 (par 15)
- i004: 20 (par 14)
- i005: 19 (par 16)
- i006: 20 (par 14)
- i007: 20 (par 16)
- i008: 18 (par 15)
- i009: 19 (par 15)
- i010: 16 (par 15)

The full practice run spends its 24-million-node budget and takes about 22 seconds of CPU time on one core of the development VM, table construction included. Two fresh ten-cube sets drawn with the kit generator score 644,804 and 680,242, with the slowest set at about 23 seconds of single-core CPU time. Solutions were verified with the kit's own checker, and a second run produced byte-identical output.

## Files

- `main.ts`: the whole solver, including table construction, search, and input and output handling.
- `README.md`: this file.
- `LICENSE`: the MIT licence.
