// The bots' engine: the Go app's C engine as WebAssembly (engine.wasm, built
// from server/games/go/engine). Used by engine-worker.js, and directly by the
// checks in tools/go.
//
// A position is { size, toMove, ko, last, last2, komi, cells, forbidden },
// cells and forbidden as strings of digits (forbidden null for none).

const WORDS = 8; // more than web_result's four doubles

export async function createEngine(module) {
  let memory = null;
  const instance = await WebAssembly.instantiate(module, {
    env: { emscripten_notify_memory_growth: () => {} }
  });
  const x = instance.exports;
  memory = x.memory;
  x._initialize();
  const tallySize = x.web_tally_size();

  const digits = (at, text) => {
    const bytes = new Uint8Array(memory.buffer, at, text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) - 48;
  };
  const setPosition = (p) => {
    digits(x.web_cells(), p.cells);
    if (p.forbidden) digits(x.web_forbidden(), p.forbidden);
    x.web_position(p.size, p.toMove, p.ko, p.last, p.last2, p.komi, p.forbidden ? 1 : 0);
  };

  return {
    // One of a search's trees; its totals, for finish().
    tree(p, { k, trees, playouts, seed, allowPass }) {
      setPosition(p);
      x.web_tree(k, trees, playouts, BigInt.asIntN(64, BigInt(seed)), allowPass ? 1 : 0);
      return memory.buffer.slice(x.web_tallies(), x.web_tallies() + tallySize);
    },
    finish(p, tallies, allowPass) {
      setPosition(p);
      tallies.forEach((t, k) => new Uint8Array(memory.buffer).set(new Uint8Array(t), x.web_tallies() + k * tallySize));
      x.web_finish(tallies.length, allowPass ? 1 : 0);
      const [move, winrate, bestWinrate, scoreLead] = new Float64Array(memory.buffer, x.web_result(), WORDS / 2);
      return { move, winrate, bestWinrate, scoreLead };
    },
    policy(p, { seed }) {
      setPosition(p);
      return { move: x.web_policy(BigInt.asIntN(64, BigInt(seed))) };
    },
    own(p, { playouts, seed }) {
      setPosition(p);
      x.web_own(playouts, BigInt.asIntN(64, BigInt(seed)));
      return { ownership: Array.from(new Float32Array(memory.buffer, x.web_ownership(), p.size * p.size)) };
    }
  };
}
