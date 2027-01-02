// KataGo off the main thread, for the bots and the review. It shares the
// network and the search with the Explodium site's review (games/go/katago);
// what differs is the queue: here single positions come in with a priority,
// so the bot's move goes ahead of the review's searches.
//
// In:  { id, position: { cells, toMove, moves }, komi, visits, priority }
//      { clear: priority }   forget waiting searches of this priority or lower
// Out: { loading: 0...1 }, { ready: true }
//      { id, visits, winrate, lead, ownership, candidates }   (for Black)
//      { id, dropped: true }
//      { failed, unsupported }   the whole worker is no use any more
import { Net } from "../games/go/katago/net.js";
import createSearch from "../games/go/katago/search.js";

const SEARCHES = 12; // each takes some 30 MB
const SPARE = 2; // kept free of review searches, so a bot's can always start
const BATCH = 16;
const N = 9;
const BOT = 2; // PRIORITY.bot in engines.js
const CACHE = "go-network-1"; // the 53 MB network: kept for playing offline

// --- the network, in batches -----------------------------------------------------

let net = null;
let waiting = [];
let inFlight = 0;
let busy = 0; // searches running
// While the bot is thinking, the review's searches stand still.
let urgent = 0; // the bot's searches, waiting or running
let held = [];

function pump() {
  // One batch on the GPU and the next gathering: send when a good share of
  // the searches are waiting, or when nothing else would wake them.
  while (waiting.length && inFlight < 2 && (inFlight === 0 || waiting.length >= Math.min(BATCH, (busy - held.length) / 2))) {
    const rows = waiting.splice(0, BATCH);
    inFlight += 1;
    net.run(rows).then(
      (outs) => {
        inFlight -= 1;
        rows.forEach((row, i) => row.resolve(outs[i]));
        soon(pump);
      },
      (err) => fail(err)
    );
  }
}

// Runs f once the searches just woken have asked for their next evaluation
// (they do so in microtasks).
const channel = new MessageChannel();
const later = [];
channel.port1.onmessage = () => later.shift()();
function soon(f) {
  later.push(f);
  channel.port2.postMessage(0);
}

let pumping = false;
function evalNet(job, spatial, global) {
  return new Promise((resolve) => {
    const review = job.priority < BOT;
    (review && urgent ? held : waiting).push({ spatial, global, resolve });
    if (review && urgent) return;
    if (pumping) return;
    pumping = true;
    soon(() => {
      pumping = false;
      pump();
    });
  });
}

// --- loading ---------------------------------------------------------------------

async function load() {
  const base = new URL("../games/go/katago/", import.meta.url);
  const cache = await caches.open(CACHE).catch(() => null);
  let total = 0;
  let got = 0;
  const file = async (name) => {
    const url = new URL(name, base).href;
    const kept = await cache?.match(url);
    const res = kept ?? (await fetch(url));
    if (!res.ok) throw new Error(`${name}: ${res.status}`);
    const chunks = [];
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (total) postMessage({ loading: Math.min(1, got / total) });
    }
    const data = new Blob(chunks);
    if (!kept) await cache?.put(url, new Response(data)).catch(() => {});
    const bytes = await data.arrayBuffer();
    if (name === "net.json") {
      total = JSON.parse(new TextDecoder().decode(bytes)).bytes;
      got = 0;
    }
    return bytes;
  };
  net = await Net.create({ load: file, batch: BATCH });
  // Android takes the GPU away from a page left in the background.
  net.device.lost.then((info) => fail(new Error(`GPU lost: ${info.message}`)));
  const module = await WebAssembly.compile(await file("search.wasm"));
  return Promise.all(Array.from({ length: SEARCHES }, () => newSearch(module)));
}

const ERR = 400;
// KGAnalysis in kg_bridge.h: four numbers, 24 candidates of six, ownership.
const CANDIDATES = 24;
const ANALYSIS_BYTES = 4 * (4 + CANDIDATES * 6 + 361);
const MOVES = 64;

async function newSearch(module) {
  const s = { job: { priority: BOT } };
  const m = await createSearch({
    evalNet: (spatial, global) => evalNet(s.job, spatial, global),
    print: () => {},
    printErr: () => {},
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(module, imports).then((instance) => done(instance, module));
      return {};
    }
  });
  const err = m._malloc(ERR);
  const engine = await m.ccall(
    "kg_engine_new", "number", ["string", "number", "number", "number", "number", "number"],
    ["net", 0, N, 1, err, ERR], { async: true }
  );
  if (!engine) throw new Error(`KataGo: ${m.UTF8ToString(err)}`);
  return Object.assign(s, { m, engine, err, cells: m._malloc(N * N), moves: m._malloc(4 * MOVES), out: m._malloc(ANALYSIS_BYTES) });
}

async function analyze(s, { position, komi, visits }) {
  const { m } = s;
  m.HEAP8.set(position.cells, s.cells);
  m.HEAP32.set(position.moves, s.moves >> 2);
  const ok = await m.ccall(
    "kg_analyze", "number", Array(10).fill("number"),
    [s.engine, s.cells, position.toMove, s.moves, position.moves.length, komi, visits, s.out, s.err, ERR],
    { async: true }
  );
  if (!ok) throw new Error(`KataGo: ${m.UTF8ToString(s.err)}`);
  const at = s.out >> 2;
  const own = at + 4 + CANDIDATES * 6;
  const candidates = [];
  for (let k = 0; k < m.HEAP32[at + 3]; k += 1) {
    const c = at + 4 + k * 6;
    candidates.push({ move: m.HEAP32[c], visits: m.HEAP32[c + 1], lead: m.HEAPF32[c + 3] });
  }
  return {
    visits: m.HEAP32[at],
    winrate: m.HEAPF32[at + 1],
    lead: m.HEAPF32[at + 2],
    ownership: m.HEAPF32.slice(own, own + N * N),
    candidates
  };
}

// --- the queue -------------------------------------------------------------------

const queue = []; // most urgent first, then in order of arrival
let reviewing = 0; // review searches running
let idle = [];
let failed = false;

function fail(err) {
  if (failed) return;
  failed = true;
  postMessage({ failed: String(err?.message ?? err), unsupported: err?.message === "no WebGPU" });
}

function next() {
  while (queue.length && idle.length) {
    if (queue[0].priority < BOT && reviewing >= SEARCHES - SPARE) break;
    run(idle.pop(), queue.shift());
  }
}

function botDone() {
  urgent -= 1;
  if (urgent) return;
  waiting.push(...held);
  held = [];
  pump();
}

async function run(search, job) {
  busy += 1;
  search.job = job;
  if (job.priority < BOT) reviewing += 1;
  try {
    postMessage({ id: job.id, ...(await analyze(search, job)) });
  } catch (err) {
    return fail(err);
  }
  busy -= 1;
  if (job.priority < BOT) reviewing -= 1;
  else botDone();
  idle.push(search);
  next();
  pump();
}

onmessage = ({ data }) => {
  if (data.clear !== undefined) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].priority > data.clear) continue;
      const [job] = queue.splice(i, 1);
      postMessage({ id: job.id, dropped: true });
      if (job.priority === BOT) botDone();
    }
    return;
  }
  if (data.priority === BOT) urgent += 1;
  const at = queue.findIndex((j) => j.priority < data.priority);
  queue.splice(at < 0 ? queue.length : at, 0, data);
  next();
};

load().then((searches) => {
  idle = searches;
  postMessage({ ready: true });
  next();
}, fail);
