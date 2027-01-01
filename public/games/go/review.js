// The post-game review, as in the Go app: KataGo looks at every position, and
// each move is rated by the points it cost. The board shows the position
// after the selected move; the panel shows your expected lead there, and the
// lead through the game as a graph.
//
// KataGo runs in this browser (./katago), loaded the first time a review
// opens. It goes over the game quickly first, so the graph is there at once,
// then again in more depth.
import { GameState, BLACK, WHITE, PASS } from "./rules.js";

const PASSES = [8, 100, 400]; // visits a position
const RATINGS = ["Best", "Good", "Inaccuracy", "Mistake", "Blunder"];
const BEST = 0, GOOD = 1, INACCURACY = 2, MISTAKE = 3, BLUNDER = 4;
const grade = (points) => (points < 1 ? GOOD : points < 3 ? INACCURACY : points < 6 ? MISTAKE : BLUNDER);

// Every position of a game: the board it started from, then the board after each move.
// Moves after two passes (playing on after a count) resume the game first.
export function positionsOf(moves, start = null) {
  const s = start ? GameState.fromBoard(start.cells, start.toMove) : new GameState();
  const out = [s.clone()];
  for (const m of moves) {
    if (s.isOver) s.resume();
    if (!s.play(m)) break;
    out.push(s.clone());
  }
  out.slice(0, -1).forEach((p) => p.isOver && p.resume());
  return out;
}

// What KataGo is given for position i: a few moves of history, so ko is
// right, but never two passes in a row inside it.
export function historyOf(positions, i) {
  let start = Math.max(0, i - 6);
  for (let k = i; k > start; k -= 1) {
    if (k >= 2 && positions[k].lastMove === PASS && positions[k - 1].lastMove === PASS) start = k;
  }
  const { cells, toMove } = positions[start];
  return { cells, toMove, moves: positions[i].moves.slice(start, i) };
}

// --- KataGo ------------------------------------------------------------------------

let worker = null;
let nextId = 1;

function ask(message, onReply) {
  if (!worker) {
    worker = new Worker(new URL("./katago/worker.js", import.meta.url), { type: "module" });
  }
  const mine = worker;
  const fail = (reply) => {
    mine.terminate(); // start afresh next time
    if (worker === mine) worker = null;
    onReply(reply);
  };
  mine.onmessage = ({ data }) => {
    if (data.id !== message.id) return;
    if (data.error) fail(data);
    else onReply(data);
  };
  mine.onerror = (event) => fail({ error: event.message || "the worker failed" });
  mine.postMessage(message);
}

export function unloadKataGo() {
  worker?.terminate();
  worker = null;
}

// --- a review ------------------------------------------------------------------------

// A lead in points, to the nearest half: +2.5, −0.5.
function signed(x) {
  const v = Math.round(x * 2) / 2;
  return v === 0 ? "0" : (v > 0 ? "+" : "−") + Math.abs(v);
}

export class Review {
  // `side` is whose lead is shown, and whose moves are counted (null: both
  // players', for hot-seat). `names` says who each colour is. `margin` is
  // Black's in the count that ended the game, if one did.
  constructor({ moves, start, komi, side, names, margin, onChange }) {
    this.positions = positionsOf(moves, start);
    this.moves = moves.slice(0, this.positions.length - 1);
    this.side = side;
    this.names = names;
    this.onChange = onChange;
    this.evals = this.positions.map(() => null); // { lead (Black's), best, pass }
    this.current = this.positions.length - 1;
    this.loading = 0;
    this.searched = 0;
    this.error = null;
    this.id = nextId++;

    let todo = this.positions.map((_, i) => i);
    const last = this.positions.length - 1;
    if (this.positions[last].isOver && margin !== null) {
      this.evals[last] = { lead: margin, best: null, pass: Infinity };
      todo = todo.slice(0, -1);
    }
    this.total = todo.length * PASSES.length;
    ask(
      { id: this.id, komi, passes: PASSES, positions: todo.map((i) => historyOf(this.positions, i)) },
      (r) => {
        if (this.closed) return;
        if (r.error) {
          console.error("go review:", r.error);
          this.error = r.unsupported
            ? "The review needs a browser with WebGPU, such as a recent Chrome, Edge or Safari."
            : "KataGo couldn't run.";
        } else if (r.loading !== undefined) this.loading = r.loading;
        else if (r.done) this.done = true;
        else {
          this.loading = 1;
          this.searched += 1;
          this.evals[todo[r.index]] = { lead: r.lead, best: r.best, pass: r.pass };
        }
        this.changed();
      }
    );
  }

  // Results come in bursts: draw once a frame.
  changed() {
    if (this.drawing) return;
    this.drawing = true;
    requestAnimationFrame(() => {
      this.drawing = false;
      if (!this.closed) this.onChange();
    });
  }

  close() {
    this.closed = true;
    // Nothing to look at: stops the searches under way.
    if (!this.done && !this.error) worker?.postMessage({ id: nextId++, komi: 0, passes: [], positions: [] });
  }

  lead(i) {
    const e = this.evals[i];
    return e && (this.side === WHITE ? -e.lead : e.lead);
  }

  // Move k judged, once the positions either side of it are looked at.
  judged(k) {
    const before = this.evals[k];
    const after = this.evals[k + 1];
    if (!before || !after) return null;
    const player = this.positions[k].toMove;
    const lost = Math.max(0, (before.lead - after.lead) * (player === BLACK ? 1 : -1));
    const rating = this.moves[k] === before.best ? BEST : grade(lost);
    return { k, player, lost, rating, best: before.best };
  }

  // The moves the review is about: yours.
  mine() {
    return this.moves.map((_, k) => this.judged(k)).filter((r) => r && (!this.side || r.player === this.side));
  }

  // Positions just after your mistakes and blunders (or your inaccuracies,
  // if there were none).
  keys(mine = this.mine()) {
    const bad = mine.filter((r) => r.rating >= MISTAKE);
    return (bad.length ? bad : mine.filter((r) => r.rating === INACCURACY)).map((r) => r.k + 1);
  }

  show(i) {
    const to = Math.min(Math.max(i, 0), this.positions.length - 1);
    if (to === this.current) return;
    this.current = to;
    this.changed();
  }
  step(d) {
    this.show(this.current + d);
  }
  jump(d) {
    const keys = this.keys();
    const to = d < 0 ? keys.filter((k) => k < this.current).pop() : keys.find((k) => k > this.current);
    if (to !== undefined) this.show(to);
  }

  // The board to draw: the move ringed in its rating's colour, and KataGo's
  // choice if it was another.
  board() {
    const s = this.positions[this.current];
    const r = this.current ? this.judged(this.current - 1) : null;
    const better = r && r.rating !== BEST && r.best !== null && r.best !== PASS && !s.cells[r.best] ? r.best : null;
    return {
      cells: s.cells,
      last: s.lastMove,
      ring: r ? RATINGS[r.rating].toLowerCase() : null,
      better: better === null ? null : { point: better, colour: r.player }
    };
  }

  // --- the panel ---

  graph(mine) {
    const W = 340;
    const H = 300;
    const pad = 8;
    const leads = this.positions.map((_, i) => this.lead(i));
    const biggest = Math.max(0, ...leads.map((v) => Math.abs(v ?? 0)));
    const top = Math.min(30, Math.max(5, Math.ceil(biggest / 5) * 5));
    const x = (i) => pad + ((W - 2 * pad) * i) / Math.max(1, leads.length - 1);
    const y = (v) => pad + (H - 2 * pad) * (0.5 - Math.min(Math.max(v, -top), top) / (2 * top));
    const mid = y(0);
    let grid = "";
    const every = top > 15 ? 10 : 5;
    for (let v = every; v < top; v += every) {
      for (const t of [v, -v]) grid += `<line class="grid" x1="${pad}" x2="${W - pad}" y1="${y(t)}" y2="${y(t)}" />`;
    }
    const known = leads.map((v, i) => (v === null ? null : [x(i), y(v)])).filter(Boolean);
    const line = known.map((p) => p.map((n) => n.toFixed(1)).join(",")).join(" ");
    const area = known.length > 1 ? `${known[0][0]},${mid} ${line} ${known[known.length - 1][0]},${mid}` : "";
    const dots = mine
      .filter((r) => r.rating >= INACCURACY)
      .map((r) => `<i class="go-graph-dot ${RATINGS[r.rating].toLowerCase()}" style="left:${(x(r.k + 1) / W) * 100}%;top:${(y(leads[r.k + 1]) / H) * 100}%"></i>`)
      .join("");
    // Stretched to the space there is; what mustn't stretch sits on top.
    return `<div class="go-graph">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
        <clipPath id="go-ahead"><rect x="0" y="0" width="${W}" height="${mid}" /></clipPath>
        <clipPath id="go-behind"><rect x="0" y="${mid}" width="${W}" height="${H - mid}" /></clipPath>
        ${grid}
        <polygon class="ahead" clip-path="url(#go-ahead)" points="${area}" />
        <polygon class="behind" clip-path="url(#go-behind)" points="${area}" />
        <polyline class="line" points="${line}" />
        <line class="mid" x1="${pad}" x2="${W - pad}" y1="${mid}" y2="${mid}" />
        <line class="cursor" x1="${x(this.current)}" x2="${x(this.current)}" y1="2" y2="${H - 2}" />
      </svg>
      ${dots}<span class="go-graph-top">+${top}</span><span class="go-graph-bottom">−${top}</span>
    </div>`;
  }

  // The position under a pointer on the graph.
  positionAt(clientX, box) {
    const t = (((clientX - box.left) / box.width) * 340 - 8) / 324;
    return Math.round(Math.min(Math.max(t, 0), 1) * (this.positions.length - 1));
  }

  panel() {
    const k = this.current - 1;
    const r = k >= 0 ? this.judged(k) : null;
    const lead = this.lead(this.current);
    const mine = this.mine();
    const keys = this.keys(mine);
    const button = (act, label, text, on) =>
      `<button type="button" class="ghost-btn" data-review="${act}" aria-label="${label}" title="${label}"${on ? "" : " disabled"}>${text}</button>`;
    const counts = RATINGS.map((name, g) =>
      `<div class="${name.toLowerCase()}"><strong>${mine.filter((m) => m.rating === g).length}</strong><small>${name}</small></div>`).join("");
    const loading = this.loading < 1;
    const progress = loading ? this.loading : this.searched / Math.max(1, this.total);
    const title = k < 0 ? "Start" : `Move ${k + 1} · ${this.names[this.positions[k].toMove]}${this.moves[k] === PASS ? " passed" : ""}`;
    const rating = r
      ? `<span class="go-rating ${RATINGS[r.rating].toLowerCase()}">${RATINGS[r.rating]}${r.lost >= 0.5 ? ` · −${signed(r.lost).slice(1)}` : ""}</span>`
      : "";
    return `<div class="go-review">
      <div class="go-counts">${counts}</div>
      ${this.error ? `<p class="go-note">${this.error}</p>` : this.done ? "" : `<div class="go-progress${loading ? " loading" : ""}"><i style="width:${(progress * 100).toFixed(1)}%"></i></div>`}
      <div class="go-move"><div><strong>${title}</strong>${rating}</div>
        ${lead === null ? "" : `<b class="${signed(lead) === "0" ? "" : lead > 0 ? "ahead" : "behind"}">${signed(lead)}</b>`}</div>
      ${this.graph(mine)}
      <div class="go-steps">
        ${button("prev-key", "Previous mistake", "«", keys.some((i) => i < this.current))}
        ${button("prev", "Previous move", "‹", this.current > 0)}
        <span>${this.current} / ${this.moves.length}</span>
        ${button("next", "Next move", "›", this.current < this.moves.length)}
        ${button("next-key", "Next mistake", "»", keys.some((i) => i > this.current))}
      </div>
      <button type="button" class="ghost-btn" data-review="close">Close review</button>
    </div>`;
  }

  act(name) {
    if (name === "prev") this.step(-1);
    else if (name === "next") this.step(1);
    else if (name === "prev-key") this.jump(-1);
    else if (name === "next-key") this.jump(1);
  }
}
