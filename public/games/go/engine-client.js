// The bots think in the player's browser (the site's host is far too small
// for them). The server still runs the game: when it needs a search it sends
// go_engine_request to a player in the room, and this answers.
import { socket } from "../../shared/context.js";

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
        for (const job of this.pending.values()) job.reject(new Error(event.message || "worker failed"));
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
// territory view have their own, so they never wait behind a long search.
const bots = [new Engine(), new Engine()];
const analyst = new Engine();

async function answer({ cmd, position, options, analysis }) {
  const engine = analysis ? analyst : bots[0];
  if (cmd === "policy") return engine.call("policy", position, options);
  if (cmd === "own") return engine.call("own", position, options);
  const { trees, allowPass } = options;
  const tallies = await Promise.all(
    Array.from({ length: trees }, (_, k) => bots[k % bots.length].call("tree", position, { ...options, k }))
  );
  return engine.call("finish", position, tallies, allowPass);
}

socket.on("go_engine_request", async (request) => {
  let reply;
  try {
    reply = { value: await answer(request) };
  } catch (err) {
    console.error("go engine:", err);
    reply = { error: String(err?.message ?? err) };
  }
  socket.emit("go_engine_reply", { id: request.id, ...reply });
});
