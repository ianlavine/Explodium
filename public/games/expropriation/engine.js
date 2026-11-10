// Expropriation Drill: the rule, and the dealer that builds random boards.
//
// Classic Fresh Fish expropriation, as it is played on the back of the 2014
// boards: open plots and paths must stay ONE orthogonally connected network,
// and every stall (trucks follow the same rule, so here a truck IS a stall)
// must touch that network. Flea markets need nothing. Any open plot whose
// development would break either rule becomes a path at once.
//
// Two facts fall out of that, and the drill leans on both:
//   - A path and an open plot count the same for both rules, so paving a plot
//     never forces another. The whole answer is read off the board in one pass.
//   - On a settled board every open plot already touches a path or two open
//     squares (a plot with one open neighbor would have had it paved), so a new
//     stall always has access: a stall and a flea market on the same plot force
//     exactly the same plots. The difference only shows on later turns.
//
// Pure functions, no DOM: tools/expropriation/check.mjs imports this file.

// Stalls in the supply per market size: four each for 3 / 4 / 5 players.
export const STALLS_FOR = { 6: 12, 8: 16, 10: 20 };
export const COLS = "ABCDEFGHIJ";

const rand = (k) => Math.floor(Math.random() * k);
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export const coord = (n, i) => COLS[i % n] + (Math.floor(i / n) + 1);
export const indexOf = (n, name) => (Number(name.slice(1)) - 1) * n + COLS.indexOf(name[0]);
export const isOpen = (c) => c.t === "empty" || c.t === "path";
export const needsAccess = (c) => c.t === "stall";

export function nbrs(n, i) {
  const r = Math.floor(i / n), c = i % n, out = [];
  if (r > 0) out.push(i - n);
  if (r < n - 1) out.push(i + n);
  if (c > 0) out.push(i - 1);
  if (c < n - 1) out.push(i + 1);
  return out;
}

function around8(n, i) {
  const r = Math.floor(i / n), c = i % n, out = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n) out.push(rr * n + cc);
    }
  }
  return out;
}

// Connected groups of open squares (open plots + paths), with `skip` treated as built on.
export function components(n, cells, skip) {
  const seen = new Uint8Array(n * n), comps = [];
  for (let i = 0; i < n * n; i++) {
    if (i === skip || seen[i] || !isOpen(cells[i])) continue;
    const comp = [], stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const k = stack.pop();
      comp.push(k);
      for (const m of nbrs(n, k)) {
        if (m !== skip && !seen[m] && isOpen(cells[m])) {
          seen[m] = 1;
          stack.push(m);
        }
      }
    }
    comps.push(comp);
  }
  return comps;
}

// Every open plot that must become a path, with the reason(s):
//   { kind: "split", cut: [...] }  building here would cut those squares off
//   { kind: "access", tile }       it is the last open square beside that stall
export function expropriations(n, cells) {
  const forced = new Map();
  for (let e = 0; e < n * n; e++) {
    if (cells[e].t !== "empty") continue;
    const reasons = [];
    const comps = components(n, cells, e);
    if (comps.length > 1) {
      const paths = (comp) => comp.filter((k) => cells[k].t === "path").length;
      comps.sort((a, b) => b.length - a.length || paths(b) - paths(a));
      reasons.push({ kind: "split", cut: comps.slice(1).flat().sort((a, b) => a - b) });
    }
    for (const m of nbrs(n, e)) {
      if (!needsAccess(cells[m])) continue;
      if (!nbrs(n, m).some((k) => k !== e && isOpen(cells[k]))) reasons.push({ kind: "access", tile: m });
    }
    if (reasons.length) forced.set(e, reasons);
  }
  return forced;
}

function resolve(n, cells) {
  for (const i of expropriations(n, cells).keys()) cells[i] = { t: "path" };
}

function growthCell(n, cells) {
  const pool = [];
  let total = 0;
  for (let i = 0; i < n * n; i++) {
    if (cells[i].t !== "empty") continue;
    const w = nbrs(n, i).some((k) => cells[k].t !== "empty") ? 4 : 1;
    pool.push([i, w]);
    total += w;
  }
  if (!pool.length) return -1;
  let x = Math.random() * total;
  for (const [i, w] of pool) {
    if ((x -= w) < 0) return i;
  }
  return pool[pool.length - 1][0];
}

// A puzzle: the board just after the new tile went down on `idx`, and the answer.
const puzzle = (n, idx, tile, cells) => ({
  n,
  idx,
  tile,
  cells,
  forced: [...expropriations(n, cells)],
  sel: [],
  tries: 0,
  revealed: false
});

// Answer-size buckets: none, one, two or three, four or more.
const BUCKET_WEIGHTS = [0.12, 0.33, 0.38, 0.17];
const bucketOf = (k) => (k === 0 ? 0 : k === 1 ? 1 : k <= 3 ? 2 : 3);

export function generate(n) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const cells = Array.from({ length: n * n }, () => ({ t: "empty" }));
    let supply = STALLS_FOR[n];

    // The four trucks go down first, one per quarter, never touching each other.
    // They obey the stall rule, so from here on they are simply stalls.
    const h = n / 2;
    for (const [qr, qc] of shuffle([[0, 0], [0, 1], [1, 0], [1, 1]])) {
      for (let t = 0; t < 50; t++) {
        const i = (qr * h + rand(h)) * n + (qc * h + rand(h));
        if (cells[i].t !== "empty" || around8(n, i).some((j) => cells[j].t === "stall")) continue;
        cells[i] = { t: "stall" };
        resolve(n, cells);
        break;
      }
    }

    // Grow the market outward, resolving expropriation after every tile.
    const target = Math.round(n * n * (0.36 + Math.random() * 0.3));
    for (let guard = 0; cells.filter((c) => c.t !== "empty").length < target && guard < 400; guard++) {
      const i = growthCell(n, cells);
      if (i < 0) break;
      const stall = supply > 0 && nbrs(n, i).some((k) => isOpen(cells[k])) && Math.random() < 0.5;
      if (stall) supply--;
      cells[i] = { t: stall ? "stall" : "flea" };
      resolve(n, cells);
    }

    const empties = [];
    cells.forEach((c, i) => {
      if (c.t === "empty") empties.push(i);
    });
    if (empties.length < 6) continue;

    // Every legal next tile, sorted by how many plots it forces.
    const buckets = [[], [], [], []];
    for (const e of empties) {
      const tile = { t: supply > 0 && Math.random() < 0.5 ? "stall" : "flea" };
      const after = cells.slice();
      after[e] = tile;
      buckets[bucketOf(expropriations(n, after).size)].push({ e, tile, after });
    }
    const weights = BUCKET_WEIGHTS.map((w, b) => (buckets[b].length ? w : 0));
    const total = weights.reduce((a, b) => a + b, 0);
    if (!total) continue;
    let x = Math.random() * total, b = 0;
    while (b < 3 && (x -= weights[b]) >= 0) b++;
    while (!buckets[b].length) b--;
    const pick = buckets[b][rand(buckets[b].length)];
    return puzzle(n, pick.e, pick.tile, pick.after);
  }
  return null;
}

// Hand-drawn boards (lessons.js): "." open plot, "#" path, "S" stall,
// "F" flea market, "*" the open plot the new tile goes on.
export function parseBoard(rows, tile) {
  const n = rows.length, cells = [];
  let idx = -1;
  rows.join("").split("").forEach((ch, i) => {
    cells.push({ t: ch === "#" ? "path" : ch === "S" ? "stall" : ch === "F" ? "flea" : "empty" });
    if (ch === "*") idx = i;
  });
  cells[idx] = { t: tile };
  return puzzle(n, idx, { t: tile }, cells);
}
