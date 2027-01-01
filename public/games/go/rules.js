// Go: the rules, ported from the Go app (~/Desktop/Go, Sources/GoRules).
//
// - Black moves first. A move is a stone on an empty point, or a pass.
// - A chain with no liberties left is captured, opponent's first.
// - Suicide is illegal: a stone that captures nothing must keep a liberty.
// - Positional superko: no move may recreate an earlier board. Retaking a ko
//   at once is the everyday case, and is reported as "ko".
// - Two passes in a row end the game. It is then scored by area (Chinese
//   style), komi 7.5 to White.
//
// Points are numbered row * size + col, row 0 at the top. Cells: 0 empty,
// 1 black, 2 white (the engine's encoding). A move is a point, or PASS (-1).

export const BLACK = 1;
export const WHITE = 2;
export const PASS = -1;
export const DEFAULT_KOMI = 7.5;

export const other = (stone) => (stone === BLACK ? WHITE : BLACK);
export const colourName = (stone) => (stone === BLACK ? "Black" : "White");

export function neighbors(size, p) {
  const r = Math.floor(p / size);
  const c = p % size;
  const out = [];
  if (r > 0) out.push(p - size);
  if (c > 0) out.push(p - 1);
  if (c < size - 1) out.push(p + 1);
  if (r < size - 1) out.push(p + size);
  return out;
}

// The chain of stones connected to the stone at p, and its liberties. Null
// when p is empty.
export function group(cells, size, p) {
  const colour = cells[p];
  if (!colour) return null;
  const stones = [p];
  const seen = new Set([p]);
  const liberties = new Set();
  for (let i = 0; i < stones.length; i += 1) {
    for (const q of neighbors(size, stones[i])) {
      if (cells[q] === 0) liberties.add(q);
      else if (cells[q] === colour && !seen.has(q)) {
        seen.add(q);
        stones.push(q);
      }
    }
  }
  return { stones, liberties };
}

// Every chain on the board, each once.
export function groups(cells, size) {
  const done = new Set();
  const out = [];
  for (let p = 0; p < cells.length; p += 1) {
    if (!cells[p] || done.has(p)) continue;
    const g = group(cells, size, p);
    g.stones.forEach((s) => done.add(s));
    out.push({ colour: cells[p], ...g });
  }
  return out;
}

export function starPoints(size) {
  const edges = size === 9 ? [2, 6] : size === 13 ? [3, 9] : size === 19 ? [3, 9, 15] : null;
  const mid = Math.floor(size / 2) * size + Math.floor(size / 2);
  if (!edges) return size >= 7 && size % 2 === 1 ? [mid] : [];
  const out = [];
  for (const r of edges) for (const c of edges) out.push(r * size + c);
  if (size === 9 || size === 13) out.push(mid);
  return out;
}

const key = (cells) => cells.join("");

export class GameState {
  constructor({ size = 9, komi = DEFAULT_KOMI } = {}) {
    this.size = size;
    this.komi = komi;
    this.cells = new Array(size * size).fill(0);
    this.toMove = BLACK;
    // The point the side to move may not play this turn (it would retake a
    // ko at once), or null.
    this.ko = null;
    // Stones each colour has captured, by captor.
    this.prisoners = { [BLACK]: 0, [WHITE]: 0 };
    this.moves = [];
    // Passes in a row at the end of the history.
    this.passes = 0;
    // Every board the game has had, for superko.
    this.history = new Set([key(this.cells)]);
  }

  clone() {
    const s = Object.create(GameState.prototype);
    s.size = this.size;
    s.komi = this.komi;
    s.cells = this.cells.slice();
    s.toMove = this.toMove;
    s.ko = this.ko;
    s.prisoners = { ...this.prisoners };
    s.moves = this.moves.slice();
    s.passes = this.passes;
    s.history = new Set(this.history);
    return s;
  }

  // A position set up directly, with no history beyond itself.
  static fromBoard(cells, toMove, komi = DEFAULT_KOMI) {
    const s = new GameState({ size: Math.round(Math.sqrt(cells.length)), komi });
    s.cells = cells.slice();
    s.toMove = toMove;
    s.history = new Set([key(s.cells)]);
    return s;
  }

  get pointCount() {
    return this.size * this.size;
  }
  get isOver() {
    return this.passes >= 2;
  }
  get moveCount() {
    return this.moves.length;
  }
  get lastMove() {
    return this.moves.length ? this.moves[this.moves.length - 1] : null;
  }
  // The last two moves' points (-1 for a pass or none), latest first.
  get lastPoints() {
    const n = this.moves.length;
    return [n >= 1 ? this.moves[n - 1] : -1, n >= 2 ? this.moves[n - 2] : -1];
  }

  // "legal", "occupied", "suicide", "ko", "superko" or "gameOver".
  legality(point) {
    if (this.isOver) return "gameOver";
    if (this.cells[point] !== 0) return "occupied";
    if (point === this.ko) return "ko";
    const after = this.outcome(point);
    if (!after) return "suicide";
    if (this.history.has(key(after.cells))) return "superko";
    return "legal";
  }

  isLegal(move) {
    if (move === PASS) return !this.isOver;
    return Number.isInteger(move) && move >= 0 && move < this.pointCount && this.legality(move) === "legal";
  }

  legalPoints() {
    const out = [];
    for (let p = 0; p < this.pointCount; p += 1) if (this.legality(p) === "legal") out.push(p);
    return out;
  }

  // Empty points, other than the simple-ko point, that would repeat an
  // earlier board. The engine only knows simple ko, so it is told these.
  superkoPoints() {
    const out = [];
    for (let p = 0; p < this.pointCount; p += 1) {
      if (this.cells[p] === 0 && p !== this.ko && this.legality(p) === "superko") out.push(p);
    }
    return out;
  }

  // The board after the side to move plays at an empty point, and what was
  // captured. Null for suicide.
  outcome(point) {
    const cells = this.cells.slice();
    const me = this.toMove;
    cells[point] = me;
    const captured = [];
    for (const q of neighbors(this.size, point)) {
      if (cells[q] !== other(me)) continue;
      const g = group(cells, this.size, q);
      if (g && g.liberties.size === 0) {
        for (const s of g.stones) cells[s] = 0;
        captured.push(...g.stones);
      }
    }
    if (group(cells, this.size, point).liberties.size === 0) return null;
    return { cells, captured };
  }

  // Plays a move for the side to move. Returns false, changing nothing, if
  // it is illegal.
  play(move) {
    if (!this.isLegal(move)) return false;
    const me = this.toMove;
    if (move === PASS) {
      this.passes += 1;
      this.ko = null;
    } else {
      const { cells, captured } = this.outcome(move);
      this.cells = cells;
      this.passes = 0;
      this.prisoners[me] += captured.length;
      this.history.add(key(cells));
      // A single stone that captured a single stone and now has that point
      // as its only liberty: the opponent can't take back at once.
      const g = captured.length === 1 ? group(cells, this.size, move) : null;
      this.ko = g && g.stones.length === 1 && g.liberties.size === 1 ? captured[0] : null;
    }
    this.moves.push(move);
    this.toMove = other(me);
    return true;
  }

  // After two passes, carry on: the same side is to move. For settling a
  // disagreement about which stones are dead by playing it out.
  resume() {
    this.passes = 0;
  }
}

// --- scoring --------------------------------------------------------------------

// Your score is your stones on the board plus the empty points only your
// stones surround, once dead stones are taken off. White adds komi.
export function scoreArea(cells, size, komi, dead = new Set()) {
  const b = cells.slice();
  for (const p of dead) b[p] = 0;
  const owner = new Array(b.length).fill(0);
  const stones = { [BLACK]: 0, [WHITE]: 0 };
  const territory = { [BLACK]: 0, [WHITE]: 0 };
  const seen = new Set();
  for (let p = 0; p < b.length; p += 1) {
    if (b[p]) {
      owner[p] = b[p];
      stones[b[p]] += 1;
      continue;
    }
    if (seen.has(p)) continue;
    const region = [p];
    seen.add(p);
    const borders = new Set();
    for (let i = 0; i < region.length; i += 1) {
      for (const q of neighbors(size, region[i])) {
        if (b[q]) borders.add(b[q]);
        else if (!seen.has(q)) {
          seen.add(q);
          region.push(q);
        }
      }
    }
    if (borders.size === 1) {
      const [s] = borders;
      for (const q of region) owner[q] = s;
      territory[s] += region.length;
    }
  }
  const total = {
    [BLACK]: stones[BLACK] + territory[BLACK],
    [WHITE]: stones[WHITE] + territory[WHITE] + komi
  };
  const margin = total[BLACK] - total[WHITE];
  return {
    komi,
    dead: [...dead].sort((x, y) => x - y),
    owner,
    stones,
    territory,
    total,
    margin,
    winner: margin > 0 ? BLACK : margin < 0 ? WHITE : 0
  };
}

// A chain is dead when, on average over its stones, ownership leans this far
// the opponent's way (its points end up the opponent's in at least 65% of
// playouts).
export const DEAD_THRESHOLD = Math.fround(0.3);

// Chains judged dead from how playouts end. `ownership` is per point, +1
// always Black's ... -1 always White's. Float arithmetic as in the app.
export function deadStones(cells, size, ownership) {
  const dead = new Set();
  for (const g of groups(cells, size)) {
    const sign = g.colour === BLACK ? 1 : -1;
    let sum = 0;
    for (const s of g.stones) sum = Math.fround(sum + ownership[s]);
    const mean = Math.fround(sum / g.stones.length);
    if (Math.fround(mean * sign) < -DEAD_THRESHOLD) g.stones.forEach((s) => dead.add(s));
  }
  return dead;
}

// --- position codes --------------------------------------------------------------

// A position as text: the rows from the top, a letter for each stone (b or w)
// and a number for a run of empty points; then whose turn it is; then which
// colour you are. "9/9/9/9/4b4/9/9/9/9-w-b": one black stone in the middle,
// White to move, you are Black.
export function codeOf(cells, toMove, you) {
  const size = Math.round(Math.sqrt(cells.length));
  const rows = [];
  for (let r = 0; r < size; r += 1) {
    const row = cells.slice(r * size, (r + 1) * size).map((c) => ".bw"[c]).join("");
    rows.push(row.replace(/\.+/g, (run) => run.length));
  }
  return `${rows.join("/")}-${".bw"[toMove]}-${".bw"[you]}`;
}

// { cells, toMove, you }, or { error } saying what's wrong with it.
export function parseCode(text, size = 9) {
  const bad = { error: "That isn't a position code." };
  const m = /^([1-9bw/]+)-([bw])-([bw])$/.exec(String(text).slice(0, 300).trim().toLowerCase());
  if (!m) return bad;
  const rows = m[1].split("/").map((r) => r.replace(/[1-9]/g, (n) => ".".repeat(Number(n))));
  if (rows.length !== size || rows.some((r) => r.length !== size)) return bad;
  const cells = [...rows.join("")].map((ch) => ".bw".indexOf(ch));
  if (groups(cells, size).some((g) => g.liberties.size === 0)) {
    return { error: "That position has stones with no liberties." };
  }
  return { cells, toMove: ".bw".indexOf(m[2]), you: ".bw".indexOf(m[3]) };
}
