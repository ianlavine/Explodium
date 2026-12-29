// Runs engine-core.js off the main thread: { id, op, args } in, { id, value }
// or { id, error } out.
import { createEngine } from "./engine-core.js";

const engine = fetch(new URL("engine.wasm", import.meta.url)).then(async (res) => {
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
