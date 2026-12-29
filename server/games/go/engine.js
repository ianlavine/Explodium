// Go: the bots, ported from the Go app (~/Desktop/Go, Sources/GoEngine).
//
// The search itself is the app's C engine, unchanged (./engine/go_engine.c),
// compiled to WebAssembly and run in the player's browser
// (public/games/go/engine-client.js): the site's host has only a sliver of a
// processor. What lives here is the Swift layer around it: what to tell the
// engine, and when to pass, concede or resign (GoBot.decide), and the
// dead-stone estimate used for counting.
import { GameState, BLACK, WHITE, PASS, scoreArea, deadStones, neighbors } from "../../../public/games/go/rules.js";

// The four levels: the app's ladder (old 5, 7, 9 and 11). Names and order
// must match the client's GO_BOT_LEVELS.
export const BOT_LEVELS = [
  { name: "Level 1", playouts: 320, threads: 1, resignBelow: 0 },
  { name: "Level 2", playouts: 1300, threads: 1, resignBelow: 0.05 },
  { name: "Level 3", playouts: 10000, threads: 1, resignBelow: 0.05 },
  { name: "Level 4", playouts: 224000, threads: 2, resignBelow: 0.05 }
];

// GoBot's constants.
const JUDGE_PLAYOUTS = 1500;
const CONCEDE_BELOW = Math.fround(0.15);
export const ESTIMATE_PLAYOUTS = 800;
export const TERRITORY_PLAYOUTS = 600;

const U64 = (1n << 64n) - 1n;
export const wrap64 = (x) => x & U64;
export const GOLDEN = 0x9e3779b97f4a7c15n;

// A seed fixed by the board (FNV-1a over the cells), so an analysis of the
// same board always comes out the same.
export function seedForBoard(cells) {
  let h = 0xcbf29ce484222325n;
  for (const c of cells) {
    h ^= BigInt(c & 0xff);
    h = (h * 0x100000001b3n) & U64;
  }
  return h;
}

export function randomSeed() {
  let s = 0n;
  for (let i = 0; i < 4; i += 1) s = (s << 16n) | BigInt(Math.floor(Math.random() * 65536));
  return s;
}

// --- asking the browser ---------------------------------------------------------

// Far longer than any search takes (Level 4 needs seconds).
const REPLY_MS = 90_000;

const ownershipOk = (own, n) => Array.isArray(own) && own.length === n && own.every((v) => Math.abs(v) <= 1);

// The engine in one player's browser. `analysis` keeps counting and the
// territory view out of the way of the bot's searches.
export class BrowserEngine {
  constructor(socket, { analysis = false } = {}) {
    this.socket = socket;
    this.analysis = analysis;
  }

  request(cmd, position, options) {
    const { socket, analysis } = this;
    return new Promise((resolve, reject) => {
      if (!socket?.connected) return reject(new Error("the player has gone"));
      const id = BrowserEngine.nextId++;
      const done = (settle, value) => {
        clearTimeout(timer);
        socket.off("go_engine_reply", onReply);
        socket.off("disconnect", onGone);
        settle(value);
      };
      const onReply = (reply) => {
        if (reply?.id !== id) return;
        if (reply.value && typeof reply.value === "object") done(resolve, reply.value);
        else done(reject, new Error(`go engine: ${String(reply.error).slice(0, 200)}`));
      };
      const onGone = () => done(reject, new Error("the player has gone"));
      const timer = setTimeout(() => done(reject, new Error("no answer from the browser")), REPLY_MS);
      socket.on("go_engine_reply", onReply);
      socket.on("disconnect", onGone);
      socket.emit("go_engine_request", { id, cmd, position, options, analysis });
    });
  }
}
BrowserEngine.nextId = 1;

// What the engine is told: the stones, the side to move, ko, the last two
// moves, komi, and the points superko forbids (it only knows simple ko).
function positionOf(state) {
  const forbidden = state.superkoPoints();
  let flags = null;
  if (forbidden.length) {
    const f = new Array(state.pointCount).fill(0);
    forbidden.forEach((p) => (f[p] = 1));
    flags = f.join("");
  }
  const [last, last2] = state.lastPoints;
  return {
    size: state.size,
    toMove: state.toMove,
    ko: state.ko ?? -1,
    last,
    last2,
    komi: state.komi,
    cells: state.cells.join(""),
    forbidden: flags
  };
}

export async function search(engine, state, { playouts, threads = 1, seed, allowPass = true }) {
  const r = await engine.request("search", positionOf(state), { playouts, trees: threads, seed: String(wrap64(seed)), allowPass });
  // The engine knows simple ko and superko at the root; this is a last line
  // of defence that never fires in practice.
  return { ...r, move: state.isLegal(r.move) ? r.move : PASS };
}

export async function policyMove(engine, state, seed) {
  const { move } = await engine.request("policy", positionOf(state), { seed: String(wrap64(seed)) });
  return state.isLegal(move) ? move : PASS;
}

// How often each point ends up Black's (+1) or White's (-1): half the
// playouts with Black to move first, half with White, so neither side gets
// the extra tempo.
export async function ownership(engine, state, playouts, seed) {
  const n = state.pointCount;
  const total = new Array(n).fill(0);
  const firsts = [BLACK, WHITE];
  for (let k = 0; k < 2; k += 1) {
    const s = GameState.fromBoard(state.cells, firsts[k], state.komi);
    const { ownership: own } = await engine.request("own", positionOf(s), {
      playouts: Math.max(1, Math.floor(playouts / 2)),
      seed: String(wrap64(seed + BigInt(k) * 0x9e3779b9n))
    });
    if (!ownershipOk(own, n)) throw new Error("go engine: bad ownership");
    for (let i = 0; i < n; i += 1) total[i] = Math.fround(total[i] + Math.fround(own[i] / 2));
  }
  return total;
}

// The board scored as it stands, dead stones judged from playouts. The
// playouts' seed comes from the board, so the same board always gets the
// same verdict: the bot's decision to pass and the final count agree.
export async function estimate(engine, state, playouts = ESTIMATE_PLAYOUTS) {
  const own = await ownership(engine, state, playouts, seedForBoard(state.cells));
  const dead = deadStones(state.cells, state.size, own);
  return scoreArea(state.cells, state.size, state.komi, dead);
}

// The bot's turn: { move } or { resign: true }. The level only sets how hard
// it searches; how the game ends is the same at every level:
// - You pass: if the board as it stands wins for the bot, it passes too.
//   Otherwise it plays on, unless a proper search says nothing it can do
//   wins often enough, when it passes and takes the loss.
// - The bot passes first only when the engine finds its best move is in an
//   area already settled and passing scores as well.
// - Levels with resignBelow set give up late in a game no move wins.
export async function decide(engine, state, level, seed) {
  const me = state.toMove;
  // A safety net far beyond any real game.
  if (state.moveCount >= 4 * state.pointCount) return { move: PASS };

  const opponentPassed = state.lastMove === PASS;
  if (opponentPassed && (await estimate(engine, state)).winner === me) return { move: PASS };

  let result = null;
  let move;
  if (level.playouts === 0) {
    move = await policyMove(engine, state, seed);
  } else {
    // After the opponent passes, passing would end the game, which the check
    // above has already weighed; the search itself never sees that.
    result = await search(engine, state, {
      playouts: level.playouts,
      threads: level.threads,
      seed,
      allowPass: !opponentPassed
    });
    move = result.move;
  }

  if (opponentPassed) {
    const judge =
      result && level.playouts >= JUDGE_PLAYOUTS
        ? result
        : await search(engine, state, { playouts: JUDGE_PLAYOUTS, seed: seed ^ 0xa5a55a5an, allowPass: false });
    if (judge.bestWinrate < CONCEDE_BELOW) return { move: PASS };
  }

  const resignBelow = Math.fround(level.resignBelow);
  if (
    result &&
    resignBelow > 0 &&
    state.moveCount >= Math.floor(state.pointCount / 3) &&
    result.bestWinrate < resignBelow
  ) {
    return { resign: true };
  }
  return { move };
}

// Only if the browser can't run the engine: a legal move that doesn't fill
// one of the mover's own eyes, else a pass. Keeps a game from stalling.
export function fallbackMove(state) {
  const me = state.toMove;
  const options = state.legalPoints().filter((p) => !neighbors(state.size, p).every((q) => state.cells[q] === me));
  return options.length ? options[Math.floor(Math.random() * options.length)] : PASS;
}
