// Go client: the board is one SVG (wood, lines, stones); the panel on the
// right holds both players, the buttons and, at the end, the count.
//
// With a mouse a ghost stone follows the pointer and a click plays. On a
// touch screen the first tap shows the ghost and a second tap there plays.
// Keys: P pass, U take back, T territory.
import "./engine-client.js";
import { socket, els, app, setBotThinking, prefersReducedMotion } from "../../shared/context.js";
import { Review, unloadKataGo } from "./review.js";
import { codeOf, parseCode } from "./rules.js";

const CELL = 52; // svg units between lines
const MARGIN = 40; // board edge to the outer lines (room for the coordinates)
const BLACK = 1;
const WHITE = 2;
const PASS = -1;
const LETTERS = "ABCDEFGHJKLMNOPQRST";

// Must match server/games/go/engine.js BOT_LEVELS by index.
const GO_BOT_LEVELS = [
  { name: "Level 1", headline: "320 playouts a move", blurb: "The app's Level 1" },
  { name: "Level 2", headline: "1,300 playouts", blurb: "The app's Level 2" },
  { name: "Level 3", headline: "10,000 playouts", blurb: "The app's Level 3" },
  { name: "Level 4", headline: "224,000 playouts", blurb: "The app's Level 4, the strongest" }
];

const NOTES = {
  suicide: "No liberties there — it would be captured at once.",
  ko: "Ko: you can't take back straight away. Play elsewhere first.",
  superko: "That would repeat an earlier position."
};

let state = null;
let hover = null; // point under the pointer
let lastPointer = "mouse";
let note = null; // why the last point clicked can't be played
let showTerritory = false;
let territory = null; // { cells, ownership } for the board it was worked out on
let animatedMove = null;
let rulesOpen = false;
let review = null; // the review open, if any
let codeOpen = false;
let codeDraft = null; // what's typed in the code box
let codeNote = null;
let restoring = null; // a game to put back: { code, moves }
let lost = false; // the server no longer has this (finished) game
let scrubbing = false; // dragging along its graph

const isActive = () => app.currentGame?.id === "go";
const other = (s) => (s === BLACK ? WHITE : BLACK);
const colourName = (s) => (s === BLACK ? "Black" : "White");
const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

function emit(event, payload = {}) {
  if (app.roomId) socket.emit(event, { roomId: app.roomId, ...payload });
}

const mySeat = () => app.myPlayerIndex ?? 0;
const seatOfColour = (colour) => (colour === BLACK ? state.blackSeat : 1 - state.blackSeat);
const colourOfSeat = (seat) => (seat === state.blackSeat ? BLACK : WHITE);
const myColour = () => colourOfSeat(mySeat());

function canAct() {
  if (!state || state.phase !== "playing" || state.thinking) return false;
  if (app.isSoloGame) return true;
  return seatOfColour(state.toMove) === mySeat();
}

function botName() {
  return GO_BOT_LEVELS[state?.botLevel ?? app.botLevel]?.name ?? "Bot";
}

// "You", the bot's name, "Opponent", or in hot-seat the colour.
function seatName(seat) {
  if (app.isSoloGame) return colourName(colourOfSeat(seat));
  if (seat === mySeat()) return "You";
  return app.isBotGame ? botName() : "Opponent";
}
const colourPlayer = (colour) => seatName(seatOfColour(colour));
const verb = (name, plural, singular) => (name === "You" ? plural : singular);

// --- board ---------------------------------------------------------------------------

const VIEW = () => MARGIN * 2 + CELL * (state.size - 1);
const xy = (p) => [MARGIN + (p % state.size) * CELL, MARGIN + Math.floor(p / state.size) * CELL];

function starPoints(size) {
  const edges = size === 9 ? [2, 6] : size === 13 ? [3, 9] : size === 19 ? [3, 9, 15] : [];
  const out = [];
  for (const r of edges) for (const c of edges) out.push(r * size + c);
  if (size === 9 || size === 13) out.push(Math.floor(size / 2) * (size + 1));
  return out;
}

// Who each point counts for, shown as small squares: the count once both
// passed, else the territory view's estimate.
function ownershipLayer() {
  const out = [];
  if (state.score) {
    const dead = new Set(state.score.dead);
    state.score.owner.forEach((o, p) => {
      if (!o || (state.cells[p] && !dead.has(p))) return;
      out.push({ p, colour: o, strength: 1 });
    });
  } else if (showTerritory && territory && territory.cells === state.cells.join("")) {
    territory.ownership.forEach((v, p) => {
      if (Math.abs(v) < 0.2) return;
      const colour = v > 0 ? BLACK : WHITE;
      if (state.cells[p] === colour) return;
      out.push({ p, colour, strength: Math.min(1, Math.abs(v)) });
    });
  }
  const size = CELL * 0.34;
  return out
    .map(({ p, colour, strength }) => {
      const [x, y] = xy(p);
      const s = size * (0.55 + 0.45 * strength);
      return `<rect class="go-own ${colour === BLACK ? "b" : "w"}" x="${x - s / 2}" y="${y - s / 2}" width="${s}" height="${s}" rx="2" style="opacity:${(0.35 + 0.6 * strength).toFixed(2)}" />`;
    })
    .join("");
}

function stoneSvg(p, colour, cls = "") {
  const [x, y] = xy(p);
  const r = CELL * 0.47;
  return `<g class="go-stone ${colour === BLACK ? "b" : "w"} ${cls}">
    <circle class="go-shadow" cx="${x + 1.5}" cy="${y + 2.5}" r="${r}" />
    <circle cx="${x}" cy="${y}" r="${r}" fill="url(#go-${colour === BLACK ? "black" : "white"})" />
  </g>`;
}

function renderBoard() {
  els.gameBoard.classList.add("go-board");
  if (!state) {
    els.gameBoard.innerHTML = "";
    return;
  }
  const S = state.size;
  const V = VIEW();
  const lo = MARGIN;
  const hi = MARGIN + CELL * (S - 1);
  let lines = "";
  for (let i = 0; i < S; i += 1) {
    const t = MARGIN + i * CELL;
    lines += `<line x1="${lo}" y1="${t}" x2="${hi}" y2="${t}" /><line x1="${t}" y1="${lo}" x2="${t}" y2="${hi}" />`;
  }
  let labels = "";
  for (let i = 0; i < S; i += 1) {
    const t = MARGIN + i * CELL;
    labels += `<text x="${t}" y="${MARGIN * 0.45}">${LETTERS[i]}</text><text x="${t}" y="${V - MARGIN * 0.3}">${LETTERS[i]}</text>`;
    labels += `<text x="${MARGIN * 0.4}" y="${t + 5}">${S - i}</text><text x="${V - MARGIN * 0.4}" y="${t + 5}">${S - i}</text>`;
  }
  const stars = starPoints(S)
    .map((p) => {
      const [x, y] = xy(p);
      return `<circle class="go-star" cx="${x}" cy="${y}" r="4.5" />`;
    })
    .join("");

  const shown = review?.board();
  const cells = shown?.cells ?? state.cells;
  const dead = new Set(shown ? [] : state.score?.dead ?? []);
  const last = shown ? shown.last : state.lastMove;
  const fresh = !shown && last !== null && last !== PASS && animatedMove !== state.moveCount && !prefersReducedMotion();
  let stones = "";
  cells.forEach((c, p) => {
    if (!c) return;
    const cls = [];
    if (dead.has(p)) cls.push("dead");
    if (p === last && fresh) cls.push("fresh");
    stones += stoneSvg(p, c, cls.join(" "));
    if (dead.has(p)) {
      const [x, y] = xy(p);
      const d = CELL * 0.16;
      stones += `<path class="go-dead-x ${c === BLACK ? "on-b" : "on-w"}" d="M${x - d} ${y - d}L${x + d} ${y + d}M${x + d} ${y - d}L${x - d} ${y + d}" />`;
    }
  });
  let marker = "";
  if (last !== null && last !== PASS && cells[last]) {
    const [x, y] = xy(last);
    marker = shown?.ring
      ? `<circle class="go-ring ${shown.ring}" cx="${x}" cy="${y}" r="${CELL * 0.47}" />`
      : `<circle class="go-last ${cells[last] === BLACK ? "on-b" : "on-w"}" cx="${x}" cy="${y}" r="${CELL * 0.17}" />`;
  }
  if (shown?.better) {
    const [x, y] = xy(shown.better.point);
    marker += `<circle class="go-ghost ${shown.better.colour === BLACK ? "b" : "w"}" cx="${x}" cy="${y}" r="${CELL * 0.47}" />
      <circle class="go-ring best" cx="${x}" cy="${y}" r="${CELL * 0.47}" />`;
  }

  els.gameBoard.innerHTML = `<svg class="go-svg" viewBox="0 0 ${V} ${V}" role="img" aria-label="Go board">
    <defs>
      <radialGradient id="go-black" cx="0.35" cy="0.3" r="0.75">
        <stop offset="0" stop-color="#5c5f66" /><stop offset="0.55" stop-color="#202226" /><stop offset="1" stop-color="#0e0f11" />
      </radialGradient>
      <radialGradient id="go-white" cx="0.35" cy="0.3" r="0.8">
        <stop offset="0" stop-color="#ffffff" /><stop offset="0.6" stop-color="#ebe8e1" /><stop offset="1" stop-color="#c4c0b6" />
      </radialGradient>
      <linearGradient id="go-wood" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#e2b974" /><stop offset="1" stop-color="#cf9f55" />
      </linearGradient>
    </defs>
    <rect class="go-wood" x="0" y="0" width="${V}" height="${V}" rx="14" fill="url(#go-wood)" />
    <g class="go-lines">${lines}</g>
    <g class="go-labels">${labels}</g>
    ${stars}
    <g class="go-own-layer">${shown ? "" : ownershipLayer()}</g>
    ${stones}${marker}
    <g class="go-ghost-layer"></g>
  </svg>`;
  if (last !== null) animatedMove = state.moveCount;
  renderGhost();
}

function renderGhost() {
  const layer = els.gameBoard.querySelector(".go-ghost-layer");
  if (!layer || !state) return;
  const playable = hover !== null && canAct() && state.cells[hover] === 0;
  const blocked = playable && state.illegal[hover];
  els.gameBoard.classList.toggle("can-place", playable && !blocked);
  if (!playable) {
    layer.innerHTML = "";
    return;
  }
  const [x, y] = xy(hover);
  if (blocked) {
    layer.innerHTML = `<circle class="go-ghost-no" cx="${x}" cy="${y}" r="${CELL * 0.2}" />`;
    return;
  }
  layer.innerHTML = `<circle class="go-ghost ${state.toMove === BLACK ? "b" : "w"}" cx="${x}" cy="${y}" r="${CELL * 0.47}" />`;
}

// --- panel ---------------------------------------------------------------------------

function playerCard(seat) {
  const colour = colourOfSeat(seat);
  const toMove = state.phase === "playing" && state.toMove === colour;
  const won = state.phase === "over" && state.result?.winnerSeat === seat;
  const caps = state.prisoners[colour];
  const sub = `${colourName(colour)}${colour === WHITE ? ` · komi ${fmt(state.komi)}` : ""}`;
  const thinking = toMove && state.thinking ? `<span class="go-thinking">thinking…</span>` : "";
  return `<div class="go-player${toMove ? " to-move" : ""}${won ? " won" : ""}">
    <svg class="go-player-stone" viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="13" class="${colour === BLACK ? "b" : "w"}" /></svg>
    <div class="go-player-name"><strong>${seatName(seat)}</strong><small>${sub}</small></div>
    <div class="go-player-caps"><strong>${caps}</strong><small>captured</small></div>
    ${thinking}
  </div>`;
}

function scoreLines(score) {
  const row = (colour) => {
    const komi = colour === WHITE ? ` + ${fmt(state.komi)} komi` : "";
    return `<div class="go-score-row"><span>${colourName(colour)} (${colourPlayer(colour)})</span>
      <span>${score.stones[colour]} stones + ${score.territory[colour]} area${komi}</span>
      <strong>${fmt(score.total[colour])}</strong></div>`;
  };
  return `<div class="go-score">${row(BLACK)}${row(WHITE)}</div>`;
}

function marginText(score) {
  if (!score.winner) return "A tie";
  return `${colourName(score.winner)} by ${fmt(Math.abs(score.margin))}`;
}

function resultText() {
  const r = state.result;
  if (!r) return "";
  if (r.reason === "resign") {
    const loser = 1 - r.winnerSeat;
    return `${seatName(loser)} resigned — ${seatName(r.winnerSeat)} ${verb(seatName(r.winnerSeat), "win", "wins")}`;
  }
  if (r.winnerSeat === null) return "A tie";
  const name = seatName(r.winnerSeat);
  return `${name} ${verb(name, "win", "wins")} — ${marginText(state.score)}`;
}

function resultClass() {
  const r = state.result;
  if (!r || r.winnerSeat === null) return "draw";
  if (app.isSoloGame) return "neutral";
  return r.winnerSeat === mySeat() ? "win" : "loss";
}

function statusLine() {
  if (state.phase === "over") return "";
  if (state.phase === "counting") {
    if (state.counting) return "Both passed. Counting…";
    return "Both passed. Dead stones are crossed out; the small squares show whose area each point is.";
  }
  if (note) return note;
  const last = state.lastMove;
  if (last === PASS && !state.playingOn && canAct()) {
    return `${colourPlayer(other(state.toMove))} passed. Pass too to end the game and count, or play on.`;
  }
  if (state.playingOn && canAct()) return "Playing on: settle what's alive, then pass to count again.";
  return "";
}

function renderPanel() {
  els.hand.classList.add("go-panel");
  if (!state) {
    els.hand.innerHTML = "";
    return;
  }
  if (review) {
    els.hand.innerHTML = review.panel();
    return;
  }
  const playing = state.phase === "playing";
  const status = statusLine();
  let middle = "";

  if (state.phase === "counting" && state.score) {
    const online = !app.isSoloGame && !app.isBotGame;
    const iAccepted = online && state.accepted[mySeat()];
    const theyAccepted = online && state.accepted[1 - mySeat()];
    middle = `<div class="go-count">
      <div class="go-count-head">${marginText(state.score)}</div>
      ${scoreLines(state.score)}
      ${theyAccepted && !iAccepted ? `<p class="go-note">Your opponent accepted this count.</p>` : ""}
      <div class="go-buttons">
        ${iAccepted ? `<span class="go-note">Waiting for your opponent…</span>` : `<button type="button" class="primary-btn go-accept">Accept count</button>`}
        <button type="button" class="ghost-btn go-play-on">Play on</button>
      </div>
    </div>`;
  } else if (state.phase === "over") {
    middle = `<div class="go-result ${resultClass()}">${resultText()}</div>
      ${state.score ? scoreLines(state.score) : ""}
      <div class="go-buttons"><button type="button" class="primary-btn go-again">Play again</button>
      ${state.moves?.length ? `<button type="button" class="ghost-btn go-open-review">Review</button>` : ""}
      ${state.canUndo ? `<button type="button" class="ghost-btn go-undo">Take back</button>` : ""}</div>`;
  }

  const controls =
    state.phase === "over"
      ? ""
      : `<div class="go-buttons">
      ${playing ? `<button type="button" class="ghost-btn go-pass"${canAct() ? "" : " disabled"}>Pass</button>` : ""}
      ${state.canUndo ? `<button type="button" class="ghost-btn go-undo">Take back</button>` : ""}
      <button type="button" class="ghost-btn go-resign">Resign</button>
    </div>
    ${playing ? `<label class="go-toggle"><input type="checkbox" class="go-territory"${showTerritory ? " checked" : ""} /> Show territory</label>` : ""}`;

  const order = app.isSoloGame ? [state.blackSeat, 1 - state.blackSeat] : [mySeat(), 1 - mySeat()];
  els.hand.innerHTML = `
    <div class="go-players">${order.map(playerCard).join("")}</div>
    ${status ? `<p class="go-status">${status}</p>` : ""}
    ${middle}
    ${controls}
    ${offline() && state.phase === "playing" && !state.start && !state.moves.length && savedGame() ? `<div class="go-buttons"><button type="button" class="ghost-btn go-continue">Continue unfinished game</button></div>` : ""}
    ${codePanel()}
    <details class="go-rules go-howto"${rulesOpen ? " open" : ""}>
      <summary>How to play</summary>
      <ul>
        <li>Black and White take turns placing a stone on an empty point. Black goes first.</li>
        <li>A group of stones with no empty points next to it (liberties) is captured and taken off.</li>
        <li>You can't play where your stone would have no liberties, unless it captures.</li>
        <li>Ko: you can't make a move that repeats an earlier position, so a single stone just captured can't be taken back at once.</li>
        <li>When you think the game is over, pass. Two passes in a row end it.</li>
        <li>Area scoring: your stones plus the empty points only you surround. White gets ${fmt(state.komi)} komi for going second.</li>
        <li>Keys: P pass, U take back, T territory.</li>
      </ul>
    </details>`;
}

function updateTurnText() {
  if (!state) return;
  if (state.phase === "over") {
    els.turnStatus.textContent = `Game over — ${resultText()}`;
    setBotThinking(false);
    return;
  }
  if (state.phase === "counting") {
    els.turnStatus.textContent = state.counting ? "Counting…" : `Count: ${marginText(state.score)}`;
    setBotThinking(false);
    return;
  }
  const colour = colourName(state.toMove);
  if (app.isSoloGame) els.turnStatus.textContent = `${colour} to play`;
  else if (canAct()) els.turnStatus.textContent = `Your move (${colour})`;
  else els.turnStatus.textContent = `${colourPlayer(state.toMove)}'s move (${colour})`;
  setBotThinking(app.isBotGame && state.thinking);
}

function render() {
  renderBoard();
  renderPanel();
  updateTurnText();
}

function requestTerritory() {
  if (showTerritory && state?.phase === "playing") emit("go_territory");
}

// --- codes, and games cut off --------------------------------------------------------

const SAVED = "go.unfinished";
const offline = () => app.isBotGame || app.isSoloGame; // not against a person
const currentCode = () => codeOf(state.cells, state.toMove, myColour());

// The game so far: where it started, and the moves since.
const record = () => ({
  code: codeOf(state.start?.cells ?? state.cells.map(() => 0), state.start?.toMove ?? BLACK, myColour()),
  moves: state.moves
});

function savedGame() {
  try {
    const g = JSON.parse(localStorage.getItem(SAVED));
    return g && !parseCode(g.code).error && Array.isArray(g.moves) ? g : null;
  } catch {
    return null;
  }
}

// Keeps an unfinished game in this browser, in case the page goes.
function save() {
  if (!offline()) return;
  try {
    if (state.phase === "over") localStorage.removeItem(SAVED);
    else if (state.moves.length || state.start) localStorage.setItem(SAVED, JSON.stringify(record()));
  } catch {
    // private windows may refuse; the game goes on
  }
}

function load(game) {
  note = null;
  codeDraft = null;
  codeNote = null;
  animatedMove = null;
  emit("go_load", game);
}

function loadTyped() {
  const parsed = parseCode(codeDraft ?? currentCode());
  if (parsed.error) {
    codeNote = parsed.error;
    renderPanel();
  } else load({ code: codeDraft ?? currentCode() });
}

function newRoom() {
  socket.emit(app.isBotGame ? "start_bot" : "start_solo", { gameId: "go", botLevel: app.botLevel });
}

// The server drops a game as soon as the connection does (or when it
// restarts). Once back, ask for a new one and put the game back as it was.
socket.on("disconnect", () => {
  if (!isActive() || !state) return;
  lost = true;
  state.canUndo = false;
  if (state.phase !== "over") els.turnStatus.textContent = offline() ? "Reconnecting…" : "The connection was lost.";
});
socket.on("connect", () => {
  if (!isActive() || !state || !lost || !offline() || state.phase === "over") return;
  restoring = record();
  newRoom();
});

// The position as text, to copy; paste another over it and load it.
function codePanel() {
  return `<details class="go-rules go-code"${codeOpen ? " open" : ""}>
    <summary>Position code</summary>
    <input type="text" class="go-code-text" aria-label="Position code" spellcheck="false" autocomplete="off" value="${(codeDraft ?? currentCode()).replace(/[&"<>]/g, "")}" />
    ${codeNote ? `<p class="go-note">${codeNote}</p>` : ""}
    <div class="go-buttons">
      <button type="button" class="ghost-btn go-copy">Copy</button>
      ${offline() ? `<button type="button" class="ghost-btn go-load">Load</button>` : ""}
    </div>
    ${offline() ? `<p class="go-note">To set up a game, paste its code here and press Load. The two letters at the end are whose turn it is, then your colour (b or w).</p>` : ""}
  </details>`;
}

// --- review --------------------------------------------------------------------------

function openReview() {
  if (!state?.moves?.length || review) return;
  const solo = app.isSoloGame;
  review = new Review({
    moves: state.moves,
    start: state.start,
    komi: state.komi,
    side: solo ? null : myColour(),
    names: {
      [BLACK]: solo ? "Black" : colourPlayer(BLACK),
      [WHITE]: solo ? "White" : colourPlayer(WHITE)
    },
    margin: state.score?.margin ?? null,
    onChange: render
  });
  render();
}

function closeReview() {
  review?.close();
  review = null;
  scrubbing = false;
}

function scrub(event) {
  const graph = els.hand.querySelector(".go-graph");
  if (graph) review.show(review.positionAt(event.clientX, graph.getBoundingClientRect()));
}

els.hand.addEventListener("pointerdown", (event) => {
  if (!isActive() || !review || !(event.target instanceof Element) || !event.target.closest(".go-graph")) return;
  event.preventDefault();
  scrubbing = true;
  scrub(event);
});
// The graph is redrawn while it's dragged, so the drag is followed from here.
window.addEventListener("pointermove", (event) => {
  if (scrubbing && review) scrub(event);
});
for (const end of ["pointerup", "pointercancel"]) {
  window.addEventListener(end, () => {
    scrubbing = false;
  });
}

// --- input ---------------------------------------------------------------------------

function pointFromEvent(event) {
  const svg = els.gameBoard.querySelector("svg.go-svg");
  const ctm = svg?.getScreenCTM();
  if (!ctm || !state) return null;
  const pt = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  const c = Math.round((pt.x - MARGIN) / CELL);
  const r = Math.round((pt.y - MARGIN) / CELL);
  if (r < 0 || c < 0 || r >= state.size || c >= state.size) return null;
  return r * state.size + c;
}

function tryPlay(p) {
  if (!canAct() || state.cells[p] !== 0) return false;
  const why = state.illegal[p];
  if (why) {
    note = NOTES[why] ?? "You can't play there.";
    renderPanel();
    return true;
  }
  note = null;
  hover = null;
  emit("go_play", { point: p });
  return true;
}

els.gameBoard.addEventListener("pointerdown", (event) => {
  if (isActive()) lastPointer = event.pointerType || "mouse";
});

els.gameBoard.addEventListener("pointermove", (event) => {
  if (!isActive() || !state || (event.pointerType && event.pointerType !== "mouse")) return;
  const p = pointFromEvent(event);
  if (p === hover) return;
  hover = p;
  renderGhost();
});

els.gameBoard.addEventListener("pointerleave", (event) => {
  if (!isActive() || (event.pointerType && event.pointerType !== "mouse")) return;
  hover = null;
  renderGhost();
});

els.gameBoard.addEventListener("click", (event) => {
  if (!isActive() || !state || state.phase !== "playing") return;
  const p = pointFromEvent(event);
  if (p === null) return;
  if (lastPointer !== "mouse" && p !== hover) {
    // Touch: the first tap shows where it would go, a second tap plays it.
    hover = p;
    renderGhost();
    return;
  }
  tryPlay(p);
});

function pass() {
  if (!canAct()) return;
  note = null;
  emit("go_pass");
}

function undo() {
  if (!state?.canUndo) return;
  note = null;
  emit("go_undo");
}

function toggleTerritory(on) {
  showTerritory = on;
  territory = null;
  requestTerritory();
  render();
}

els.hand.addEventListener("click", (event) => {
  if (!isActive() || !state) return;
  const t = event.target;
  if (!(t instanceof Element)) return;
  if (review) {
    const act = t.closest("[data-review]")?.dataset.review;
    if (act === "close") {
      closeReview();
      render();
    } else if (act) review.act(act);
    return;
  }
  if (t.closest(".go-open-review")) openReview();
  else if (t.closest(".go-pass")) pass();
  else if (t.closest(".go-undo")) undo();
  else if (t.closest(".go-resign")) {
    if (window.confirm("Resign this game?")) emit("go_resign");
  } else if (t.closest(".go-accept")) emit("go_accept");
  else if (t.closest(".go-play-on")) emit("go_play_on");
  else if (t.closest(".go-again")) {
    if (lost && offline()) newRoom();
    else emit("go_restart");
  } else if (t.closest(".go-continue")) load(savedGame());
  else if (t.closest(".go-load")) loadTyped();
  else if (t.closest(".go-copy")) {
    const box = els.hand.querySelector(".go-code-text");
    box.select();
    navigator.clipboard?.writeText(box.value).then(() => (t.textContent = "Copied"), () => {});
  }
});

els.hand.addEventListener("input", (event) => {
  if (isActive() && event.target.classList.contains("go-code-text")) codeDraft = event.target.value;
});
els.hand.addEventListener("keydown", (event) => {
  if (isActive() && event.key === "Enter" && offline() && event.target.classList.contains("go-code-text")) loadTyped();
});

els.hand.addEventListener("change", (event) => {
  if (!isActive() || !(event.target instanceof HTMLInputElement)) return;
  if (event.target.classList.contains("go-territory")) toggleTerritory(event.target.checked);
});

els.hand.addEventListener(
  "toggle",
  (event) => {
    if (isActive() && event.target instanceof HTMLDetailsElement && event.target.classList.contains("go-rules")) {
      if (event.target.classList.contains("go-code")) codeOpen = event.target.open;
      else rulesOpen = event.target.open;
    }
  },
  true
);

window.addEventListener("keydown", (event) => {
  if (!isActive() || !state || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  const k = event.key.toLowerCase();
  if (review) {
    if (k === "arrowleft") review.step(-1);
    else if (k === "arrowright") review.step(1);
    else if (k === "escape") {
      closeReview();
      render();
    } else return;
    event.preventDefault();
    return;
  }
  if (k === "p") pass();
  else if (k === "u") undo();
  else if (k === "t" && state.phase === "playing") toggleTerritory(!showTerritory);
});

socket.on("go_territory", (payload) => {
  if (!isActive() || !state || payload.roomId !== app.roomId || !showTerritory) return;
  territory = { cells: payload.cells, ownership: payload.ownership };
  renderBoard();
});

// --- lifecycle -----------------------------------------------------------------------

function resetUi() {
  els.gameBoard.classList.remove("go-board", "can-place");
  els.hand.classList.remove("go-panel");
}

function forget() {
  closeReview();
  codeDraft = codeNote = null;
  state = null;
  hover = null;
  note = null;
  territory = null;
  animatedMove = null;
}

export const go = {
  id: "go",
  name: "Go",
  hasBots: true,
  botLevels: GO_BOT_LEVELS,

  handleState(payload, resetGameUi) {
    if (!payload.go) return false;
    const prev = state;
    state = payload.go;
    lost = false;
    if (restoring) {
      const game = restoring;
      restoring = null;
      load(game);
      return true;
    }
    if (!prev || prev.cells.join("") !== state.cells.join("")) codeDraft = codeNote = null;
    save();
    if (state.phase !== "over") closeReview();
    if (!prev || state.moveCount !== prev.moveCount || state.phase !== prev.phase) note = null;
    if (prev && state.moveCount < prev.moveCount) animatedMove = null;
    resetGameUi();
    render();
    if (!prev || prev.cells.join("") !== state.cells.join("")) requestTerritory();
    return true;
  },

  handleTurn() {
    if (!isActive() || !state) return false;
    updateTurnText();
    return true;
  },

  clearState: forget,
  resetUi,
  onMatchFound: forget,
  onOpponentLeft: forget,
  onExit() {
    forget();
    unloadKataGo(); // gives the graphics memory back
  }
};
