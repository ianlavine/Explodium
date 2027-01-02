// The page's side of the two engines, and the bot's decisions. Ported from
// the iPhone app (Sources/GoEngine, Sources/KataGo/KataBot.swift).
import { GameState, BLACK, WHITE, PASS, scoreArea, deadStones } from "../games/go/rules.js";

// --- the search engine --------------------------------------------------------------

class Engine {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
  }
  call(op, ...args) {
    if (!this.worker) {
      this.worker = new Worker(new URL("./engine-worker.js", import.meta.url), { type: "module" });
      this.worker.onmessage = ({ data }) => {
        const job = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.error) job?.reject(new Error(data.error));
        else job?.resolve(data.value);
      };
      this.worker.onerror = (event) => {
        this.worker = null; // a fresh one next time
        for (const job of this.pending.values()) job.reject(new Error(event.message || "engine failed"));
        this.pending.clear();
      };
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, args });
    });
  }
}

// A search's trees run side by side, one engine each. Counting and the
// territory view have their own, so they never wait behind a search.
const trees = [new Engine(), new Engine()];
const analyst = new Engine();

const U64 = (1n << 64n) - 1n;
export function randomSeed() {
  return crypto.getRandomValues(new BigUint64Array(1))[0];
}

// A seed fixed by the board, so the same board always gets the same verdict.
function seedForBoard(cells) {
  let h = 0xcbf29ce484222325n;
  for (const c of cells) h = ((h ^ BigInt(c & 0xff)) * 0x100000001b3n) & U64;
  return h;
}

function positionOf(state) {
  const points = state.superkoPoints();
  let forbidden = null;
  if (points.length) {
    const f = new Array(state.pointCount).fill(0);
    points.forEach((p) => (f[p] = 1));
    forbidden = f.join("");
  }
  const [last, last2] = state.lastPoints;
  return {
    size: state.size, toMove: state.toMove, ko: state.ko ?? -1, last, last2,
    komi: state.komi, cells: state.cells.join(""), forbidden
  };
}

export async function search(state, { playouts, threads = 1, seed, allowPass = true }) {
  const p = positionOf(state);
  const options = { playouts, trees: threads, seed: String(seed & U64), allowPass };
  const tallies = await Promise.all(Array.from({ length: threads }, (_, k) =>
    trees[k % trees.length].call("tree", p, { ...options, k })));
  const r = await trees[0].call("finish", p, tallies, allowPass);
  return { ...r, move: state.isLegal(r.move) ? r.move : PASS };
}

// Per point, +1 always Black's at the end ... -1 always White's: half the
// playouts with each side to move first.
export async function ownership(state, playouts) {
  const seed = seedForBoard(state.cells);
  const parts = await Promise.all([BLACK, WHITE].map((first, k) =>
    analyst.call("own", positionOf(GameState.fromBoard(state.cells, first, state.komi)), {
      playouts: Math.max(1, Math.floor(playouts / 2)),
      seed: String((seed + BigInt(k) * 0x9e3779b9n) & U64)
    })));
  return parts[0].ownership.map((v, i) => Math.fround(Math.fround(v / 2) + Math.fround(parts[1].ownership[i] / 2)));
}

// The board scored as it stands, dead stones judged from playouts.
export async function estimate(state) {
  const own = await ownership(state, 800);
  return scoreArea(state.cells, state.size, state.komi, deadStones(state.cells, state.size, own));
}

// --- KataGo ---------------------------------------------------------------------------

export const PRIORITY = { deep: 0, quick: 1, bot: 2 };

class KataGo {
  constructor() {
    this.pending = new Map();
    this.nextId = 1;
    this.failures = 0;
    this.status = "off"; // "loading", "ready", or "none": this phone can't
    this.loading = 0;
    this.onChange = () => {};
  }

  // Safe to call at any time; loads it once.
  start() {
    if (this.worker || this.status === "none") return;
    if (!navigator.gpu) return this.giveUp("no WebGPU");
    this.status = "loading";
    const worker = new Worker(new URL("./katago-worker.js", import.meta.url), { type: "module" });
    this.worker = worker;
    worker.onmessage = ({ data }) => worker === this.worker && this.hear(data);
    worker.onerror = (event) => worker === this.worker && this.fell(event.message || "worker failed");
    for (const { message } of this.pending.values()) worker.postMessage(message);
    this.onChange();
  }

  hear(data) {
    if (data.failed) return this.fell(data.failed, data.unsupported);
    if (data.loading !== undefined) this.loading = data.loading;
    else if (data.ready) this.status = "ready";
    else {
      const job = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.dropped) job?.reject(new Error("dropped"));
      else {
        this.failures = 0;
        job?.resolve(data);
      }
      return;
    }
    this.onChange();
  }

  // The worker is no use any more: a fresh one takes over what was asked of
  // it, unless this keeps happening.
  fell(why, unsupported = false) {
    console.warn("KataGo:", why);
    this.worker.terminate();
    this.worker = null;
    this.failures += 1;
    if (unsupported) return this.giveUp(why);
    this.status = "off";
    // No connection for the first download: try again when next asked.
    if (this.failures >= 3) {
      this.dropAll(why);
      this.failures = 0;
      return this.onChange();
    }
    this.start();
  }

  giveUp(why) {
    this.status = "none";
    this.dropAll(why);
    this.onChange();
  }

  dropAll(why) {
    const jobs = [...this.pending.values()];
    this.pending.clear();
    jobs.forEach((j) => j.reject(new Error(why)));
  }

  // position: { cells, toMove, moves } (moves played from it, so ko is known).
  analyze(position, { komi, visits, priority }) {
    if (this.status === "none") return Promise.reject(new Error("no KataGo"));
    const message = { id: this.nextId++, position, komi, visits, priority };
    const reply = new Promise((resolve, reject) => this.pending.set(message.id, { message, resolve, reject }));
    if (this.worker) this.worker.postMessage(message);
    else this.start();
    return reply;
  }

  // Forgets the searches waiting, up to a priority.
  clear(priority) {
    this.worker?.postMessage({ clear: priority });
  }
}

export const katago = new KataGo();

// --- the levels -----------------------------------------------------------------------

// KataGo, held back: each move's chance of being picked falls by a factor e
// for every `slack` points it gives away, and a move that gives away more
// than `worst` is never picked. `root` is the visits of the search that finds
// the best moves. `bot` is the search bot that plays instead
// where KataGo can't run. Keep in step with Level.kata and Level.oldBot in
// the iPhone app.
export const LEVELS = [
  { root: 30, slack: 2.7, worst: 16, resigns: false, bot: { playouts: 320, threads: 1, resignBelow: 0 } },
  { root: 30, slack: 1.8, worst: 11, resigns: true, bot: { playouts: 1300, threads: 1, resignBelow: 0.05 } },
  { root: 100, slack: 1.0, worst: 6, resigns: true, bot: { playouts: 10000, threads: 1, resignBelow: 0.05 } },
  { root: 100, slack: 0.2, worst: 1.5, resigns: true, bot: { playouts: 224000, threads: 2, resignBelow: 0.05 } }
];

const JUDGE_PLAYOUTS = 1500;
const SETTLED = 0.9;

// The search bot's turn: { move } or { resign: true }.
async function decideBySearch(state, { playouts, threads = 1, resignBelow = 0 }, seed) {
  if (state.moveCount >= 4 * state.pointCount) return { move: PASS };
  const opponentPassed = state.lastMove === PASS;
  // If the board as it stands wins for the bot, it passes too.
  if (opponentPassed && (await estimate(state)).winner === state.toMove) return { move: PASS };
  const r = await search(state, { playouts, threads, seed, allowPass: !opponentPassed });
  if (opponentPassed) {
    const judge = playouts >= JUDGE_PLAYOUTS ? r
      : await search(state, { playouts: JUDGE_PLAYOUTS, seed: seed ^ 0xa5a55a5an, allowPass: false });
    if (judge.bestWinrate < 0.15) return { move: PASS }; // it can't win: takes the loss
  }
  if (resignBelow > 0 && state.moveCount >= Math.floor(state.pointCount / 3) && r.bestWinrate < resignBelow) {
    return { resign: true };
  }
  return { move: r.move };
}

// KataGo's turn. Passing and conceding stay with the search bot, which
// counts dead stones the way the final count does.
async function decideByKataGo(state, level, seed) {
  const me = state.toMove;
  const sign = me === BLACK ? 1 : -1;
  const ask = (moves, visits) => katago.analyze({ cells: state.cells, toMove: me, moves },
    { komi: state.komi, visits, priority: PRIORITY.bot });
  const points = state.legalPoints();
  // All at once: whether to pass, a search from the position, and the
  // network's view after every move.
  const [ending, root, ...after] = await Promise.all([
    decideBySearch(state, { playouts: JUDGE_PLAYOUTS }, seed), ask([], level.root), ...points.map((p) => ask([p], 1))
  ]);
  if (ending.move === PASS) return ending;

  const winrate = me === BLACK ? root.winrate : 1 - root.winrate;
  if (level.resigns && state.moveCount >= Math.floor(state.pointCount / 3) && winrate < 0.02 && sign * root.lead < -10) {
    return { resign: true };
  }
  const searched = new Map(root.candidates.filter((c) => c.visits >= 5).map((c) => [c.move, sign * c.lead]));
  const leads = [];
  points.forEach((p, i) => {
    if (searched.has(p)) leads.push([p, searched.get(p)]);
    else if (Math.abs(root.ownership[p]) < SETTLED) leads.push([p, sign * after[i].lead]);
  });
  if (!leads.length) return ending;
  // The best *searched* move sets the bar: a single look is noisier, and the
  // luckiest of eighty would set it too high.
  const bar = leads.filter(([p]) => searched.has(p));
  const top = Math.max(...(bar.length ? bar : leads).map(([, lead]) => lead));
  return { move: pick(leads.map(([move, lead]) => ({ move, loss: Math.max(0, top - lead) })), level) };
}

// Picks a move at random, favouring those that give away less.
export function pick(options, { slack, worst }, random = Math.random()) {
  const least = Math.min(...options.map((o) => o.loss));
  const allowed = options.filter((o) => o.loss <= Math.max(worst, least));
  const weights = allowed.map((o) => Math.exp(-(o.loss - least) / slack));
  let x = random * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < allowed.length; i += 1) {
    x -= weights[i];
    if (x < 0) return allowed[i].move;
  }
  return allowed[0].move;
}

// KataGo not answering (a stuck game would be worse): twice, and this phone
// is too slow for it.
const PATIENCE_MS = 25_000;
let late = 0;
// How long a turn waits for KataGo to load from the phone. The first time,
// while it downloads, the search bot plays instead.
const LOAD_MS = 8_000;

async function katagoReady() {
  const until = Date.now() + LOAD_MS;
  while (katago.status === "loading" && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return katago.status === "ready";
}

// The bot's turn at a level (1...4).
export async function decide(state, level, seed) {
  const settings = LEVELS[level - 1];
  if (await katagoReady()) {
    let timer;
    const tooLong = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("KataGo took too long"));
        if (++late >= 2) katago.giveUp("too slow");
      }, PATIENCE_MS);
    });
    try {
      return await Promise.race([decideByKataGo(state, settings, seed), tooLong]);
    } catch (err) {
      console.warn("bot:", err.message);
    } finally {
      clearTimeout(timer);
    }
  }
  return decideBySearch(state, settings.bot, seed);
}
