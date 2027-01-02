// The screens, drawn as in the iPhone app (Sources/GoUI): menu, game, review,
// stats and rules.
import { BLACK, PASS, WHITE, colourName, other } from "../games/go/rules.js";
import { BoardView, diagram, stoneIcon } from "./board.js";
import { LEVEL_COUNT, Model, RATINGS, RECENT, played } from "./model.js";
import { katago } from "./engines.js";

const $ = (id) => document.getElementById(id);
const COLOURS = ["var(--win)", "var(--good)", "var(--inaccuracy)", "var(--warning)", "var(--loss)"];

// --- icons (Lucide, ISC licence, and a few of our own) ---

const PATHS = {
  cpu: '<rect x="4.5" y="4.5" width="15" height="15" rx="2"/><rect x="8.5" y="8.5" width="7" height="7" rx=".6"/><path d="M9 4.5V2M15 4.5V2M12 4.5V2M9 22v-2.5M15 22v-2.5M12 22v-2.5M4.5 9H2M4.5 15H2M4.5 12H2M22 9h-2.5M22 15h-2.5M22 12h-2.5"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H10"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9 9.5a3 2.5 0 0 1 6 0c0 2-2.9 2-2.9 3.9M12 17h.01"/>',
  bars: '<rect x="2" y="12" width="5" height="9" rx="1.2"/><rect x="9.5" y="8" width="5" height="13" rx="1.2"/><rect x="17" y="4" width="5" height="17" rx="1.2"/>',
  back: '<path d="m15 4-8 8 8 8"/>', forward: '<path d="m9 4 8 8-8 8"/>',
  first: '<path d="m11.5 5-7 7 7 7M19.5 5l-7 7 7 7"/>', last: '<path d="m12.500 5 7 7-7 7M4.500 5l7 7-7 7"/>',
  close: '<path d="M5 5l14 14M19 5 5 19"/>',
  flag: '<path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.500V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.800 0-4.500-.86-5.990-2.340l-3.600-3.600a2 2 0 0 1 2.830-2.820L7 15"/>',
  grid: '<path d="M3 3h18v18H3zM3 9h18M3 15h18M9 3v18M15 3v18"/>',
  gridOn: '<rect x="2" y="2" width="20" height="20" rx="3"/><g fill="currentColor" stroke="none">' +
    [6, 10.3, 14.6].map((y) => [6, 10.3, 14.6].map((x) => `<rect x="${x}" y="${y}" width="3.400" height="3.400" rx=".5"/>`).join("")).join("") + "</g>",
  chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="m7 14 4-4 4 4 5-6"/><g fill="currentColor" stroke="none"><circle cx="11" cy="10" r="1.800"/><circle cx="15" cy="14" r="1.800"/><circle cx="20" cy="8" r="1.800"/></g>',
  down: '<path d="M12 3v12M7 10.5l5 5 5-5M4 20.5h16"/>',
  lock: '<g fill="currentColor" stroke="none"><rect x="4.500" y="10.500" width="15" height="11" rx="2"/></g><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'
};
const icon = (name, size = 20, width = 2.2) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;

// --- updating a screen in place, so nothing flickers and taps aren't lost ---

function patch(el, html) {
  if (el.lastHtml === html) return;
  el.lastHtml = html;
  const next = document.createElement("template");
  next.innerHTML = html;
  sync(el, next.content);
}
function sync(from, to) {
  const have = [...from.childNodes];
  const want = [...to.childNodes];
  want.forEach((w, i) => {
    const h = have[i];
    if (!h) from.append(w);
    else if (h.nodeName !== w.nodeName || h.dataset?.key !== w.dataset?.key) h.replaceWith(w);
    else if (h.nodeType === Node.TEXT_NODE) {
      if (h.data !== w.data) h.data = w.data;
    } else {
      for (const { name } of [...h.attributes]) if (!w.hasAttribute(name)) h.removeAttribute(name);
      for (const { name, value } of w.attributes) if (h.getAttribute(name) !== value) h.setAttribute(name, value);
      sync(h, w);
    }
  });
  have.slice(want.length).forEach((h) => h.remove());
}

const button = (act, label, { cls = "", ic, size = 20, off = false } = {}) =>
  `<button class="${cls}" data-act="${act}"${off ? " disabled" : ""}>${ic ? icon(ic, size) : ""}<span>${label}</span></button>`;
const points = (x) => String(Number(x.toFixed(1)));

// --- menu ---

function homeHtml() {
  const { progress, level } = model;
  const chips = Array.from({ length: LEVEL_COUNT }, (_, i) => i + 1).map((l) => progress.isOpen(l)
    ? `<button class="chip${l === level ? " on" : ""}" data-act="level" data-value="${l}" aria-label="Level ${l}" aria-pressed="${l === level}">${l}</button>`
    : `<button class="chip" disabled aria-label="Level ${l}, locked">${icon("lock", 15)}</button>`);
  const note = katago.status === "loading" && katago.loading > 0 && katago.loading < 1
    ? `Getting KataGo ready… ${Math.round(katago.loading * 100)}%` : "";
  return `
    <div class="gap-a"></div>
    <div class="logo">${stoneIcon(BLACK, 48)}${stoneIcon(WHITE, 48)}</div>
    <h1>Go</h1>
    <div class="gap-b"></div>
    <div class="menu">
      ${button("play-bot", "Play Bot", { cls: "big", ic: "cpu", size: 23 })}
      ${button("practice", "Practice", { cls: "big plain", ic: "undo", size: 23 })}
      <p class="small">Not recorded · take back moves</p>
    </div>
    <p class="level-title">Level</p>
    <div class="chips">${chips.join("")}</div>
    <p class="small">${model.unlockProgress(level) ?? "&nbsp;"}</p>
    <div class="gap-c"></div>
    <p class="small loading">${note || "&nbsp;"}</p>
    <div class="links">
      ${button("rules", "How to play", { ic: "help", size: 18 })}
      ${button("stats", "Stats", { ic: "bars", size: 18 })}
      ${installer ? button("install", "Install", { ic: "down", size: 18 }) : ""}
    </div>`;
}

// --- game ---

function topHtml() {
  const { practice } = model;
  const playing = model.phase === "playing";
  return `
    <button class="icon" data-act="back" aria-label="Menu">${icon("back", 24, 2.6)}</button>
    <div class="title"><b>Level ${model.gameLevel}</b>${practice ? "<i>Practice</i>" : ""}</div>
    <span class="space"></span>
    ${practice ? button("undo", "Undo", { cls: "undo", ic: "undo", size: 16, off: !model.canUndo }) : ""}
    <button class="icon${model.showTerritory ? " lit" : ""}" data-act="territory" ${playing ? "" : 'style="opacity:0" disabled'}
      aria-label="${model.showTerritory ? "Hide" : "Show"} territory">${icon(model.showTerritory ? "gridOn" : "grid", 21)}</button>`;
}

function stripHtml() {
  const { game, human } = model;
  const card = (s, name) => `
    <div class="player${model.phase === "playing" && game.toMove === s ? " turn" : ""}">
      ${stoneIcon(s, 22)}
      <div><b>${name}</b><small>${colourName(s)}${s === WHITE ? ` +${points(game.komi)}` : ""}</small></div>
      <div class="caught"><b>${game.prisoners[s]}</b><small>captured</small></div>
    </div>`;
  return card(human, "You") + card(other(human), "Bot");
}

function statusText() {
  const { game } = model;
  if (model.thinking) {
    if (katago.status === "loading") return "Getting KataGo ready…";
    return game.moveCount === 0 ? "The bot plays Black and moves first" : "Bot is thinking…";
  }
  if (model.note) return model.note;
  if (model.ghost !== null) return "Tap the stone again to play it";
  if (model.playingOn) return "Play on to settle it, then pass";
  if (model.botJustPassed) return "The bot passed. Pass too to end the game, or play on";
  if (game.moveCount === 0) return "You play Black and move first. Tap a point";
  if (game.moveCount === 1 && model.human === WHITE) return "You play White. Tap a point";
  return "Your move";
}

function scoreLines(score) {
  const area = (s) => score.stones[s] + score.territory[s];
  const mine = score.winner === model.human;
  return `
    <p class="score">Black ${area(BLACK)} <i>·</i> White ${area(WHITE)} + ${points(score.komi)}</p>
    <p class="by${mine ? " won" : ""}">${score.winner
      ? `${mine ? "You win" : "The bot wins"} by ${points(Math.abs(score.margin))}` : "Exactly level"}</p>`;
}

function panelHtml() {
  if (model.phase === "counting") {
    const inner = model.score
      ? `${scoreLines(model.score)}
         <p class="explain">Crossed-out stones count as dead. Disagree? Play on and show it, then pass again.</p>
         <div class="row two">${button("play-on", "Play on", { cls: "big plain" })}${button("accept", "Accept", { cls: "big" })}</div>`
      : '<p class="status"><span class="spinner"></span>Both passed. Counting…</p>';
    return `<div class="fade count" data-key="count">${inner}</div>`;
  }
  if (model.phase === "finished") {
    const { result, resigned } = model.result;
    const next = model.unlocked;
    return `<div class="fade end" data-key="end">
      <h2>${{ win: "You won!", loss: "You lost", tie: "It's a draw" }[result]}</h2>
      ${resigned ? `<p class="by big">${resigned === "bot" ? "The bot" : "You"} resigned.</p>`
        : `${scoreLines(model.score)}<p class="explain">Stones plus surrounded points. White gets ${points(model.score.komi)} for moving second.</p>`}
      ${model.resultNote ? `<p class="by${next ? " lit" : ""}">${model.resultNote}</p>` : ""}
      <div class="row three">
        ${button("menu", "Menu", { cls: "big plain compact" })}
        ${button("review", "Review", { cls: "big plain compact", ic: "chart", size: 19, off: !model.game.moves.length })}
        ${next ? button("play-unlocked", `Play Level ${next}`, { cls: "big compact" }) : button("again", "Play again", { cls: "big compact" })}
      </div></div>`;
  }
  const can = model.isHumanTurn;
  const tone = model.note ? " warn" : model.botJustPassed || model.playingOn ? " bright" : "";
  return `<div class="fade" data-key="play">
    <p class="status${tone}">${model.thinking ? '<span class="spinner"></span>' : ""}<span>${statusText()}</span></p>
    <div class="controls">
      ${button("resign", "Resign", { cls: "tool", ic: "flag", size: 17 })}
      ${button("pass", "Pass", { cls: "tool", ic: "hand", size: 18, off: !can })}
      <span class="space"></span>
      ${button("play-ghost", "Play", { cls: "go", off: !(can && model.ghost !== null) })}
    </div></div>`;
}

const gameBoard = new BoardView({
  onTap: (p, moved) => (!moved || p !== model.ghost) && model.tap(p),
  onHover: (p) => model.hover(p)
});
let deal = 0;

function drawGame() {
  patch($("top"), topHtml());
  patch($("strip"), stripHtml());
  patch($("panel"), panelHtml());
  if (deal !== model.deal) gameBoard.reset();
  deal = model.deal;
  const { game, score, phase } = model;
  const playing = phase === "playing";
  gameBoard.draw({
    cells: game.cells, last: game.lastPoints[0], ghost: model.ghost, ghostColour: model.human,
    dead: new Set(score?.dead ?? []), owner: playing ? null : score?.owner, territory: playing ? model.territory : null
  });
}

// --- review ---

const signed = (x) => {
  const v = Math.round(x * 2) / 2;
  return v === 0 ? "0" : (v > 0 ? "+" : "−") + Math.abs(v);
};
const reviewBoard = new BoardView({ cell: 32 });
let shown = null;

function drawReview() {
  const { review } = model;
  const cover = $("cover");
  toggle(cover, !!review);
  if (!review) return;
  if (shown !== review) {
    shown = review;
    reviewBoard.reset();
    cover.innerHTML = `<section class="screen review"><header id="r-top"></header><div id="r-sum"></div>
      <div class="board-box"></div><div class="side"><div id="r-info"></div><div id="graph"></div><div id="r-nav"></div></div></section>`;
    cover.querySelector(".board-box").append(reviewBoard.el);
    listenGraph($("graph"));
  }
  const { current, moves } = review;
  const state = review.positions[current];
  const k = current - 1;
  const r = k >= 0 ? review.judged(k) : null;
  const mine = review.mine();

  patch($("r-top"), `<button class="icon" data-act="close-review" aria-label="Close review">${icon("close", 21, 2.6)}</button>
    <div class="title"><b>Review${review.byKataGo ? " · KataGo" : ""}</b><small>Level ${review.level} · you played ${colourName(review.human)}</small></div>`);
  patch($("r-sum"), `<div class="counts">${RATINGS.map((name, i) =>
    `<div><b style="color:${COLOURS[i]}">${mine.filter((m) => m.rating === i).length}</b><small>${name}</small></div>`).join("")}</div>
    ${review.done ? "" : `<div class="bar"><i style="width:${(review.progress * 100).toFixed(1)}%"></i></div>`}`);

  const marks = [];
  if (k >= 0 && moves[k] !== PASS) marks.push({ p: moves[k], kind: "ring", colour: r ? COLOURS[r.rating] : "var(--text)" });
  if (r && r.rating > 0 && r.best !== null && r.best !== PASS && !state.cells[r.best]) {
    marks.push({ p: r.best, kind: "better", colour: r.player });
  }
  reviewBoard.draw({ cells: state.cells, marks });

  const lead = review.lead(current);
  const who = k >= 0 && review.positions[k].toMove === review.human ? "You" : "Bot";
  patch($("r-info"), `<div><b>${k < 0 ? "Start" : `Move ${k + 1} · ${who}${moves[k] === PASS ? " passed" : ""}`}</b>
    ${r ? `<p style="color:${COLOURS[r.rating]}"><i></i>${RATINGS[r.rating]}${r.points >= 0.5 ? ` · −${signed(r.points).slice(1)}` : ""}</p>`
      : k >= 0 ? '<p class="quiet">Analysing…</p>' : ""}</div>
    ${lead === null ? "" : `<strong style="color:${signed(lead) === "0" ? "var(--text)" : lead > 0 ? "var(--win)" : "var(--loss)"}">${signed(lead)}</strong>`}`);

  const nav = (act, ic, label, on) => `<button class="nav" data-act="${act}" aria-label="${label}"${on ? "" : " disabled"}>${icon(ic, 22, 2.5)}</button>`;
  patch($("r-nav"), nav("r-prev-key", "first", "Previous mistake", review.previousKey !== undefined)
    + nav("r-prev", "back", "Previous move", current > 0)
    + `<span>${current} / ${moves.length}</span>`
    + nav("r-next", "forward", "Next move", current < moves.length)
    + nav("r-next-key", "last", "Next mistake", review.nextKey !== undefined));
  drawGraph(review, mine);
}

// Your lead in points through the game; above the middle line you were ahead.
function drawGraph(review, mine) {
  const el = $("graph");
  const { width: W, height: H } = el.getBoundingClientRect();
  if (!W) return;
  const values = review.evals.map((_, i) => review.lead(i));
  const biggest = Math.max(0, ...values.filter((v) => v !== null).map(Math.abs));
  const top = Math.min(30, Math.max(5, Math.ceil(biggest / 5) * 5));
  const pad = 8;
  const x = (i) => pad + ((W - 2 * pad) * i) / Math.max(1, values.length - 1);
  const y = (v) => pad + (H - 2 * pad) * (0.5 - Math.min(Math.max(v, -top), top) / (2 * top));
  const mid = y(0);
  let out = "";
  const every = top > 15 ? 10 : 5;
  for (let s = every; s < top; s += every) {
    for (const v of [s, -s]) out += `<path d="M${pad} ${y(v)}H${W - pad}" stroke="var(--dim)" stroke-opacity=".12"/>`;
  }
  const end = values.indexOf(null);
  const known = values.slice(0, end < 0 ? values.length : end).map((v, i) => `${x(i).toFixed(1)} ${y(v).toFixed(1)}`);
  if (known.length > 1) {
    const area = `M${pad} ${mid}L${known.join("L")}V${mid}Z`;
    out += `<clipPath id="above"><rect width="${W}" height="${mid}"/></clipPath><clipPath id="below"><rect y="${mid}" width="${W}" height="${H - mid}"/></clipPath>
      <path d="${area}" fill="var(--win)" fill-opacity=".28" clip-path="url(#above)"/><path d="${area}" fill="var(--loss)" fill-opacity=".28" clip-path="url(#below)"/>
      <path d="M${known.join("L")}" fill="none" stroke="var(--text)" stroke-opacity=".85" stroke-width="1.5" stroke-linejoin="round"/>`;
  }
  out += `<path d="M${pad} ${mid}H${W - pad}" stroke="var(--dim)" stroke-opacity=".5" stroke-dasharray="3 3"/>`;
  for (const r of mine) {
    if (r.rating >= 2) out += `<circle cx="${x(r.k + 1)}" cy="${y(values[r.k + 1])}" r="4" fill="${COLOURS[r.rating]}"/>`;
  }
  out += `<path d="M${x(review.current)} 2V${H - 2}" stroke="var(--accent)" stroke-width="2"/>
    <text x="${W - pad - 2}" y="${pad + 11}">+${top}</text><text x="${W - pad - 2}" y="${H - pad - 4}">−${top}</text>`;
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Your lead through the game">${out}</svg>`;
}
function listenGraph(el) {
  const go = (e) => {
    const box = el.getBoundingClientRect();
    const t = Math.min(Math.max((e.clientX - box.left - 8) / (box.width - 16), 0), 1);
    model.review?.show(Math.round(t * (model.review.positions.length - 1)));
  };
  el.addEventListener("pointerdown", (e) => {
    el.setPointerCapture(e.pointerId);
    go(e);
  });
  el.addEventListener("pointermove", (e) => el.hasPointerCapture(e.pointerId) && go(e));
}

// --- sheets ---

const sheetHead = (title) => `<header class="sheet-head"><h3>${title}</h3><button data-act="close-sheet">Done</button></header>`;
let statsTab = "recent";

function statsHtml() {
  const { progress } = model;
  const get = (l) => (statsTab === "recent" ? progress.recent(l) : progress.record(l));
  const levels = Array.from({ length: LEVEL_COUNT }, (_, i) => i + 1);
  const sum = (f) => levels.reduce((n, l) => n + f(get(l)), 0);
  const tab = (id, name) => `<button class="${statsTab === id ? "on" : ""}" data-act="tab" data-value="${id}">${name}</button>`;
  const rows = levels.map((l) => {
    const r = get(l);
    const n = played(r);
    const open = progress.isOpen(l);
    let detail;
    if (!n) detail = open ? "Not played yet" : "Locked";
    else {
      detail = [`${r.win}W`, `${r.loss}L`, r.tie ? `${r.tie}T` : "", statsTab === "recent" && n < RECENT ? `${n} of ${RECENT}` : ""]
        .filter(Boolean).join(" · ");
    }
    return `<div class="stat-row${open ? "" : " shut"}"><em>${l}</em><div><b>Level ${l}</b><small>${detail}</small></div>
      <strong>${n ? `${Math.round((r.win / n) * 100)}%` : open ? "—" : icon("lock", 16)}</strong></div>`;
  });
  return `${sheetHead("Stats")}
    <div class="tabs">${tab("recent", `Last ${RECENT}`)}${tab("all", "All time")}</div>
    <div class="totals"><div><b>${sum(played)}</b><small>played</small></div><div><b>${sum((r) => r.win)}</b><small>won</small></div>
      <div><b>${progress.bestBeaten ?? "—"}</b><small>best beaten</small></div></div>
    <div class="scroll">${rows.join("")}</div>`;
}

const RULES = [
  ["Taking turns", "Black and White take turns putting a stone on an empty point, where the lines cross. Black goes first. Stones never move. You can pass instead of playing."],
  ["Liberties", "The empty points right next to a stone (not diagonally) are its liberties. Stones of one colour that touch along the lines form a group and share their liberties.", [".....", "..L..", ".LXL.", "..L..", "....."]],
  ["Capturing", "Take away a group's last liberty and it is captured: the stones come off the board. You may not play where your own stone would have no liberties, unless that move captures.", [".....", "..X..", ".XOX.", "..B..", "....."]],
  ["Ko", "Black can take the white stone. If a single stone has just captured a single stone like that, White can't take it straight back: play somewhere else first. Nor may any move repeat an earlier position.", [".....", ".XO..", "XOBO.", ".XO..", "....."]],
  ["Living groups", "A group that surrounds two separate empty points (two eyes) can never be captured. Groups that can't make two eyes are dead."],
  ["The end and the score", "When neither of you wants to play, both pass and the game is counted: your stones on the board, plus the empty points only your stones surround. White gets 7.5 extra (komi) for moving second. Most points wins."],
  ["On this board", "Tap a point to put a faint stone there, then tap it again (or press Play) to play it. The grid button at the top shows who owns what, as the bot sees it."]
];

let sheet = null; // "stats" or "rules"
function openSheet(which) {
  sheet = which;
  const card = $("sheet").querySelector(".card");
  card.style.transform = "";
  card.lastHtml = null;
  if (which === "stats") {
    statsTab = "recent";
    card.innerHTML = statsHtml();
  } else {
    card.innerHTML = `${sheetHead("How to play")}<div class="scroll">${RULES.map(([title, text]) =>
      `<article><div><h4>${title}</h4><p>${text}</p></div></article>`).join("")}</div>`;
    RULES.forEach(([, , rows], i) => rows && card.querySelectorAll("article")[i].append(diagram(rows)));
  }
  toggle($("sheet"), true);
  guard();
}
function closeSheet() {
  sheet = null;
  toggle($("sheet"), false);
}

// Pulling a sheet down by its heading closes it.
{
  const card = $("sheet").querySelector(".card");
  let from = null;
  card.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".sheet-head") || e.target.closest("button")) return;
    from = e.clientY;
    card.setPointerCapture(e.pointerId);
    card.style.transition = "none";
  });
  card.addEventListener("pointermove", (e) => {
    if (from !== null) card.style.transform = `translateY(${Math.max(0, e.clientY - from)}px)`;
  });
  const end = (e) => {
    if (from === null) return;
    const far = e.clientY - from > 110;
    from = null;
    card.style.transition = "";
    card.style.transform = "";
    if (far) closeSheet();
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

// A question with one red answer.
let asking = null;
function ask({ title, text = "", yes, then }) {
  asking = then;
  $("ask").querySelector(".options").innerHTML = `<div class="group"><div class="what"><b>${title}</b>${text ? `<p>${text}</p>` : ""}</div>
    <button class="red" data-act="ask-yes">${yes}</button></div><button class="group keep" data-act="ask-no">Keep playing</button>`;
  toggle($("ask"), true);
}

function toggle(el, on) {
  if (el.classList.contains("open") === on) return;
  el.classList.toggle("open", on);
  el.inert = !on;
}

// --- putting it together ---

const SCREENS = {
  home: '<section class="screen home" id="home"></section>',
  game: '<section class="screen game"><header id="top"></header><div id="strip"></div><div class="board-box"></div><div id="panel"></div><div class="rest"></div></section>'
};
let screen = null;

function render() {
  const want = model.phase === "home" ? "home" : "game";
  if (screen !== want) {
    screen = want;
    $("app").innerHTML = SCREENS[want];
    if (want === "game") {
      gameBoard.reset();
      $("app").querySelector(".board-box").append(gameBoard.el);
    }
  }
  if (want === "home") patch($("home"), homeHtml());
  else drawGame();
  drawReview();
  guard();
}

function leave() {
  if (model.leavingForfeits) {
    ask({
      title: "Leave this game?", text: "A game you leave part-way counts as a loss.", yes: "Leave and take the loss",
      then: () => model.forfeit()
    });
  } else model.goHome();
}

const ACTS = {
  "play-bot": () => model.newGame(),
  practice: () => model.newPractice(),
  level: (v) => model.select(Number(v)),
  rules: () => openSheet("rules"),
  stats: () => openSheet("stats"),
  "close-sheet": closeSheet,
  tab: (v) => {
    statsTab = v;
    patch($("sheet").querySelector(".card"), statsHtml());
  },
  back: leave,
  undo: () => model.undo(),
  territory: () => model.toggleTerritory(),
  resign: () => ask({ title: "Resign this game?", yes: "Resign", then: () => model.resign() }),
  pass: () => model.pass(),
  "play-ghost": () => model.playGhost(),
  "play-on": () => model.playOn(),
  accept: () => model.acceptCount(),
  menu: () => model.goHome(),
  again: () => model.playAgain(),
  "play-unlocked": () => model.playUnlocked(),
  review: () => model.openReview(),
  "close-review": () => model.closeReview(),
  "r-prev": () => model.review.show(model.review.current - 1),
  "r-next": () => model.review.show(model.review.current + 1),
  "r-prev-key": () => model.review.show(model.review.previousKey),
  "r-next-key": () => model.review.show(model.review.nextKey),
  "ask-yes": () => {
    toggle($("ask"), false);
    asking?.();
    asking = null;
  },
  "ask-no": () => {
    toggle($("ask"), false);
    asking = null;
  },
  install: async () => {
    const prompt = installer;
    installer = null;
    render();
    await prompt.prompt();
  }
};
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (el && !el.disabled) ACTS[el.dataset.act](el.dataset.value);
});
document.addEventListener("contextmenu", (e) => e.preventDefault());

// Android's back button: closes what's open, then leaves the game, then the
// app. One spare step is kept in the history whenever there is something for
// it to close.
const somethingOpen = () => asking || sheet || model.review || model.phase !== "home";
function guard() {
  if (somethingOpen() && !history.state?.inside) history.pushState({ inside: true }, "");
}
addEventListener("popstate", () => {
  if (asking) ACTS["ask-no"]();
  else if (sheet) closeSheet();
  else if (model.review) model.closeReview();
  else if (model.phase !== "home") leave();
  guard();
});

let installer = null;
addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installer = e;
  render();
});
addEventListener("appinstalled", () => {
  installer = null;
  render();
});
new ResizeObserver(() => model.review && drawReview()).observe(document.body);

const model = new Model(render);
window.goApp = { model, katago }; // for checking
render();
model.restore();

katago.onChange = () => {
  render();
  model.reviewAhead();
};
katago.start();
// The phone took the GPU, or there was no connection: try again on return.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && katago.start());

navigator.serviceWorker?.register("sw.js").catch((err) => console.warn("offline use:", err));
navigator.storage?.persist?.();
