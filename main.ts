// Rubik's Cube solver for rubiks-cube-solver-01-run-20261206 (Node 22, no dependencies).
//
// Strategy: Kociemba two-phase search pushed toward optimality. Phase 1 drives the cube into
// the subgroup H (all orientations zero, slice edges in the slice); phase 2 finishes inside H.
// Instead of stopping at the first pair of phases, the solver enumerates phase-1 endings at
// increasing depths and solves phase 2 exactly for each ending that can still beat the incumbent,
// so the total length keeps dropping while budget remains. Phase 2 uses IDA* backed by a
// meet-in-the-middle table of every phase-2 state within seven moves of solved. The search runs
// on six views of the cube (three choices of phase-1 axis, each also inverted), shallow phase-1
// depths across all views before deeper ones, and a final pass tries to shorten windows of the
// incumbent with exact IDA* searches. All budgets count search nodes, never the clock, so two
// runs on the same input write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
// Faces U R F D L B are 0..5. A move is face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
// Corners: URF UFL ULB UBR DFR DLF DBL DRB. Edges: UR UF UL UB DR DF DL DB FR FL BL BR.
const FACES = 'URFDLB';
const fidx = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)], [fidx('U', 2), fidx('B', 2)],
  [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)], [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)],
  [fidx('F', 6), fidx('R', 4)], [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The six clockwise quarter turns as cubie permutations (new[to] = old[perm[to]]).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

function identityCubie() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

// a * b: apply b's permutation to a (a first, then b).
function compose(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) { const fr = b.cp[to]; cp[to] = a.cp[fr]; co[to] = (a.co[fr] + b.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { const fr = b.ep[to]; ep[to] = a.ep[fr]; eo[to] = (a.eo[fr] + b.eo[to]) % 2; }
  return { cp, co, ep, eo };
}

function invertCubie(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) cp[c.cp[i]] = i;
  for (let to = 0; to < 8; to++) co[to] = (3 - c.co[cp[to]]) % 3;
  for (let i = 0; i < 12; i++) ep[c.ep[i]] = i;
  for (let to = 0; to < 12; to++) eo[to] = c.eo[ep[to]];
  return { cp, co, ep, eo };
}

function isSolvedCubie(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// All 18 moves as cubies, plus per-move edge source permutations for fast state tracking.
const MOVE = [];
const MOVE_EP = [];
for (let face = 0; face < 6; face++) {
  let cur = identityCubie();
  for (let power = 0; power < 3; power++) {
    cur = compose(cur, BASIC[face]);
    MOVE.push(cur);
    MOVE_EP.push(Int8Array.from(cur.ep));
  }
}
const P2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16]; // U U2 U' R2 F2 D D2 D' L2 B2
const P2_INDEX = new Int8Array(18).fill(-1);
P2.forEach((m, k) => { P2_INDEX[m] = k; });

function applyMoves(c, moves) {
  let cur = c;
  for (const m of moves) cur = compose(cur, MOVE[m]);
  return cur;
}

function parseFacelets(s) {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const usedC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]], b = s[CORNER_FACELET[i][(ori + 1) % 3]], d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0 || usedC.has(j)) return null;
    usedC.add(j); cp[i] = j; co[i] = ori;
  }
  const usedE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || usedE.has(j)) return null;
    usedE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push(new Array(13).fill(0));
  BINOM[n][0] = 1;
  for (let k = 1; k <= n; k++) BINOM[n][k] = (n === 0 ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]);
}

function encTwist(co) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + co[i]; return t; }
function decTwist(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
}
function encFlip(eo) { let f = 0; for (let i = 0; i < 11; i++) f = f * 2 + eo[i]; return f; }
function decFlip(f, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; sum += eo[i]; f = (f / 2) | 0; }
  eo[11] = sum % 2;
}
function encSlice(ep) {
  let rank = 0, k = 0;
  for (let pos = 0; pos < 12; pos++) if (ep[pos] >= 8) { k++; rank += BINOM[pos][k]; }
  return 494 - rank;
}
function decSlice(coord, ep) {
  let rank = 494 - coord;
  const pos = [0, 0, 0, 0];
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (BINOM[p + 1][k] <= rank) p++;
    pos[k - 1] = p;
    rank -= BINOM[p][k];
  }
  let s = 8, u = 0, pi = 0;
  for (let i = 0; i < 12; i++) {
    if (pi < 4 && pos[pi] === i) { ep[i] = s++; pi++; } else ep[i] = u++;
  }
}
function encPermFrom(arr, off, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    const ai = arr[off + i];
    for (let j = i + 1; j < n; j++) if (arr[off + j] < ai) cnt++;
    idx += cnt * FACT[n - 1 - i];
  }
  return idx;
}
function decPerm(idx, n, out) {
  let mask = 0;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    idx -= q * f;
    let c = -1;
    for (let v = 0; v < n; v++) {
      if ((mask & (1 << v)) === 0) { c++; if (c === q) { out[i] = v; mask |= 1 << v; break; } }
    }
  }
}
function encCornerPerm(cp) { return encPermFrom(cp, 0, 8); }
function encUDEdgePerm(ep) { return encPermFrom(ep, 0, 8); }
function encSlicePerm(ep) {
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 4; j++) if (ep[8 + j] < ep[8 + i]) cnt++;
    idx += cnt * FACT[3 - i];
  }
  return idx;
}
// Order of the eight UD edge cubies read by position, ignoring slice cubies (a permutation of 0..7).
const ordTmp = new Int8Array(8);
function encEdgeOrder(ep) {
  let t = 0;
  for (let i = 0; i < 12; i++) if (ep[i] < 8) ordTmp[t++] = ep[i];
  return encPermFrom(ordTmp, 0, 8);
}
// Order of the four slice cubies read by position (a permutation of 8..11, encoded minus 8).
function encSliceOrder(ep) {
  let t = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) ordTmp[t++] = ep[i] - 8;
  return encPermFrom(ordTmp, 0, 4);
}

// ---------------------------------------------------------------- tables
let twistMove, flipMove, sliceMove, cornerMove, udMove, slicePermMove, edgeOrderMove, sliceOrderMove;
let flipSlicePrune, twistSlicePrune, cornerSlicePrune, edgeSlicePrune, cornerDist, edgeOrderDist, sliceOrderDist, flipTwistDist;
let cornerPhase2LB, edgePhase2LB;
let sliceOrderLB, sliceToSliceDist;
let cplMove, eolMove, cplMove8, eolMove8, cplMove5, eolMove5;
let mitmKeys, mitmVals;
const MITM_SIZE = 1 << 23;
const MITM_DEPTH = 8;

function mitmSlot(key) {
  const lo = key % 4294967296;
  const hi = Math.floor(key / 4294967296);
  let h = (Math.imul(lo, 2654435761) ^ Math.imul(hi + 1, 40503)) >>> 0;
  h &= MITM_SIZE - 1;
  while (true) {
    const k = mitmKeys[h];
    if (k === -1 || k === key) return h;
    h = (h + 1) & (MITM_SIZE - 1);
  }
}
function mitmGet(cp, ud, sp) {
  const key = (cp * 40320 + ud) * 24 + sp;
  const s = mitmSlot(key);
  return mitmKeys[s] === key ? mitmVals[s] : -1;
}

function buildTables() {
  twistMove = new Uint16Array(2187 * 18);
  const co = new Array(8), co2 = new Array(8);
  for (let tw = 0; tw < 2187; tw++) {
    decTwist(tw, co);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m];
      for (let to = 0; to < 8; to++) co2[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[tw * 18 + m] = encTwist(co2);
    }
  }
  flipMove = new Uint16Array(2048 * 18);
  const eo = new Array(12), eo2 = new Array(12);
  for (let fl = 0; fl < 2048; fl++) {
    decFlip(fl, eo);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m];
      for (let to = 0; to < 12; to++) eo2[to] = (eo[mv.ep[to]] + mv.eo[to]) % 2;
      flipMove[fl * 18 + m] = encFlip(eo2);
    }
  }
  sliceMove = new Uint16Array(495 * 18);
  const ep = new Array(12), ep2 = new Array(12);
  for (let sl = 0; sl < 495; sl++) {
    decSlice(sl, ep);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m];
      for (let to = 0; to < 12; to++) ep2[to] = ep[mv.ep[to]];
      sliceMove[sl * 18 + m] = encSlice(ep2);
    }
  }
  cornerMove = new Uint16Array(40320 * 18);
  const perm = new Array(8), perm2 = new Array(8);
  for (let cp = 0; cp < 40320; cp++) {
    decPerm(cp, 8, perm);
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m];
      for (let to = 0; to < 8; to++) perm2[to] = perm[mv.cp[to]];
      cornerMove[cp * 18 + m] = encPermFrom(perm2, 0, 8);
    }
  }
  udMove = new Uint16Array(40320 * 10);
  slicePermMove = new Uint16Array(24 * 10);
  const epA = new Array(12), epB = new Array(12);
  for (let ud = 0; ud < 40320; ud++) {
    decPerm(ud, 8, perm);
    for (let i = 0; i < 8; i++) epA[i] = perm[i];
    for (let i = 8; i < 12; i++) epA[i] = i;
    for (let k = 0; k < 10; k++) {
      const mv = MOVE[P2[k]];
      for (let to = 0; to < 12; to++) epB[to] = epA[mv.ep[to]];
      udMove[ud * 10 + k] = encPermFrom(epB, 0, 8);
    }
  }
  const sp4 = new Array(4);
  for (let sp = 0; sp < 24; sp++) {
    decPerm(sp, 4, sp4);
    for (let i = 0; i < 8; i++) epA[i] = i;
    for (let i = 0; i < 4; i++) epA[8 + i] = 8 + sp4[i];
    for (let k = 0; k < 10; k++) {
      const mv = MOVE[P2[k]];
      for (let to = 0; to < 12; to++) epB[to] = epA[mv.ep[to]];
      slicePermMove[sp * 10 + k] = encSlicePerm(epB);
    }
  }
  edgeOrderMove = new Uint16Array(40320 * 18);
  for (let eoC = 0; eoC < 40320; eoC++) {
    decPerm(eoC, 8, perm);
    for (let i = 0; i < 8; i++) epA[i] = perm[i];
    for (let i = 8; i < 12; i++) epA[i] = i;
    for (let m = 0; m < 18; m++) {
      const mv = MOVE[m];
      for (let to = 0; to < 12; to++) epB[to] = epA[mv.ep[to]];
      edgeOrderMove[eoC * 18 + m] = encEdgeOrder(epB);
    }
  }

  // Pruning tables by BFS from the solved coordinate.
  flipSlicePrune = new Uint8Array(2048 * 495).fill(255);
  {
    const q = new Int32Array(2048 * 495);
    let head = 0, tail = 0;
    flipSlicePrune[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const idx = q[head++];
      const fl = (idx / 495) | 0, sl = idx - fl * 495;
      const d = flipSlicePrune[idx] + 1;
      const fb = fl * 18, sb = sl * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = flipMove[fb + m] * 495 + sliceMove[sb + m];
        if (flipSlicePrune[nidx] === 255) { flipSlicePrune[nidx] = d; q[tail++] = nidx; }
      }
    }
  }
  twistSlicePrune = new Uint8Array(2187 * 495).fill(255);
  {
    const q = new Int32Array(2187 * 495);
    let head = 0, tail = 0;
    twistSlicePrune[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const idx = q[head++];
      const tw = (idx / 495) | 0, sl = idx - tw * 495;
      const d = twistSlicePrune[idx] + 1;
      const tb = tw * 18, sb = sl * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = twistMove[tb + m] * 495 + sliceMove[sb + m];
        if (twistSlicePrune[nidx] === 255) { twistSlicePrune[nidx] = d; q[tail++] = nidx; }
      }
    }
  }
  cornerSlicePrune = new Uint8Array(40320 * 24).fill(255);
  {
    const q = new Int32Array(40320 * 24);
    let head = 0, tail = 0;
    cornerSlicePrune[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const idx = q[head++];
      const cp = (idx / 24) | 0, sp = idx - cp * 24;
      const d = cornerSlicePrune[idx] + 1;
      const cb = cp * 18, sb = sp * 10;
      for (let k = 0; k < 10; k++) {
        const nidx = cornerMove[cb + P2[k]] * 24 + slicePermMove[sb + k];
        if (cornerSlicePrune[nidx] === 255) { cornerSlicePrune[nidx] = d; q[tail++] = nidx; }
      }
    }
  }
  edgeSlicePrune = new Uint8Array(40320 * 24).fill(255);
  {
    const q = new Int32Array(40320 * 24);
    let head = 0, tail = 0;
    edgeSlicePrune[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const idx = q[head++];
      const ud = (idx / 24) | 0, sp = idx - ud * 24;
      const d = edgeSlicePrune[idx] + 1;
      const ub = ud * 10, sb = sp * 10;
      for (let k = 0; k < 10; k++) {
        const nidx = udMove[ub + k] * 24 + slicePermMove[sb + k];
        if (edgeSlicePrune[nidx] === 255) { edgeSlicePrune[nidx] = d; q[tail++] = nidx; }
      }
    }
  }
  cornerDist = new Uint8Array(40320).fill(255);
  {
    const q = new Int32Array(40320);
    let head = 0, tail = 0;
    cornerDist[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const cp = q[head++];
      const d = cornerDist[cp] + 1;
      const cb = cp * 18;
      for (let m = 0; m < 18; m++) {
        const ncp = cornerMove[cb + m];
        if (cornerDist[ncp] === 255) { cornerDist[ncp] = d; q[tail++] = ncp; }
      }
    }
  }
  edgeOrderDist = new Uint8Array(40320).fill(255);
  {
    const q = new Int32Array(40320);
    let head = 0, tail = 0;
    edgeOrderDist[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const e = q[head++];
      const d = edgeOrderDist[e] + 1;
      const eb = e * 18;
      for (let m = 0; m < 18; m++) {
        const ne = edgeOrderMove[eb + m];
        if (edgeOrderDist[ne] === 255) { edgeOrderDist[ne] = d; q[tail++] = ne; }
      }
    }
  }
  // Combined flip + twist distance: exact moves to reach (fl = 0, tw = 0), ignoring slice.
  flipTwistDist = new Uint8Array(2048 * 2187).fill(255);
  {
    const FT = flipTwistDist, FM = flipMove, TM = twistMove;
    const queue = new Int32Array(2048 * 2187);
    let head = 0, tail = 0;
    FT[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const idx = queue[head++];
      const d = FT[idx] + 1;
      const fl = (idx / 2187) | 0, tw = idx - fl * 2187;
      const fb = fl * 18, tb = tw * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = FM[fb + m] * 2187 + TM[tb + m];
        if (FT[nidx] === 255) {
          FT[nidx] = d;
          queue[tail++] = nidx;
        }
      }
    }
  }
  // Combined slice-position + slice-order distance: exact moves to reach (sl = 0, slice order = 0).
  // Slice order is the order of the four slice cubies read by position (a permutation of 8..11).
  sliceOrderMove = new Uint16Array(24 * 18);
  {
    const epA2 = new Array(12), epB2 = new Array(12), so4 = new Array(4);
    for (let so = 0; so < 24; so++) {
      decPerm(so, 4, so4);
      for (let i = 0; i < 8; i++) epA2[i] = i;
      for (let i = 0; i < 4; i++) epA2[8 + i] = 8 + so4[i];
      for (let m = 0; m < 18; m++) {
        const mv = MOVE[m];
        for (let to = 0; to < 12; to++) epB2[to] = epA2[mv.ep[to]];
        sliceOrderMove[so * 18 + m] = encSliceOrder(epB2);
      }
    }
  }
  sliceOrderDist = new Uint8Array(495 * 24).fill(255);
  {
    const q = new Int32Array(495 * 24);
    let head = 0, tail = 0;
    sliceOrderDist[0] = 0; q[tail++] = 0;
    while (head < tail) {
      const idx = q[head++];
      const sl = (idx / 24) | 0, so = idx - sl * 24;
      const d = sliceOrderDist[idx] + 1;
      const sb = sl * 18, ob = so * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = sliceMove[sb + m] * 24 + sliceOrderMove[ob + m];
        if (sliceOrderDist[nidx] === 255) { sliceOrderDist[nidx] = d; q[tail++] = nidx; }
      }
    }
  }

  // Slice-order-aware phase-1 bound. A phase-1 ending needs the slice edges in
  // the slice (sl = 0) but in any order, and the order it lands in prices into
  // phase 2 through the slice permutation. sliceToSliceDist is the exact move
  // count to reach sl = 0 from each (slice, slice-order) pair, and sliceOrderLB
  // adds the cheapest phase-2 slice cost of the order landed in, so both stay
  // valid lower bounds for phase 1 and for the total length.
  {
    const spLB = new Uint8Array(24);
    for (let sp = 0; sp < 24; sp++) {
      let mc = 255, me = 255;
      for (let cp = 0; cp < 40320; cp++) { const v = cornerSlicePrune[cp * 24 + sp]; if (v < mc) mc = v; }
      for (let ud = 0; ud < 40320; ud++) { const v = edgeSlicePrune[ud * 24 + sp]; if (v < me) me = v; }
      spLB[sp] = mc > me ? mc : me;
    }
    sliceToSliceDist = new Uint8Array(495 * 24).fill(255);
    sliceOrderLB = new Uint8Array(495 * 24).fill(255);
    const buckets = [];
    for (let d = 0; d < 64; d++) buckets.push([]);
    for (let sp = 0; sp < 24; sp++) {
      sliceToSliceDist[sp] = 0;
      sliceOrderLB[sp] = spLB[sp];
      buckets[spLB[sp]].push(sp);
    }
    // BFS for the plain distance to the slice.
    {
      const q = new Int32Array(495 * 24);
      let head = 0, tail = 0;
      for (let sp = 0; sp < 24; sp++) q[tail++] = sp;
      while (head < tail) {
        const idx = q[head++];
        const sl = (idx / 24) | 0, so = idx - sl * 24;
        const d = sliceToSliceDist[idx] + 1;
        const sb = sl * 18, ob = so * 18;
        for (let m = 0; m < 18; m++) {
          const nidx = sliceMove[sb + m] * 24 + sliceOrderMove[ob + m];
          if (sliceToSliceDist[nidx] === 255) { sliceToSliceDist[nidx] = d; q[tail++] = nidx; }
        }
      }
    }
    // Bucket Dijkstra seeded with the per-order phase-2 slice costs.
    for (let d = 0; d < 64; d++) {
      const bucket = buckets[d];
      for (let bi = 0; bi < bucket.length; bi++) {
        const idx = bucket[bi];
        if (sliceOrderLB[idx] !== d) continue;
        const sl = (idx / 24) | 0, so = idx - sl * 24;
        const sb = sl * 18, ob = so * 18;
        for (let m = 0; m < 18; m++) {
          const nidx = sliceMove[sb + m] * 24 + sliceOrderMove[ob + m];
          if (sliceOrderLB[nidx] > d + 1) {
            sliceOrderLB[nidx] = d + 1;
            if (d + 1 < 64) buckets[d + 1].push(nidx);
          }
        }
      }
    }
  }

  // Phase-2-aware lower bounds for phase 1: for each corner permutation, the cheapest
  // (moves to some ending + that ending's best phase-2 corner bound), by bucket Dijkstra
  // over the corner-move graph seeded with per-permutation phase-2 minima.
  {
    const csMin = new Uint8Array(40320);
    for (let cp = 0; cp < 40320; cp++) {
      let mn = 255;
      for (let sp = 0; sp < 24; sp++) {
        const v = cornerSlicePrune[cp * 24 + sp];
        if (v < mn) mn = v;
      }
      csMin[cp] = mn;
    }
    cornerPhase2LB = distTransform(csMin, cornerMove);
  }
  // Same for the UD edge order coordinate (at a phase-1 ending, UD edge perm equals edge order).
  {
    const esMin = new Uint8Array(40320);
    for (let e = 0; e < 40320; e++) {
      let mn = 255;
      for (let sp = 0; sp < 24; sp++) {
        const v = edgeSlicePrune[e * 24 + sp];
        if (v < mn) mn = v;
      }
      esMin[e] = mn;
    }
    edgePhase2LB = distTransform(esMin, edgeOrderMove);
  }

  // Combined corner and edge-order move tables: one lookup yields the next coordinate
  // and its phase-2-aware lower bound, packed into a single int.
  cplMove = packMoveLB(cornerMove, cornerPhase2LB);
  eolMove = packMoveLB(edgeOrderMove, edgePhase2LB);

  // Meet-in-the-middle table: shortest solving sequence for phase-2 states within MITM_DEPTH
  // moves of solved, packed as len * 10^8 + base-10 code of P2 move indices.
  mitmKeys = new Float64Array(MITM_SIZE).fill(-1);
  mitmVals = new Int32Array(MITM_SIZE);
  mitmInsert(0, 0, 0, 0, 0);
  mitmDfs(0, 0, 0, -1, 0, 0);

  // Restricted phase-2-aware bounds: like cornerPhase2LB and edgePhase2LB, but seeded
  // only from endings whose phase-2 distance is at most k. When a search targets a
  // total length that forces phase 2 under k, these bounds are valid and sharper.
  const csMin8 = new Uint8Array(40320).fill(255), esMin8 = new Uint8Array(40320).fill(255);
  const csMin5 = new Uint8Array(40320).fill(255), esMin5 = new Uint8Array(40320).fill(255);
  for (let s = 0; s < MITM_SIZE; s++) {
    const key = mitmKeys[s];
    if (key === -1) continue;
    const dist = (mitmVals[s] / 100000000) | 0;
    const ud = ((key / 24) | 0) % 40320;
    const cp = (key / (24 * 40320)) | 0;
    if (dist < csMin8[cp]) csMin8[cp] = dist;
    if (dist < esMin8[ud]) esMin8[ud] = dist;
    if (dist <= 5) {
      if (dist < csMin5[cp]) csMin5[cp] = dist;
      if (dist < esMin5[ud]) esMin5[ud] = dist;
    }
  }
  const g8c = distTransform(csMin8, cornerMove);
  const g8e = distTransform(esMin8, edgeOrderMove);
  const g5c = distTransform(csMin5, cornerMove);
  const g5e = distTransform(esMin5, edgeOrderMove);
  cplMove8 = packMoveLB(cornerMove, g8c);
  eolMove8 = packMoveLB(edgeOrderMove, g8e);
  cplMove5 = packMoveLB(cornerMove, g5c);
  eolMove5 = packMoveLB(edgeOrderMove, g5e);
}

// Bucket Dijkstra over a move graph: out[x] = min over y of dist(x,y) + seed[y], where
// seed values of 255 mean "not an ending". The graph is undirected, so multi-source
// relaxation from the seeds computes the transform.
function distTransform(seed, moveTable) {
  const out = new Uint8Array(40320).fill(255);
  const buckets = [];
  for (let d = 0; d < 64; d++) buckets.push([]);
  for (let x = 0; x < 40320; x++) {
    if (seed[x] < 64) { out[x] = seed[x]; buckets[seed[x]].push(x); }
  }
  for (let d = 0; d < 64; d++) {
    const bucket = buckets[d];
    for (let bi = 0; bi < bucket.length; bi++) {
      const x = bucket[bi];
      if (out[x] !== d) continue;
      const xb = x * 18;
      for (let m = 0; m < 18; m++) {
        const nx = moveTable[xb + m];
        if (out[nx] > d + 1) {
          out[nx] = d + 1;
          if (d + 1 < 64) buckets[d + 1].push(nx);
        }
      }
    }
  }
  return out;
}

function packMoveLB(moveTable, lb) {
  const out = new Int32Array(40320 * 18);
  for (let x = 0; x < 40320; x++) {
    for (let m = 0; m < 18; m++) {
      const nx = moveTable[x * 18 + m];
      out[x * 18 + m] = nx | (lb[nx] << 16);
    }
  }
  return out;
}

function mitmInsert(cp, ud, sp, code, len) {
  const key = (cp * 40320 + ud) * 24 + sp;
  const s = mitmSlot(key);
  if (mitmKeys[s] === key) {
    const oldLen = (mitmVals[s] / 100000000) | 0;
    if (len >= oldLen) return;
  }
  mitmKeys[s] = key;
  mitmVals[s] = len * 100000000 + code;
}

function mitmDfs(cp, ud, sp, prevFace, code, len) {
  if (len >= MITM_DEPTH) return;
  const cb = cp * 18, ub = ud * 10, sb = sp * 10;
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const face = (m / 3) | 0;
    if (!moveAllowed(face, prevFace)) continue;
    const ncp = cornerMove[cb + m], nud = udMove[ub + k], nsp = slicePermMove[sb + k];
    // A state already reached by a path no longer than this one needs no expansion:
    // every continuation from here is matched or beaten through the shorter path.
    const ex = mitmGet(ncp, nud, nsp);
    if (ex >= 0 && ((ex / 100000000) | 0) <= len + 1) continue;
    const invK = P2_INDEX[invMove(m)];
    const ncode = invK + 10 * code;
    mitmInsert(ncp, nud, nsp, ncode, len + 1);
    mitmDfs(ncp, nud, nsp, face, ncode, len + 1);
  }
}

function h1(tw, fl, sl) {
  const a = flipSlicePrune[fl * 495 + sl];
  const b = twistSlicePrune[tw * 495 + sl];
  return a > b ? a : b;
}
function h2(cp, ud, sp) {
  const a = cornerSlicePrune[cp * 24 + sp];
  const b = edgeSlicePrune[ud * 24 + sp];
  return a > b ? a : b;
}

// ---------------------------------------------------------------- search state
let NODES = 0;
let NODE_LIMIT = 0;
let OUT_OF_BUDGET = false;
let BEST_LEN = 100;
let BEST_MOVES = null; // moves in the original cube's orientation
let TARGET_LEN = 29; // enumeration prunes branches that cannot finish within this length
let CUR_CPL = null, CUR_EOL = null; // packed move tables for the current enumeration
let ORIG_CUBE = null;
let MAP_BACK = null; // variant move list -> original move list
let P2_CACHE = new Map(); // (cp,ud,sp) key -> {moves} exact, or {lb} proven lower bound

function faceOf(m) { return (m / 3) | 0; }
function moveAllowed(face, prevFace) {
  if (prevFace < 0) return true;
  if (face === prevFace) return false;
  if (face % 3 === prevFace % 3 && face < prevFace) return false;
  return true;
}

const QUARTERS = [1, 2, 3]; // power -> quarter turns
function powerOfQuarters(q) { return q === 1 ? 0 : q === 2 ? 1 : 2; }
function invMove(m) { return faceOf(m) * 3 + powerOfQuarters((4 - QUARTERS[m % 3]) % 4); }
function invertSeq(moves) {
  const out = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) out[i] = invMove(moves[moves.length - 1 - i]);
  return out;
}

// Merge same-face neighbours and A B A patterns (B opposite A) until stable.
function simplify(moves) {
  let cur = moves.slice();
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i + 1 < cur.length; i++) {
      if (faceOf(cur[i]) === faceOf(cur[i + 1])) {
        const q = (QUARTERS[cur[i] % 3] + QUARTERS[cur[i + 1] % 3]) % 4;
        if (q === 0) cur.splice(i, 2);
        else cur.splice(i, 2, faceOf(cur[i]) * 3 + powerOfQuarters(q));
        changed = true;
        break;
      }
    }
    if (changed) continue;
    for (let i = 0; i + 2 < cur.length; i++) {
      const f0 = faceOf(cur[i]), f1 = faceOf(cur[i + 1]), f2 = faceOf(cur[i + 2]);
      if (f2 === f0 && f1 !== f0 && f1 % 3 === f0 % 3) {
        const q = (QUARTERS[cur[i] % 3] + QUARTERS[cur[i + 2] % 3]) % 4;
        if (q === 0) cur.splice(i, 3, cur[i + 1]);
        else cur.splice(i, 3, cur[i + 1], f0 * 3 + powerOfQuarters(q));
        changed = true;
        break;
      }
    }
  }
  return cur;
}

function considerCandidate(variantMoves) {
  const mapped = simplify(MAP_BACK(variantMoves));
  if (mapped.length >= BEST_LEN) return;
  if (!isSolvedCubie(applyMoves(ORIG_CUBE, mapped))) return;
  BEST_LEN = mapped.length;
  BEST_MOVES = mapped;
}

// ---------------------------------------------------------------- phase 2 (exact IDA* + MITM)
const p2Stack = new Int8Array(24);
let p2FoundLen = 0;
const p2OrdMove = [];
const p2OrdScore = [];
for (let d = 0; d < 24; d++) { p2OrdMove.push(new Int8Array(10)); p2OrdScore.push(new Int32Array(10)); }

function dfs2(cp, ud, sp, rem, prevFace, depth) {
  if (++NODES > NODE_LIMIT) { OUT_OF_BUDGET = true; return false; }
  if (cp === 0 && ud === 0 && sp === 0) { p2FoundLen = depth; return true; }
  if (rem === 0) return false;
  const hh = h2(cp, ud, sp);
  if (hh > rem) return false;
  if (hh <= MITM_DEPTH) {
    const mitmVal = mitmGet(cp, ud, sp);
    if (mitmVal >= 0) {
      const mlen = (mitmVal / 100000000) | 0;
      if (mlen <= rem) {
        let code = mitmVal - mlen * 100000000;
        for (let i = 0; i < mlen; i++) { p2Stack[depth + i] = P2[code % 10]; code = (code / 10) | 0; }
        p2FoundLen = depth + mlen;
        return true;
      }
      return false; // exact distance known and larger than rem
    }
  }
  const ordM = p2OrdMove[depth], ordS = p2OrdScore[depth];
  let cnt = 0;
  const cb = cp * 18, ub = ud * 10, sb = sp * 10;
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const face = faceOf(m);
    if (!moveAllowed(face, prevFace)) continue;
    const h = h2(cornerMove[cb + m], udMove[ub + k], slicePermMove[sb + k]);
    if (h > rem - 1) continue;
    let pos = cnt++;
    while (pos > 0 && ordS[pos - 1] > h) { ordS[pos] = ordS[pos - 1]; ordM[pos] = ordM[pos - 1]; pos--; }
    ordS[pos] = h; ordM[pos] = k;
  }
  for (let i = 0; i < cnt; i++) {
    const k = ordM[i];
    const m = P2[k];
    p2Stack[depth] = m;
    if (dfs2(cornerMove[cb + m], udMove[ub + k], slicePermMove[sb + k], rem - 1, faceOf(m), depth + 1)) return true;
    if (OUT_OF_BUDGET) return false;
  }
  return false;
}

// Any phase-2 solution of length <= maxDepth, found by one bounded DFS (not proven
// shortest). Used for greedy incumbents, where speed matters more than optimality.
function phase2Greedy(cp, ud, sp, maxDepth) {
  p2FoundLen = -1;
  if (dfs2(cp, ud, sp, maxDepth, -1, 0)) return Array.from(p2Stack.slice(0, p2FoundLen));
  return null;
}

// Shortest phase-2 solution of length <= maxDepth, or null.
function phase2Solve(cp, ud, sp, maxDepth) {
  if (maxDepth > 18) maxDepth = 18;
  const key = (cp * 40320 + ud) * 24 + sp;
  const cached = P2_CACHE.get(key);
  let startBound = h2(cp, ud, sp);
  if (cached !== undefined) {
    if (cached.moves !== undefined) return cached.moves.length <= maxDepth ? cached.moves : null;
    if (cached.lb > maxDepth) return null;
    if (cached.lb > startBound) startBound = cached.lb;
  }
  if (startBound > maxDepth) {
    P2_CACHE.set(key, { lb: startBound });
    return null;
  }
  for (let bound = startBound; bound <= maxDepth; bound++) {
    p2FoundLen = -1;
    if (dfs2(cp, ud, sp, bound, -1, 0)) {
      const moves = Array.from(p2Stack.slice(0, p2FoundLen));
      P2_CACHE.set(key, { moves });
      return moves;
    }
    if (OUT_OF_BUDGET) {
      // Bounds below this one completed without success, so the optimum is at least bound.
      P2_CACHE.set(key, { lb: bound });
      return null;
    }
  }
  P2_CACHE.set(key, { lb: maxDepth + 1 });
  return null;
}

// ---------------------------------------------------------------- phase 1
const p1Stack = new Int8Array(20);
const epStack = [];
for (let d = 0; d < 20; d++) epStack.push(new Int8Array(12));
const FACE_OF = new Int8Array(18);
for (let m = 0; m < 18; m++) FACE_OF[m] = (m / 3) | 0;

const rootEp = new Int8Array(12);
const leafEp = new Int8Array(12);
const leafEpTmp = new Int8Array(12);

let leafBuckets = null;
function leafPhase1(d1, cp) {
  for (let i = 0; i < 12; i++) leafEp[i] = rootEp[i];
  for (let d = 0; d < d1; d++) {
    const src = MOVE_EP[p1Stack[d]];
    for (let to = 0; to < 12; to++) leafEpTmp[to] = leafEp[src[to]];
    leafEp.set(leafEpTmp);
  }
  const ud = encUDEdgePerm(leafEp);
  const sp = encSlicePerm(leafEp);
  const lb2 = h2(cp, ud, sp);
  if (d1 + lb2 > TARGET_LEN) return;
  leafBuckets[lb2].push([cp, ud, sp, Array.from(p1Stack.slice(0, d1))]);
}

// Solve phase 2 for the collected endings, cheapest lower bound first, so the incumbent
// drops as early as possible and later endings face a tighter bound. Each leaf's search
// carries a node cap: with a loose bound, proving one leaf's exact phase-2 length can
// cost more than the leaf is worth, and skipped leaves stay reachable through other
// endings. Duplicate phase-2 states are solved once.
function processLeaves(d1) {
  const seen = new Set();
  for (let lb2 = 0; lb2 < leafBuckets.length; lb2++) {
    if (d1 + lb2 > TARGET_LEN) break;
    const bucket = leafBuckets[lb2];
    for (let i = 0; i < bucket.length; i++) {
      const bound = TARGET_LEN - d1;
      if (lb2 > bound) break;
      const leaf = bucket[i];
      const key = (leaf[0] * 40320 + leaf[1]) * 24 + leaf[2];
      if (seen.has(key)) continue;
      seen.add(key);
      const globalLimit = NODE_LIMIT;
      NODE_LIMIT = Math.min(globalLimit, NODES + (bound >= 9 ? 12000 : 1500));
      const sol2 = phase2Solve(leaf[0], leaf[1], leaf[2], bound);
      const capped = OUT_OF_BUDGET && NODES < globalLimit;
      NODE_LIMIT = globalLimit;
      if (capped) OUT_OF_BUDGET = false;
      if (sol2 !== null) considerCandidate(leaf[3].concat(sol2));
      if (OUT_OF_BUDGET || BEST_LEN <= 14) return;
    }
  }
}

// Enumerate every phase-1 ending at exact depth (target), feeding leaves to phase 2.
// Pruning checks run cheapest-first so most moves die on the first table lookup.
// Surviving children are visited in order of increasing lower bound, which reaches
// promising endings far sooner than a fixed move order.
const chM = new Int32Array(16 * 18), chTw = new Int32Array(16 * 18), chFl = new Int32Array(16 * 18);
const chSl = new Int32Array(16 * 18), chCp = new Int32Array(16 * 18), chEo = new Int32Array(16 * 18);
const chSo = new Int32Array(16 * 18);
const chLb = new Int32Array(16 * 18);
function dfs1Enum(tw, fl, sl, cp, eoC, soC, rem, prevFace, depth, target, lbHere) {
  if (++NODES > NODE_LIMIT) { OUT_OF_BUDGET = true; return; }
  if (rem === 0) {
    if (tw === 0 && fl === 0 && sl === 0) leafPhase1(target, cp);
    return;
  }
  if (depth + lbHere > TARGET_LEN) return;
  const TM = twistMove, FM = flipMove, SM = sliceMove, SOM = sliceOrderMove;
  const FS = flipSlicePrune, TS = twistSlicePrune, FT = flipTwistDist, CPL = CUR_CPL, EOL = CUR_EOL;
  const STD = sliceToSliceDist, SOLB = sliceOrderLB;
  const tb = tw * 18, fb = fl * 18, sb = sl * 18, cb = cp * 18, eb = eoC * 18, sob = soC * 18;
  const nextDepth = depth + 1;
  const rem1 = rem - 1;
  const best = TARGET_LEN;
  const allowed = rem === 1 ? ALLOWED_LAST[prevFace + 1] : ALLOWED[prevFace + 1];
  const base = depth * 18;
  let nch = 0;
  for (let ai = 0; ai < allowed.length; ai++) {
    const m = allowed[ai];
    const nsl = SM[sb + m];
    const ntw = TM[tb + m];
    const b = TS[ntw * 495 + nsl];
    if (b > rem1) continue;
    const nfl = FM[fb + m];
    const a = FS[nfl * 495 + nsl];
    let lb = a > b ? a : b;
    if (lb > rem1) continue;
    const ft = FT[nfl * 2187 + ntw];
    if (ft > rem1) continue;
    if (ft > lb) lb = ft;
    const nso = SOM[sob + m];
    if (STD[nsl * 24 + nso] > rem1) continue;
    const solb = SOLB[nsl * 24 + nso];
    if (solb > lb) lb = solb;
    if (nextDepth + lb > best) continue;
    const c = CPL[cb + m];
    const cl = c >> 16;
    if (cl > lb) lb = cl;
    if (nextDepth + lb > best) continue;
    const e = EOL[eb + m];
    const el = e >> 16;
    if (el > lb) lb = el;
    if (nextDepth + lb > best) continue;
    // Insert into the child list keeping lower bounds ascending.
    let pos = base + nch;
    while (pos > base && chLb[pos - 1] > lb) {
      chM[pos] = chM[pos - 1]; chTw[pos] = chTw[pos - 1]; chFl[pos] = chFl[pos - 1];
      chSl[pos] = chSl[pos - 1]; chCp[pos] = chCp[pos - 1]; chEo[pos] = chEo[pos - 1];
      chSo[pos] = chSo[pos - 1];
      chLb[pos] = chLb[pos - 1];
      pos--;
    }
    chM[pos] = m; chTw[pos] = ntw; chFl[pos] = nfl; chSl[pos] = nsl;
    chCp[pos] = c & 65535; chEo[pos] = e & 65535; chSo[pos] = nso; chLb[pos] = lb;
    nch++;
  }
  for (let i = 0; i < nch; i++) {
    const pos = base + i;
    const m = chM[pos];
    p1Stack[depth] = m;
    dfs1Enum(chTw[pos], chFl[pos], chSl[pos], chCp[pos], chEo[pos], chSo[pos], rem1, FACE_OF[m], nextDepth, target, chLb[pos]);
    if (OUT_OF_BUDGET) return;
    if (BEST_LEN <= 14) return;
  }
}

// Enumerate phase-1 endings of one exact depth for one variant cube, then run phase 2
// on the endings that were found. The packed tables carry the lower bounds for this
// enumeration; restricted tables apply when the target forces a short phase 2.
function enumVariantDepth(c, mapBack, d1, cpl, eol) {
  MAP_BACK = mapBack;
  CUR_CPL = cpl;
  CUR_EOL = eol;
  const { tw, fl, sl, cp, eoC, soC } = coordsOf(c);
  for (let i = 0; i < 12; i++) rootEp[i] = c.ep[i];
  leafBuckets = [];
  for (let i = 0; i < 19; i++) leafBuckets.push([]);
  // Hold back a slice of the allowance so endings found before the walk runs out of
  // nodes still get their phase-2 searches.
  const lim = NODE_LIMIT;
  NODE_LIMIT = lim - Math.min(250000, Math.max(0, (lim - NODES) >> 1));
  dfs1Enum(tw, fl, sl, cp, eoC, soC, d1, -1, 0, d1, fullLB(tw, fl, sl, cp, eoC, soC));
  const complete = !OUT_OF_BUDGET;
  NODE_LIMIT = lim;
  if (NODES < lim) OUT_OF_BUDGET = false;
  processLeaves(d1);
  // Cheapest ending bound seen, used to rank views after seeding.
  let seen = 99;
  for (let lb2 = 0; lb2 < leafBuckets.length; lb2++) {
    if (leafBuckets[lb2].length > 0) { seen = d1 + lb2; break; }
  }
  return { seen, complete };
}

// Moves allowed after each previous face (index prevFace + 1; prevFace -1 = start).
// Side faces come first: U/D moves never reduce the phase-1 lower bound, so trying them
// last reaches phase-1 endings sooner.
const FACE_PRIORITY = [1, 2, 4, 5, 0, 3];
const ALLOWED = [];
for (let pf = -1; pf < 6; pf++) {
  const list = [];
  for (const face of FACE_PRIORITY) {
    if (!moveAllowed(face, pf)) continue;
    for (let p = 0; p < 3; p++) list.push(face * 3 + p);
  }
  ALLOWED.push(Int8Array.from(list));
}
// Same, but without U/D faces: the last phase-1 move never needs to be a U/D move, because
// stripping it leaves a shorter phase-1 ending whose phase 2 starts with that move.
const ALLOWED_LAST = [];
for (let pf = -1; pf < 6; pf++) {
  const list = [];
  for (let m = 0; m < 18; m++) {
    const f = faceOf(m);
    if (f !== 0 && f !== 3 && moveAllowed(f, pf)) list.push(m);
  }
  ALLOWED_LAST.push(Int8Array.from(list));
}

// First phase-1 ending at exact depth (for the greedy incumbent).
function dfs1First(tw, fl, sl, rem, prevFace, depth) {
  if (++NODES > NODE_LIMIT) { OUT_OF_BUDGET = true; return false; }
  if (rem === 0) return tw === 0 && fl === 0 && sl === 0;
  const tb = tw * 18, fb = fl * 18, sb = sl * 18;
  for (let m = 0; m < 18; m++) {
    const face = faceOf(m);
    if (!moveAllowed(face, prevFace)) continue;
    const ntw = twistMove[tb + m], nfl = flipMove[fb + m], nsl = sliceMove[sb + m];
    if (h1(ntw, nfl, nsl) > rem - 1) continue;
    const epCur = epStack[depth], epNext = epStack[depth + 1];
    const src = MOVE_EP[m];
    for (let to = 0; to < 12; to++) epNext[to] = epCur[src[to]];
    p1Stack[depth] = m;
    if (dfs1First(ntw, nfl, nsl, rem - 1, face, depth + 1)) return true;
    if (OUT_OF_BUDGET) return false;
  }
  return false;
}

function coordsOf(c) {
  return { tw: encTwist(c.co), fl: encFlip(c.eo), sl: encSlice(c.ep), cp: encCornerPerm(c.cp), eoC: encEdgeOrder(c.ep), soC: encSliceOrder(c.ep) };
}

function fullLB(tw, fl, sl, cp, eoC, soC) {
  let h = h1(tw, fl, sl);
  const ft = flipTwistDist[fl * 2187 + tw];
  if (ft > h) h = ft;
  const b = cornerPhase2LB[cp];
  if (b > h) h = b;
  const e = edgePhase2LB[eoC];
  if (e > h) h = e;
  const s = sliceOrderDist[sl * 24 + soC];
  if (s > h) h = s;
  const g = sliceOrderLB[sl * 24 + soC];
  if (g > h) h = g;
  return h;
}

function seedEpStack(c) {
  for (let i = 0; i < 12; i++) epStack[0][i] = c.ep[i];
}

// One complete two-phase solution for cube c (variant orientation), or null.
function greedySolve(c) {
  const { tw, fl, sl } = coordsOf(c);
  seedEpStack(c);
  const lb = h1(tw, fl, sl);
  for (let d1 = lb; d1 <= 12; d1++) {
    if (dfs1First(tw, fl, sl, d1, -1, 0)) {
      const ep = epStack[d1];
      const cp = encCornerPerm(applyMoves(c, Array.from(p1Stack.slice(0, d1))).cp);
      const sol2 = phase2Greedy(cp, encUDEdgePerm(ep), encSlicePerm(ep), 18);
      if (sol2 === null) return null;
      return Array.from(p1Stack.slice(0, d1)).concat(sol2);
    }
    if (OUT_OF_BUDGET) return null;
  }
  return null;
}

// ---------------------------------------------------------------- rotations
const CORNER_POS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_POS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];
const CORNER_NORMALS = [
  [[0, 1, 0], [1, 0, 0], [0, 0, 1]], [[0, 1, 0], [0, 0, 1], [-1, 0, 0]],
  [[0, 1, 0], [-1, 0, 0], [0, 0, -1]], [[0, 1, 0], [0, 0, -1], [1, 0, 0]],
  [[0, -1, 0], [0, 0, 1], [1, 0, 0]], [[0, -1, 0], [-1, 0, 0], [0, 0, 1]],
  [[0, -1, 0], [0, 0, -1], [-1, 0, 0]], [[0, -1, 0], [1, 0, 0], [0, 0, -1]],
];
const EDGE_NORMALS = [
  [[0, 1, 0], [1, 0, 0]], [[0, 1, 0], [0, 0, 1]], [[0, 1, 0], [-1, 0, 0]], [[0, 1, 0], [0, 0, -1]],
  [[0, -1, 0], [1, 0, 0]], [[0, -1, 0], [0, 0, 1]], [[0, -1, 0], [-1, 0, 0]], [[0, -1, 0], [0, 0, -1]],
  [[0, 0, 1], [1, 0, 0]], [[0, 0, 1], [-1, 0, 0]], [[0, 0, -1], [-1, 0, 0]], [[0, 0, -1], [1, 0, 0]],
];
const FACE_NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const eqVec = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function buildRotation(rotFn) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    let from = -1;
    for (let p = 0; p < 8; p++) if (eqVec(rotFn(CORNER_POS[p]), CORNER_POS[to])) { from = p; break; }
    cp[to] = from;
    const n = rotFn(CORNER_NORMALS[from][0]);
    co[to] = CORNER_NORMALS[to].findIndex((v) => eqVec(v, n));
  }
  for (let to = 0; to < 12; to++) {
    let from = -1;
    for (let p = 0; p < 12; p++) if (eqVec(rotFn(EDGE_POS[p]), EDGE_POS[to])) { from = p; break; }
    ep[to] = from;
    eo[to] = eqVec(rotFn(EDGE_NORMALS[from][0]), EDGE_NORMALS[to][0]) ? 0 : 1;
  }
  const faceMap = FACE_NORMALS.map((n) => FACE_NORMALS.findIndex((v) => eqVec(v, rotFn(n))));
  return { cubie: { cp, co, ep, eo }, faceMap };
}

const ROT_X = buildRotation((v) => [v[0], -v[2], v[1]]);
const ROT_Z = buildRotation((v) => [-v[1], v[0], v[2]]);
function faceMapFn(rot) {
  return (moves) => moves.map((m) => rot.faceMap[faceOf(m)] * 3 + (m % 3));
}

// ---------------------------------------------------------------- window shortening
const winStack = new Int8Array(16);
const winEpStack = [];
for (let d = 0; d < 16; d++) winEpStack.push(new Int8Array(12));
const winOrdMove = [];
const winOrdScore = [];
for (let d = 0; d < 16; d++) { winOrdMove.push(new Int8Array(18)); winOrdScore.push(new Int32Array(18)); }
let winLen = 0;

function dfsWin(tw, fl, sl, cp, eoC, soC, rem, prevFace, depth) {
  if (++NODES > NODE_LIMIT) { OUT_OF_BUDGET = true; return false; }
  if (tw === 0 && fl === 0 && sl === 0 && cp === 0) {
    const ep = winEpStack[depth];
    let id = true;
    for (let i = 0; i < 12; i++) if (ep[i] !== i) { id = false; break; }
    if (id) { winLen = depth; return true; }
  }
  if (rem === 0) return false;
  if (fullLB(tw, fl, sl, cp, eoC, soC) > rem) return false;
  const ordM = winOrdMove[depth], ordS = winOrdScore[depth];
  let cnt = 0;
  const tb = tw * 18, fb = fl * 18, sb = sl * 18, cb = cp * 18, eb = eoC * 18, ob = soC * 18;
  const allowed = ALLOWED[prevFace + 1];
  for (let ai = 0; ai < allowed.length; ai++) {
    const m = allowed[ai];
    const h = fullLB(twistMove[tb + m], flipMove[fb + m], sliceMove[sb + m], cornerMove[cb + m], edgeOrderMove[eb + m], sliceOrderMove[ob + m]);
    if (h > rem - 1) continue;
    let pos = cnt++;
    while (pos > 0 && ordS[pos - 1] > h) { ordS[pos] = ordS[pos - 1]; ordM[pos] = ordM[pos - 1]; pos--; }
    ordS[pos] = h; ordM[pos] = m;
  }
  const epCur = winEpStack[depth], epNext = winEpStack[depth + 1];
  for (let i = 0; i < cnt; i++) {
    const m = ordM[i];
    const src = MOVE_EP[m];
    for (let to = 0; to < 12; to++) epNext[to] = epCur[src[to]];
    winStack[depth] = m;
    if (dfsWin(twistMove[tb + m], flipMove[fb + m], sliceMove[sb + m], cornerMove[cb + m], edgeOrderMove[eb + m], sliceOrderMove[ob + m], rem - 1, faceOf(m), depth + 1)) return true;
    if (OUT_OF_BUDGET) return false;
  }
  return false;
}

// Shortest word of length <= maxDepth solving cube x, or null.
function idaWindow(x, maxDepth) {
  const { tw, fl, sl, cp, eoC, soC } = coordsOf(x);
  for (let i = 0; i < 12; i++) winEpStack[0][i] = x.ep[i];
  const lb = fullLB(tw, fl, sl, cp, eoC, soC);
  for (let bound = lb; bound <= maxDepth; bound++) {
    if (dfsWin(tw, fl, sl, cp, eoC, soC, bound, -1, 0)) return Array.from(winStack.slice(0, winLen));
    if (OUT_OF_BUDGET) return null;
  }
  return null;
}

function windowOptimize(c, moves) {
  let cur = moves.slice();
  let improved = true;
  while (improved && !OUT_OF_BUDGET && cur.length > 14) {
    improved = false;
    const states = [c];
    for (let i = 0; i < cur.length; i++) states.push(compose(states[i], MOVE[cur[i]]));
    let stop = false;
    for (let w = Math.min(12, cur.length); w >= 7 && !stop; w--) {
      for (let i = 0; i + w <= cur.length; i++) {
        const effect = compose(invertCubie(states[i]), states[i + w]);
        const s = idaWindow(invertCubie(effect), w - 1);
        if (OUT_OF_BUDGET) { stop = true; break; }
        if (s !== null && s.length < w) {
          const cand = simplify(cur.slice(0, i).concat(s, cur.slice(i + w)));
          if (cand.length < cur.length && isSolvedCubie(applyMoves(c, cand))) {
            cur = cand;
            improved = true;
            stop = true;
            break;
          }
        }
      }
    }
  }
  return cur;
}

// ---------------------------------------------------------------- driver
// Node budgets. One pool serves every cube: a first pass gives each cube a shallow
// enumeration, then the pool flows to whichever cube currently has the longest solution.
// Counting nodes keeps the allocation identical on every run.
const TOTAL_NODES = 24000000;
const SEED_CAP = 600000;
const PASS1_CAP = 800000;
const CHUNK_NODES = 1200000;
const WINDOW_CAP = 800000;
// Nodes held back from enumeration for the window pass. Enumeration alone rarely
// exhausts its sweeps at this budget, so without a reserve the window pass never
// runs; the reserve windows the longest incumbents.
const WINDOW_RESERVE = 500000;
// Nodes held back from the main pool so the finalMoves fallback always has room
// to run inside TOTAL_NODES. Without the reserve the fallback would either get
// no budget at all or run past the cap and add an unbounded tail to the runtime.
const FALLBACK_RESERVE = 1000000;
const MAX_D1 = 14;
const IDENTITY_MAP = (moves) => moves.slice();

// Per-cube search state. The driver moves one cube at a time into the shared search
// globals, runs a bounded chunk of work, and stores the results back.
function prepareCube(faceletStr) {
  const c = parseFacelets(faceletStr);
  if (c === null || isSolvedCubie(c)) return null;
  const rotXCube = compose(c, ROT_X.cubie);
  const rotZCube = compose(c, ROT_Z.cubie);
  const mapX = faceMapFn(ROT_X);
  const mapZ = faceMapFn(ROT_Z);
  const variants = [
    { cube: c, map: IDENTITY_MAP },
    { cube: invertCubie(c), map: invertSeq },
    { cube: rotXCube, map: mapX },
    { cube: invertCubie(rotXCube), map: (mv) => mapX(invertSeq(mv)) },
    { cube: rotZCube, map: mapZ },
    { cube: invertCubie(rotZCube), map: (mv) => mapZ(invertSeq(mv)) },
  ];
  for (const v of variants) {
    const cc = coordsOf(v.cube);
    v.lb1 = h1(cc.tw, cc.fl, cc.sl);
    v.seedScore = 99;
  }
  variants.sort((a, b) => a.lb1 - b.lb1);
  return {
    cube: c,
    variants,
    bestLen: 30,
    bestMoves: null,
    p2cache: new Map(),
    d1cur: variants[0].lb1,
    vcur: 0,
    spent: 0,
    sweepCap: 1200000,
    targetCap: 23,
    minLb1: Math.min(...variants.map((v) => v.lb1)),
    seedBest: 99,
    windowed: false,
  };
}

function loadState(st) {
  ORIG_CUBE = st.cube;
  BEST_LEN = st.bestLen;
  BEST_MOVES = st.bestMoves;
  P2_CACHE = st.p2cache;
  OUT_OF_BUDGET = false;
}

function saveState(st) {
  st.bestLen = BEST_LEN;
  st.bestMoves = BEST_MOVES;
}

// Advance the (depth, view) pointer past pairs that cannot improve the incumbent.
// Enumeration targets at most targetCap moves while the incumbent is still long:
// a target of BEST_LEN - 1 with a 27-move incumbent leaves the phase-1 trees
// almost unpruned and the phase-2 bounds too loose to finish, so the search
// burns its budget proving nothing. A capped target prunes hard and any hit
// still improves the incumbent by several moves. When every pair is exhausted
// at the cap, the cap relaxes by one and the pointer restarts.
function skipUseless(st, bestLen) {
  if (st.d1cur > MAX_D1 && bestLen - 1 > st.targetCap) {
    st.targetCap++;
    st.d1cur = st.minLb1;
    st.vcur = 0;
  }
  while (st.d1cur <= MAX_D1) {
    if (st.vcur >= st.variants.length) { st.d1cur++; st.vcur = 0; continue; }
    const v = st.variants[st.vcur];
    if (st.d1cur < v.lb1 || st.d1cur >= bestLen) { st.vcur++; continue; }
    break;
  }
}

// Run enumeration for one cube until its phase-1 depth passes maxD1, its node
// allowance runs out, or the solution is already short. The pointer persists, so a
// later chunk resumes where this one stopped. The allowance is soft between
// sweeps: a sweep that starts runs to completion under its own cap, because
// cutting a sweep short throws its covered region away and the retry pays for
// that region again. Only a sweep larger than the cap aborts, and its cap
// doubles for the retry.
function enumChunk(st, maxD1, allowance) {
  loadState(st);
  const startNodes = NODES;
  const globalLimit = TOTAL_NODES - FALLBACK_RESERVE - WINDOW_RESERVE;
  while (st.d1cur <= maxD1 && BEST_LEN > 14) {
    skipUseless(st, BEST_LEN);
    if (st.d1cur > maxD1) break;
    const v = st.variants[st.vcur];
    TARGET_LEN = Math.min(BEST_LEN - 1, st.targetCap);
    const bestBefore = BEST_LEN;
    NODE_LIMIT = Math.min(globalLimit, NODES + st.sweepCap);
    // Restricted bounds apply when the target leaves phase 2 at most eight moves
    // (at most five at the deepest phase-1 depths).
    let res;
    if (TARGET_LEN - st.d1cur <= 5) res = enumVariantDepth(v.cube, v.map, st.d1cur, cplMove5, eolMove5);
    else if (st.d1cur >= TARGET_LEN - 8) res = enumVariantDepth(v.cube, v.map, st.d1cur, cplMove8, eolMove8);
    else res = enumVariantDepth(v.cube, v.map, st.d1cur, cplMove, eolMove);
    if (res.seen < v.seedScore) v.seedScore = res.seen;
    if (res.complete) {
      st.vcur++;
      st.sweepCap = 1200000;
    } else {
      // The sweep outgrew its cap (or the global pool ran dry). Double the cap
      // so the retry reaches past the covered region, and stop this chunk
      // unless the incumbent improved, which shrinks the tree enough that an
      // immediate retry can finish inside the new cap.
      st.sweepCap = Math.min(24000000, st.sweepCap * 2);
      if (BEST_LEN >= bestBefore) break;
    }
    if (OUT_OF_BUDGET) break;
    if (NODES - startNodes >= allowance) break;
  }
  st.spent += NODES - startNodes;
  saveState(st);
}

// Seed an incumbent by enumerating shallow phase-1 endings across all views. Many
// endings get a cheap shot at a finish, which beats betting the allowance on the few
// endings a greedy walk happens to reach. A plain greedy solve covers cubes whose
// phase-1 lower bound already sits past the shallow range.
function seedCube(st) {
  enumChunk(st, 10, SEED_CAP);
  // Rank views by the cheapest ending bound the seed saw; later depths then start
  // with the views most likely to hold short solutions. The pointer sits at depth 11
  // when the seed finished the shallow depths, so reordering is safe there.
  if (st.d1cur >= 11) {
    st.variants.sort((a, b) => a.seedScore - b.seedScore || a.lb1 - b.lb1);
    st.vcur = 0;
  }
  st.seedBest = Math.min(...st.variants.map((v) => v.seedScore));
  if (st.bestMoves === null) {
    loadState(st);
    const startNodes = NODES;
    MAP_BACK = IDENTITY_MAP;
    NODE_LIMIT = Math.min(TOTAL_NODES - FALLBACK_RESERVE, NODES + 3000000);
    const g = greedySolve(st.cube);
    if (g !== null) considerCandidate(g);
    st.spent += NODES - startNodes;
    saveState(st);
  }
}

function windowChunk(st) {
  loadState(st);
  const startNodes = NODES;
  NODE_LIMIT = Math.min(TOTAL_NODES - FALLBACK_RESERVE, NODES + WINDOW_CAP);
  const polished = windowOptimize(st.cube, BEST_MOVES);
  if (polished.length < BEST_LEN && isSolvedCubie(applyMoves(st.cube, polished))) {
    BEST_MOVES = polished;
    BEST_LEN = polished.length;
  }
  st.spent += NODES - startNodes;
  st.windowed = true;
  saveState(st);
}

function finalMoves(st) {
  if (st.bestMoves !== null && isSolvedCubie(applyMoves(st.cube, st.bestMoves))) {
    return st.bestMoves;
  }
  loadState(st);
  MAP_BACK = IDENTITY_MAP;
  // The fallback draws from the same pool as everything else: its limit is the
  // global cap, never NODES plus a fresh allowance, so no run can spend past
  // TOTAL_NODES. FALLBACK_RESERVE keeps nodes available for this call.
  NODE_LIMIT = TOTAL_NODES;
  const fb = greedySolve(st.cube);
  if (fb !== null) {
    const s = simplify(fb);
    if (isSolvedCubie(applyMoves(st.cube, s))) return s;
  }
  return [];
}

function moveName(m) { return FACES[faceOf(m)] + ['', '2', "'"][m % 3]; }

buildTables();
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(INPUT_DIR).sort();
const states = new Map();
for (const id of ids) {
  const raw = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  states.set(id, prepareCube(raw));
}
// First pass: seed every cube, then enumerate phase-1 endings up to depth 12.
for (const id of ids) {
  const st = states.get(id);
  if (st === null) continue;
  seedCube(st);
  // The pass-1 allowance has a floor: a cube whose seed sweeps ran long (a high
  // phase-1 lower bound leaves few shallow endings) still gets enough depth-11
  // and depth-12 enumeration to escape a poor greedy incumbent.
  if (st.bestLen > 14) enumChunk(st, 12, Math.max(400000, PASS1_CAP - st.spent));
}
// Pool pass: chunks flow to the cube whose incumbent is worth most to shorten,
// discounted by what the cube has already spent so chunks rotate through every
// cube instead of one stubborn cube starving the rest. The ranking squares the
// incumbent length because the points a move saves grow steeply with length:
// shaving a 27-move incumbent toward 21 earns several times what shaving a
// 20-move incumbent by one move earns. The seed's cheapest ending bound proved
// too optimistic to rank by: a cube can show a low bound yet hold no short
// solution near it. Ties go to the longer incumbent, then to input order.
// Enumeration targets one move under the incumbent, so a chunk can land any shorter
// solution it crosses.
while (NODES < TOTAL_NODES - FALLBACK_RESERVE - WINDOW_RESERVE) {
  let pick = null, pickScore = -Infinity;
  for (const id of ids) {
    const st = states.get(id);
    if (st === null || st.bestLen <= 14) continue;
    skipUseless(st, st.bestLen);
    if (st.d1cur > MAX_D1) continue;
    const score = st.bestLen * st.bestLen * 100000 - st.spent * 4;
    if (pick === null || score > pickScore ||
        (score === pickScore && st.bestLen > pick.bestLen)) {
      pick = st;
      pickScore = score;
    }
  }
  if (pick === null) break;
  enumChunk(pick, MAX_D1, CHUNK_NODES);
}
// Window pass: the reserved pool tries to shorten incumbents directly, longest
// first, since a longer incumbent holds more windows worth rewriting; ties go
// to the wider seed gap. Incumbents longer than 22 moves skip the pass: their
// windows rarely hold a saving worth the search, and enumeration serves them
// better.
// A window rewrite can cross the phase boundary in ways the phase-split search misses.
// The pass stops at the fallback reserve so finalMoves keeps its budget.
while (NODES < TOTAL_NODES - FALLBACK_RESERVE) {
  let pick = null, pickGap = -1;
  for (const id of ids) {
    const st = states.get(id);
    if (st === null || st.windowed || st.bestLen <= 14 || st.bestLen > 22 || st.bestMoves === null) continue;
    const gap = st.bestLen - st.seedBest;
    if (pick === null || st.bestLen > pick.bestLen || (st.bestLen === pick.bestLen && gap > pickGap)) {
      pick = st;
      pickGap = gap;
    }
  }
  if (pick === null) break;
  windowChunk(pick);
}
for (const id of ids) {
  const st = states.get(id);
  const moves = st === null ? [] : finalMoves(st);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
