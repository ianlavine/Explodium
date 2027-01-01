// The review's KataGo, off the page's main thread. search.wasm is KataGo's own
// search (with the Go app's bridge, kg_bridge.h); net.js runs its network on
// the GPU. Each search looks at one position and waits for the network at
// every step, so many run side by side and their evaluations go to the GPU
// together.
//
// In:  { id, komi, positions: [{ cells, toMove, moves }], passes: [visits] }
// Out: { id, loading: 0...1 }              while the network downloads
//      { id, index, pass, visits, winrate, lead, best }   a position, for Black
//      { id, done: true }  or  { id, error, unsupported }
import { Net } from "./net.js";
import createSearch from "./search.js";

// Each search takes some 30 MB, which phones are short of.
const SEARCHES = /iPhone|iPad|Android/.test(navigator.userAgent) ? 12 : 32;
const BATCH = 16;
const N = 9;

let engine = null; // a promise: { searches: [module...] }
let current = 0; // the latest review asked for; earlier ones stop

// --- the network, in batches ---------------------------------------------------------

let net = null;
let waiting = [];
let inFlight = 0;
let busy = 0; // searches running

function pump() {
  // One batch on the GPU and the next one gathering: send when a good share
  // of the searches are waiting, or when nothing else would wake them.
  while (waiting.length && inFlight < 2 && (inFlight === 0 || waiting.length >= Math.min(BATCH, busy / 2))) {
    const rows = waiting.splice(0, BATCH);
    inFlight += 1;
    net.run(rows).then(
      (outs) => {
        inFlight -= 1;
        rows.forEach((row, i) => row.resolve(outs[i]));
        setTimeout0(pump);
      },
      (err) => {
        inFlight -= 1;
        rows.forEach((row) => row.reject(err));
      }
    );
  }
}

// Runs f once the searches just woken have all asked for their next
// evaluation (they do so in microtasks).
const channel = new MessageChannel();
const later = [];
channel.port1.onmessage = () => later.shift()();
function setTimeout0(f) {
  later.push(f);
  channel.port2.postMessage(0);
}

let queued = false;
function evalNet(spatial, global) {
  return new Promise((resolve, reject) => {
    waiting.push({ spatial, global, resolve, reject });
    if (queued) return;
    queued = true;
    setTimeout0(() => {
      queued = false;
      pump();
    });
  });
}

// --- loading --------------------------------------------------------------------------

async function start(onProgress) {
  const base = new URL("./", import.meta.url);
  let total = 0;
  let got = 0;
  const load = async (name) => {
    const res = await fetch(new URL(name, base));
    if (!res.ok) throw new Error(`${name}: ${res.status}`);
    if (name === "net.json") {
      const data = await res.arrayBuffer();
      total = JSON.parse(new TextDecoder().decode(data)).bytes;
      return data;
    }
    const chunks = [];
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(Math.min(1, got / total));
    }
    return new Blob(chunks).arrayBuffer();
  };
  const compiled = WebAssembly.compileStreaming(fetch(new URL("search.wasm", base)));
  compiled.catch(() => {});
  net = await Net.create({ load, batch: BATCH });
  const module = await compiled;
  const searches = await Promise.all(Array.from({ length: SEARCHES }, () => newSearch(module)));
  return { searches };
}

const ERR = 400;
// KGAnalysis in kg_bridge.h: four numbers, 24 candidates of six, ownership.
const ANALYSIS_BYTES = 4 * (4 + 24 * 6 + 361);
const MOVES = 64;

async function newSearch(module) {
  const m = await createSearch({
    evalNet,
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
  return { m, engine, err, cells: m._malloc(N * N), moves: m._malloc(4 * MOVES), out: m._malloc(ANALYSIS_BYTES) };
}

async function analyze(s, position, komi, visits) {
  const { m } = s;
  m.HEAP8.set(position.cells, s.cells);
  m.HEAP32.set(position.moves, s.moves >> 2);
  const ok = await m.ccall(
    "kg_analyze", "number",
    ["number", "number", "number", "number", "number", "number", "number", "number", "number", "number"],
    [s.engine, s.cells, position.toMove, s.moves, position.moves.length, komi, visits, s.out, s.err, ERR],
    { async: true }
  );
  if (!ok) throw new Error(`KataGo: ${m.UTF8ToString(s.err)}`);
  const at = s.out >> 2;
  const own = at + 4 + 24 * 6;
  return {
    visits: m.HEAP32[at],
    winrate: m.HEAPF32[at + 1],
    lead: m.HEAPF32[at + 2],
    best: m.HEAP32[at + 3] > 0 ? m.HEAP32[at + 4] : -1,
    ownership: m.HEAPF32.slice(own, own + N * N)
  };
}

// --- reviews ---------------------------------------------------------------------------

async function review({ id, komi, positions, passes }) {
  const { searches } = await engine;
  for (let pass = 0; pass < passes.length; pass += 1) {
    // Neighbouring positions share most of their evaluations, so each search
    // takes a run of them, then helps with whatever is left.
    const runs = searches.map((_, k) => {
      const from = Math.floor((k * positions.length) / searches.length);
      const to = Math.floor(((k + 1) * positions.length) / searches.length);
      return Array.from({ length: to - from }, (_, i) => from + i);
    });
    await Promise.all(searches.map(async (s, k) => {
      busy += 1;
      try {
        while (id === current) {
          let run = runs[k];
          if (!run.length) run = runs.reduce((a, b) => (b.length > a.length ? b : a));
          if (!run.length) break;
          const index = run === runs[k] ? run.shift() : run.pop();
          const r = await analyze(s, positions[index], komi, passes[pass]);
          if (id === current) postMessage({ id, index, pass, ...r });
        }
      } finally {
        busy -= 1;
        pump();
      }
    }));
    if (id !== current) return;
  }
  postMessage({ id, done: true });
}

let turn = Promise.resolve(); // searches belong to one review at a time

onmessage = ({ data }) => {
  current = data.id;
  if (!engine) {
    engine = start((loading) => postMessage({ id: current, loading }));
    engine.catch(() => {
      engine = null; // try again next time
    });
  }
  turn = turn.then(() => (data.id === current ? review(data) : null)).catch((err) => {
    postMessage({ id: data.id, error: err.message, unsupported: err.message === "no WebGPU" });
  });
};
