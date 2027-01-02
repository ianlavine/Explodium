// What the app remembers, the game in progress, and the review. Ported from
// the iPhone app: PlayerProgress, GameViewModel and GameReview.
import { GameState, BLACK, WHITE, PASS, other } from "../games/go/rules.js";
import { LEVELS, PRIORITY, decide, estimate, katago, ownership, randomSeed, search } from "./engines.js";

export const LEVEL_COUNT = LEVELS.length;
export const RECENT = 20;
export const STREAK = 5;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}
function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: play on without it.
  }
}

// Buzzes, in milliseconds.
const BUZZ = { tap: 8, place: 18, capture: 35, illegal: [15, 60, 15], win: [20, 70, 35], loss: [35, 60, 35], tie: [15, 60, 15] };
export const buzz = (kind) => navigator.vibrate?.(BUZZ[kind]);

// --- progress -----------------------------------------------------------------------

// Level 1 is always open. Five wins in a row on the highest open level open
// the next; a loss or a tie restarts the run. Leaving a game part-way is a
// loss.
export class Progress {
  constructor() {
    const s = read("go.progress") ?? {};
    this.highest = Math.min(Math.max(s.highest ?? 1, 1), LEVEL_COUNT);
    this.records = s.records ?? {};
    this.recents = s.recents ?? {};
  }
  isOpen(level) {
    return level <= this.highest;
  }
  record(level) {
    return this.records[level] ?? { win: 0, loss: 0, tie: 0 };
  }
  recent(level) {
    const r = { win: 0, loss: 0, tie: 0 };
    for (const result of this.recents[level] ?? []) r[result] += 1;
    return r;
  }
  streak(level) {
    const last = [...(this.recents[level] ?? [])].reverse();
    const end = last.findIndex((r) => r !== "win");
    return end < 0 ? last.length : end;
  }
  get bestBeaten() {
    for (let l = LEVEL_COUNT; l >= 1; l -= 1) if (this.record(l).win) return l;
    return null;
  }
  // Records a game. Returns whether it opened a new level.
  finish(result, level) {
    const r = { ...this.record(level) };
    r[result] += 1;
    this.records[level] = r;
    this.recents[level] = [...(this.recents[level] ?? []), result].slice(-RECENT);
    const opens = result === "win" && level === this.highest && level < LEVEL_COUNT && this.streak(level) >= STREAK;
    if (opens) this.highest += 1;
    write("go.progress", { highest: this.highest, records: this.records, recents: this.recents });
    return opens;
  }
}

export const played = (r) => r.win + r.loss + r.tie;

// --- positions of a game ----------------------------------------------------------------

// Every position of a game: the empty board, then after each move. Moves
// after two passes (playing on after a count) resume the game first.
export function positionsOf(moves) {
  const s = new GameState();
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
function historyOf(positions, i) {
  let start = Math.max(0, i - 6);
  for (let k = i; k > start; k -= 1) {
    if (k >= 2 && positions[k].lastMove === PASS && positions[k - 1].lastMove === PASS) start = k;
  }
  const { cells, toMove } = positions[start];
  return { cells, toMove, moves: positions[i].moves.slice(start, i) };
}

// --- the review --------------------------------------------------------------------------

export const RATINGS = ["Best", "Good", "Inaccuracy", "Mistake", "Blunder"];
const byPoints = (x) => (x < 1 ? 1 : x < 3 ? 2 : x < 6 ? 3 : 4);
const byWinrate = (x) => (x < 0.05 ? 1 : x < 0.1 ? 2 : x < 0.2 ? 3 : 4);

const QUICK_VISITS = 8;
const DEEP_VISITS = 400;

// One position searched: { lead, winrate } for Black, and the best move.
async function searchPosition(positions, i, visits, priority) {
  const r = await katago.analyze(historyOf(positions, i), { komi: positions[i].komi, visits, priority });
  return { lead: r.lead, winrate: r.winrate, best: r.candidates[0]?.move ?? null, deep: visits === DEEP_VISITS };
}

// Each position searched, and each move rated by the points it cost once the
// positions either side of it are in. `known` are positions searched during
// the game.
export class Review {
  constructor({ moves, human, level, score, known, onChange }) {
    this.positions = positionsOf(moves);
    this.moves = moves.slice(0, this.positions.length - 1);
    this.human = human;
    this.level = level;
    this.score = score;
    this.onChange = onChange;
    this.evals = this.positions.map((_, i) => known[i] ?? null);
    this.current = this.positions.length - 1;
    this.byKataGo = katago.status !== "none";
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const each = (visits, priority) => Promise.all(this.positions.map(async (_, i) => {
      if (this.evals[i]?.deep) return;
      const e = await searchPosition(this.positions, i, visits, priority);
      if (this.stopped || this.evals[i]?.deep) return;
      this.evals[i] = e;
      this.onChange();
    }));
    if (this.byKataGo) {
      try {
        // Quickly first, so the graph is there at once; then in depth.
        await Promise.all([each(QUICK_VISITS, PRIORITY.quick), each(DEEP_VISITS, PRIORITY.deep)]);
        return;
      } catch (err) {
        if (this.stopped) return;
        console.warn("review:", err.message);
        this.byKataGo = false;
        this.evals.fill(null);
        this.onChange();
      }
    }
    // KataGo can't run here: the search bot reviews, by win rate.
    for (let i = 0; i < this.positions.length && !this.stopped; i += 1) {
      this.evals[i] = { ...(await this.bySearch(this.positions[i])), deep: true };
      if (!this.stopped) this.onChange();
    }
  }

  async bySearch(state) {
    if (state.isOver) {
      const { margin } = this.score ?? (await estimate(state));
      return { lead: margin, winrate: margin > 0 ? 1 : 0, best: null };
    }
    const r = await search(state, { playouts: 16000, threads: 2, seed: 1n });
    const black = state.toMove === BLACK;
    return { lead: black ? r.scoreLead : -r.scoreLead, winrate: black ? r.winrate : 1 - r.winrate, best: r.move };
  }

  stop() {
    this.stopped = true;
  }

  get done() {
    return this.evals.every((e) => e?.deep);
  }
  get progress() {
    return this.evals.reduce((n, e) => n + (e?.deep ? 1 : e ? 0.1 : 0), 0) / this.evals.length;
  }
  // Your lead at position i, or null.
  lead(i) {
    const e = this.evals[i];
    return e ? (this.human === BLACK ? e.lead : -e.lead) : null;
  }

  judged(k) {
    const before = this.evals[k];
    const after = this.evals[k + 1];
    if (!before || !after) return null;
    const player = this.positions[k].toMove;
    const sign = player === BLACK ? 1 : -1;
    const points = Math.max(0, sign * (before.lead - after.lead));
    const chance = Math.max(0, sign * (before.winrate - after.winrate));
    const rating = this.moves[k] === before.best ? 0 : this.byKataGo ? byPoints(points) : byWinrate(chance);
    return { k, player, points, rating, best: before.best };
  }
  mine() {
    return this.moves.map((_, k) => this.judged(k)).filter((r) => r?.player === this.human);
  }
  // The positions just after your mistakes and blunders (or inaccuracies, if
  // those are the worst).
  keys() {
    const mine = this.mine();
    const bad = mine.filter((r) => r.rating >= 3);
    return (bad.length ? bad : mine.filter((r) => r.rating === 2)).map((r) => r.k + 1);
  }
  get previousKey() {
    return this.keys().filter((i) => i < this.current).pop();
  }
  get nextKey() {
    return this.keys().find((i) => i > this.current);
  }
  show(i) {
    const to = Math.min(Math.max(i, 0), this.positions.length - 1);
    if (to === this.current) return;
    this.current = to;
    buzz("tap");
    this.onChange();
  }
}

// --- the game -----------------------------------------------------------------------------

// The shortest time the bot appears to think.
const PACE_MS = 300;
const NOTES = {
  occupied: "There's already a stone there",
  suicide: "No liberties there — it would be captured at once",
  ko: "Ko: you can't take back straight away. Play elsewhere first",
  superko: "That would repeat an earlier position"
};

export class Model {
  constructor(onChange) {
    this.changed = onChange;
    this.progress = new Progress();
    const level = read("go.level");
    this.level = this.progress.isOpen(level ?? 99) ? level : 1;
    this.phase = "home"; // "playing", "counting", "finished"
    this.game = new GameState();
    this.deal = 0; // counts games
    this.turn = 0; // counts changes of position: replies to an old one are dropped
    this.practiceGames = 0;
    this.undoStack = [];
    this.searched = new Map();
    this.showTerritory = false;
  }

  select(level) {
    if (!this.progress.isOpen(level)) return;
    this.level = level;
    write("go.level", level);
    buzz("tap");
    this.changed();
  }

  // Colours alternate by recorded games, so leaving before playing a stone
  // can't re-roll them.
  newGame() {
    const games = played(this.progress.record(this.level));
    this.begin({ level: this.level, human: games % 2 ? WHITE : BLACK, practice: false });
  }
  newPractice() {
    this.begin({ level: this.level, human: this.practiceGames++ % 2 ? WHITE : BLACK, practice: true });
  }
  playAgain() {
    if (this.practice) this.newPractice();
    else this.newGame();
  }
  playUnlocked() {
    this.select(this.unlocked);
    this.newGame();
  }

  begin({ level, human, practice }) {
    this.dropReview();
    katago.clear(PRIORITY.bot);
    this.searched.clear();
    Object.assign(this, {
      gameLevel: level, human, practice, game: new GameState(), phase: "playing",
      committed: false, unlocked: null, undoStack: [], result: null, serial: 0
    });
    this.deal += 1;
    this.moved();
  }

  // After every change of position: what was under way is out of date, and
  // whoever is next gets going.
  moved() {
    this.turn += 1;
    this.serial += 1;
    this.ghost = null;
    this.note = null;
    this.thinking = false;
    this.score = this.phase === "finished" ? this.score : null;
    this.territory = null;
    this.save();
    if (this.phase === "playing") {
      if (this.game.isOver) this.count();
      else if (this.game.toMove !== this.human) this.driveBot();
      this.refreshTerritory();
      this.reviewAhead();
    }
    this.changed();
  }

  get isHumanTurn() {
    return this.phase === "playing" && this.game.toMove === this.human && !this.thinking;
  }
  get leavingForfeits() {
    return !this.practice && this.committed && (this.phase === "playing" || this.phase === "counting");
  }

  goHome() {
    this.dropReview();
    katago.clear(PRIORITY.bot);
    this.turn += 1;
    this.phase = "home";
    this.committed = false;
    this.ghost = null;
    this.save();
    this.changed();
  }
  forfeit() {
    if (this.leavingForfeits) {
      this.progress.finish("loss", this.gameLevel);
      buzz("loss");
    }
    this.goHome();
  }

  // --- your move ---

  // The first tap on a point picks it; a second on the same point plays it.
  tap(p) {
    if (!this.isHumanTurn) return;
    if (this.ghost === p) this.play(p);
    else this.pick(p, false);
  }
  // A finger dragging over the board: points that can't be played just don't
  // take the faint stone.
  hover(p) {
    if (this.isHumanTurn && this.ghost !== p) this.pick(p, true);
  }
  pick(p, quietly) {
    const legality = this.game.legality(p);
    if (legality === "legal") {
      this.ghost = p;
      this.note = null;
      buzz("tap");
    } else if (!quietly) {
      this.ghost = null;
      this.note = NOTES[legality] ?? null;
      if (legality !== "occupied") buzz("illegal");
    } else return;
    this.changed();
  }
  playGhost() {
    if (this.isHumanTurn && this.ghost !== null) this.play(this.ghost);
  }
  pass() {
    if (this.isHumanTurn) this.play(PASS);
  }
  resign() {
    if (this.phase !== "playing" && this.phase !== "counting") return;
    if (this.practice) this.undoStack.push(this.game.clone());
    this.finish("loss", { resigned: "human" });
  }

  play(move) {
    const mover = this.game.toMove;
    const before = this.game.clone();
    if (!this.game.play(move)) return;
    if (mover === this.human) {
      if (this.practice) this.undoStack.push(before);
      else if (move !== PASS) this.committed = true;
      this.playingOn = false;
    }
    if (move !== PASS) buzz(this.game.prisoners[mover] > before.prisoners[mover] ? "capture" : "place");
    this.moved();
  }

  get botJustPassed() {
    return this.isHumanTurn && this.game.lastMove === PASS && !this.playingOn;
  }

  async driveBot() {
    this.thinking = true;
    const turn = this.turn;
    let action = null;
    try {
      [action] = await Promise.all([decide(this.game.clone(), this.gameLevel, randomSeed()), wait(PACE_MS)]);
    } catch (err) {
      console.error("bot:", err);
      if (turn !== this.turn) return;
      // Nothing can think: try once more rather than leave the game stuck.
      await wait(1000);
      if (turn === this.turn) this.driveBot();
      return;
    }
    if (turn !== this.turn) return;
    this.thinking = false;
    if (action.resign) this.finish("win", { resigned: "bot" });
    else this.play(action.move);
  }

  // --- undo (practice) ---

  get canUndo() {
    return this.practice && this.undoStack.length > 0 && this.phase !== "home" && !this.review;
  }
  undo() {
    if (!this.canUndo) return;
    this.dropReview();
    this.game = this.undoStack.pop();
    this.phase = "playing";
    this.result = null;
    this.playingOn = false;
    buzz("tap");
    this.moved();
  }

  // --- counting ---

  async count() {
    this.phase = "counting";
    const turn = this.turn;
    const [score] = await Promise.all([estimate(this.game), wait(300)]);
    if (turn !== this.turn) return;
    this.score = score;
    this.changed();
  }
  acceptCount() {
    if (this.phase !== "counting" || !this.score) return;
    const { winner } = this.score;
    this.finish(winner === this.human ? "win" : winner ? "loss" : "tie", { counted: true });
  }
  // Doesn't accept the count: if it's the bot's turn it passes again, so the
  // next move is yours.
  playOn() {
    if (this.phase !== "counting") return;
    this.game.resume();
    if (this.game.toMove !== this.human) this.game.play(PASS);
    this.playingOn = true;
    this.phase = "playing";
    this.moved();
  }

  // --- the territory view ---

  toggleTerritory() {
    this.showTerritory = !this.showTerritory;
    this.territory = null;
    buzz("tap");
    this.refreshTerritory();
    this.changed();
  }
  async refreshTerritory() {
    if (!this.showTerritory || this.phase !== "playing") return;
    const turn = this.turn;
    const own = await ownership(this.game.clone(), 600).catch(() => null);
    if (turn !== this.turn || !this.showTerritory) return;
    this.territory = own;
    this.changed();
  }

  // --- the end ---

  finish(result, how) {
    this.phase = "finished";
    this.result = { result, ...how };
    this.committed = false;
    if (!how.counted) this.score = null;
    if (!this.practice && this.progress.finish(result, this.gameLevel)) this.unlocked = this.gameLevel + 1;
    buzz(result);
    this.moved();
    this.prepared = this.makeReview();
    if (this.game.moves.length) this.prepared.start();
  }

  // How far along the run to the next level is, on the highest open one.
  unlockProgress(level) {
    if (level !== this.progress.highest || level >= LEVEL_COUNT) return null;
    return `${this.progress.streak(level)}/${STREAK} wins in a row to unlock Level ${level + 1}`;
  }
  get resultNote() {
    if (this.practice) return "Practice: not recorded.";
    if (this.unlocked) return `Level ${this.unlocked} unlocked`;
    return this.unlockProgress(this.gameLevel);
  }

  // --- the review ---

  // Searches the game's positions while you think, so the review is ready
  // (or nearly) when the game ends. Nothing is shown during the game.
  async reviewAhead() {
    if (this.ahead || !this.isHumanTurn || katago.status !== "ready") return;
    this.ahead = true;
    const deal = this.deal;
    try {
      while (this.isHumanTurn && deal === this.deal) {
        const { moves } = this.game;
        const keys = Array.from({ length: moves.length + 1 }, (_, i) => moves.slice(0, i).join());
        const i = keys.findIndex((k) => !this.searched.has(k));
        if (i < 0) break;
        const e = await searchPosition(positionsOf(moves), i, DEEP_VISITS, PRIORITY.deep);
        if (deal === this.deal) this.searched.set(keys[i], e);
      }
    } catch {
      // The review will search it.
    }
    this.ahead = false;
    if (deal !== this.deal) this.reviewAhead();
  }

  makeReview() {
    const { moves } = this.game;
    return new Review({
      moves, human: this.human, level: this.gameLevel, score: this.score,
      known: Array.from({ length: moves.length + 1 }, (_, i) => this.searched.get(moves.slice(0, i).join())),
      onChange: () => this.review && this.changed()
    });
  }
  openReview() {
    if (this.phase !== "finished" || !this.game.moves.length) return;
    this.review = this.prepared;
    this.changed();
  }
  // What's searched is kept, and the rest carries on, until the next game.
  closeReview() {
    this.review = null;
    this.changed();
  }
  dropReview() {
    this.review = null;
    this.prepared?.stop();
    this.prepared = null;
    katago.clear(PRIORITY.quick);
  }

  // --- picking up where you left off ---

  // Android closes pages it needs the memory of: the game is kept, and comes
  // back when the app is next opened.
  save() {
    const on = this.phase === "playing" || this.phase === "counting";
    write("go.game", on && this.game.moves.length ? {
      moves: this.game.moves, level: this.gameLevel, human: this.human, practice: this.practice,
      committed: this.committed, playingOn: !!this.playingOn
    } : null);
  }
  restore() {
    const g = read("go.game");
    if (!g || !(g.level >= 1 && g.level <= LEVEL_COUNT)) return;
    const positions = positionsOf(g.moves);
    if (positions.length !== g.moves.length + 1) return;
    Object.assign(this, {
      gameLevel: g.level, human: g.human, practice: g.practice, committed: g.committed, playingOn: g.playingOn,
      game: positions.pop(), phase: "playing", unlocked: null, result: null, serial: 0,
      undoStack: g.practice ? positions.filter((p) => p.toMove === g.human) : []
    });
    this.deal += 1;
    this.moved();
  }
}
