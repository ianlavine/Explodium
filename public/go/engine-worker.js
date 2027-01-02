// The search engine (games/go/engine.wasm) off the main thread: counting,
// territory, passing, and the bots when KataGo can't run.
// In: { id, op, args }. Out: { id, value } or { id, error }.
import { createEngine } from "../games/go/engine-core.js";

const engine = fetch(new URL("../games/go/engine.wasm", import.meta.url)).then(async (res) => {
  if (!res.ok) throw new Error(`engine.wasm: ${res.status}`);
  return createEngine(await WebAssembly.compile(await res.arrayBuffer()));
});
engine.catch(() => {});

onmessage = async ({ data: { id, op, args } }) => {
  try {
    postMessage({ id, value: (await engine)[op](...args) });
  } catch (err) {
    postMessage({ id, error: err.message });
  }
};
