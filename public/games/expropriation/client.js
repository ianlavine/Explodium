// Expropriation Drill client: a solo trainer for the classic Fresh Fish path
// rule that runs entirely in the browser. The server only opens the room
// (server/games/expropriation/game.js); the deal, the two tries and every
// explanation happen here. Rules and dealer: ./engine.js. Example pairs:
// ./lessons.js.
//
// Two modes share the game screen. Random drill deals a board, drops one tile
// and asks which plots become paths. Examples walks through fixed A/B pairs
// that differ in one square. Either way a first wrong answer only says so (no
// hint, the marks stay put); a second wrong answer shows the answer and why.
import { els, app } from "../../shared/context.js";
import { STALLS_FOR, COLS, coord, indexOf, generate, parseBoard } from "./engine.js";
import { LESSONS } from "./lessons.js";

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem("xd-" + key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("xd-" + key, JSON.stringify(value));
    } catch {
      // storage blocked: the drill still works, it just forgets
    }
  }
};

const ICONS = {
  ok: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.6 8.4l2.9 2.9 5.9-6.6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  bad: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  miss: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.4v5.8" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="8" cy="12.4" r="1.4" fill="currentColor"/></svg>'
};

const tileWord = (t) => (t === "stall" ? "stall" : "flea market");
const coordSpans = (text) => text.replace(/\b([A-J](?:10|[1-9]))\b/g, '<span class="xd-coord">$1</span>');
function list(items) {
  if (items.length <= 1) return items.join("");
  if (items.length > 5) return items.slice(0, 4).join(", ") + ` and ${items.length - 4} more`;
  return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

// ---- one market square on screen -------------------------------------------

class BoardView {
  constructor(boardEl, whysEl, onChange) {
    this.el = boardEl;
    this.whys = whysEl;
    this.onChange = onChange || (() => {});
    this.P = null;
    this.F = new Map();
    this.diff = new Set();
    this.hover = null;
    this.pin = null;
    this.drop = false;
    this.fresh = false;
    boardEl.addEventListener("click", (e) => {
      const b = e.target.closest("button.xd-cell");
      if (b) this.tap(+b.dataset.i);
    });
    whysEl.addEventListener("click", (e) => {
      const b = e.target.closest(".xd-why");
      if (!b) return;
      const i = +b.dataset.i;
      this.pin = this.pin === i ? null : i;
      this.highlight();
    });
    const enter = (e) => {
      const b = e.target.closest(".xd-why");
      if (b) {
        this.hover = +b.dataset.i;
        this.highlight();
      }
    };
    const leave = (e) => {
      if (e.target.closest(".xd-why")) {
        this.hover = null;
        this.highlight();
      }
    };
    whysEl.addEventListener("mouseover", enter);
    whysEl.addEventListener("mouseout", leave);
    whysEl.addEventListener("focusin", enter);
    whysEl.addEventListener("focusout", leave);
  }

  load(P, diff = []) {
    this.P = P;
    this.F = new Map(P.forced);
    this.diff = new Set(diff);
    this.hover = this.pin = null;
    this.drop = true;
    this.render();
    this.drop = false;
  }

  C(i) {
    return `<span class="xd-coord">${coord(this.P.n, i)}</span>`;
  }

  tap(i) {
    const P = this.P;
    if (!P.revealed) {
      P.sel = P.sel.includes(i) ? P.sel.filter((k) => k !== i) : [...P.sel, i];
      this.render();
      this.el.querySelector(`.xd-cell[data-i="${i}"]`)?.focus({ preventScroll: true });
      this.onChange();
    } else {
      this.pin = this.pin === i ? null : i;
      this.highlight();
    }
  }

  // "right", "wrong" (first miss: nothing else is said) or "shown" (second miss: answer revealed).
  check() {
    const P = this.P;
    if (P.revealed) return P.correct ? "right" : "shown";
    const right = P.sel.length === this.F.size && P.sel.every((i) => this.F.has(i));
    P.tries += 1;
    if (!right && P.tries < 2) {
      const wrap = this.el.closest(".xd-wrap");
      wrap.classList.remove("shake");
      void wrap.offsetWidth; // restart the animation
      wrap.classList.add("shake");
      return "wrong";
    }
    P.revealed = true;
    P.correct = right;
    P.order = [...this.F.keys()].sort((a, b) => a - b);
    this.fresh = true;
    this.render();
    this.fresh = false;
    return right ? "right" : "shown";
  }

  status(i) {
    const P = this.P, picked = P.sel.includes(i), forced = this.F.has(i);
    if (!P.revealed) return picked ? "sel" : null;
    if (forced) return picked ? "ok" : "miss";
    return picked ? "bad" : null;
  }

  reasonText(i) {
    return this.F.get(i)
      .map((r) =>
        r.kind === "split"
          ? `Building here would cut ${list(r.cut.map((k) => this.C(k)))} off from the rest of the network.`
          : `It is the last open square beside the stall at ${this.C(r.tile)}.`
      )
      .join(" ");
  }

  protectedBy(i) {
    const out = new Set([i]);
    for (const r of this.F.get(i) || []) {
      if (r.kind === "split") r.cut.forEach((k) => out.add(k));
      else out.add(r.tile);
    }
    return out;
  }

  cellEl(i, disp) {
    const { n, cells, idx, revealed } = this.P;
    const cell = cells[i], t = disp[i], st = this.status(i);
    const interactive = revealed ? st === "ok" || st === "miss" || st === "bad" : cell.t === "empty";
    const el = document.createElement(interactive ? "button" : "div");
    if (interactive) el.type = "button";
    el.className = "xd-cell " + t;
    el.dataset.i = i;
    let label = coord(n, i) + ": ";

    if (t === "path") {
      // Paths join across the grid gap, so the network reads as one road.
      const fresh = revealed && this.F.has(i);
      const color = fresh ? "var(--xd-asphalt-new)" : "var(--xd-asphalt)";
      const r = Math.floor(i / n), c = i % n;
      const right = c < n - 1 && disp[i + 1] === "path";
      const down = r < n - 1 && disp[i + n] === "path";
      const joins = [];
      if (right) joins.push(`var(--xd-gap) 0 0 0 ${color}`);
      if (down) joins.push(`0 var(--xd-gap) 0 0 ${color}`);
      if (right && down && disp[i + n + 1] === "path") joins.push(`var(--xd-gap) var(--xd-gap) 0 0 ${color}`);
      if (joins.length) el.style.boxShadow = joins.join(", ");
      if (fresh) {
        el.classList.add("fresh");
        if (st === "miss") el.classList.add("missed");
        if (this.fresh) {
          el.classList.add("go");
          el.style.setProperty("--d", `${this.P.order.indexOf(i) * 70}ms`);
        }
      }
      label += fresh ? "expropriated, now a path" : "path";
    } else if (t === "empty") {
      label += "open plot";
      if (st === "sel") {
        el.classList.add("sel");
        label += ", marked to become a path";
      }
      if (st === "bad") {
        el.classList.add("wrong");
        label += ", marked but stays open";
      }
      if (!revealed) el.setAttribute("aria-pressed", st === "sel" ? "true" : "false");
    } else if (t === "stall") {
      el.innerHTML = '<span class="xd-awning"></span>';
      label += "stall";
    } else {
      label += "flea market";
    }

    if (i === idx) {
      el.classList.add("new");
      if (this.drop) el.classList.add("drop");
      label += " (just placed)";
    }
    if (this.diff.has(i)) {
      el.classList.add("diff");
      label += " (the square that differs)";
    }
    if (st === "ok" || st === "miss" || st === "bad") {
      el.insertAdjacentHTML("beforeend", `<span class="xd-badge ${st}">${ICONS[st]}</span>`);
      label += st === "ok" ? ", you found it" : st === "miss" ? ", you missed it" : "";
    }
    el.setAttribute("aria-label", label);
    return el;
  }

  render() {
    const P = this.P, { n } = P;
    this.el.dataset.n = n;
    this.el.style.setProperty("--n", n);
    const disp = P.cells.map((c, i) => (P.revealed && this.F.has(i) ? "path" : c.t));
    const frag = document.createDocumentFragment();
    const lab = (text, on) => {
      const d = document.createElement("div");
      d.className = "xd-lab" + (on ? " on" : "");
      d.textContent = text;
      d.setAttribute("aria-hidden", "true");
      return d;
    };
    frag.append(lab("", false));
    for (let c = 0; c < n; c++) frag.append(lab(COLS[c], c === P.idx % n));
    for (let r = 0; r < n; r++) {
      frag.append(lab(String(r + 1), r === Math.floor(P.idx / n)));
      for (let c = 0; c < n; c++) frag.append(this.cellEl(r * n + c, disp));
    }
    this.el.replaceChildren(frag);

    const rows = [];
    if (P.revealed) {
      for (const i of P.order) {
        const st = P.sel.includes(i) ? "ok" : "miss";
        rows.push(
          `<li><button type="button" class="xd-why" data-i="${i}"><span class="xd-chip ${st}">${coord(n, i)}</span>` +
            `<span><span class="xd-st">${st === "ok" ? "Found" : "Missed"}</span>${this.reasonText(i)}</span></button></li>`
        );
      }
      for (const i of P.sel.filter((k) => !this.F.has(k)).sort((a, b) => a - b)) {
        rows.push(
          `<li><button type="button" class="xd-why" data-i="${i}"><span class="xd-chip bad">${coord(n, i)}</span>` +
            `<span><span class="xd-st">Stays open</span>Building here would leave the network in one piece and every stall still touching it.</span></button></li>`
        );
      }
    }
    this.whys.innerHTML = rows.join("");
    this.highlight();
  }

  highlight() {
    const focus = this.hover ?? this.pin;
    const set =
      this.P.revealed && focus != null ? (this.F.has(focus) ? this.protectedBy(focus) : new Set([focus])) : new Set();
    this.el.querySelectorAll(".xd-cell").forEach((el) => el.classList.toggle("hl", set.has(+el.dataset.i)));
    this.whys.querySelectorAll(".xd-why").forEach((el) => el.classList.toggle("on", +el.dataset.i === focus));
  }
}

// ---- markup ------------------------------------------------------------------

const REFERENCE = `
  <section class="xd-rule">
    <h3 class="xd-label">The rule</h3>
    <ol>
      <li>Open plots and paths must stay <b>one connected network</b>.</li>
      <li>Every <b>stall</b> needs at least one path or open plot beside it. Trucks follow the same rule, so they look the same here. Flea markets need nothing.</li>
    </ol>
    <p>Any open plot that would break either rule if it were built on becomes a path straight away. Only side-by-side counts, never diagonals.</p>
  </section>
  <section class="xd-legend">
    <h3 class="xd-label">Key</h3>
    <ul>
      <li><span class="xd-cell stall"><span class="xd-awning"></span></span><span>Stall or truck<small>needs access</small></span></li>
      <li><span class="xd-cell flea"></span><span>Flea market<small>needs nothing</small></span></li>
      <li><span class="xd-cell empty"></span><span>Open plot<small>part of the network</small></span></li>
      <li><span class="xd-cell path"></span><span>Path<small>part of the network</small></span></li>
    </ul>
  </section>`;

const side = (j) => `
  <section class="xd-side" aria-label="Board ${"AB"[j]}">
    <div class="xd-side-label"><span class="xd-letter">${"AB"[j]}</span><p class="xd-cap" data-r="cap-${j}"></p></div>
    <p class="xd-cap2" data-r="note-${j}" hidden></p>
    <div class="xd-wrap"><div class="xd-grid" data-r="exboard-${j}"></div></div>
    <p class="xd-result" data-r="res-${j}" role="status" hidden></p>
    <ul class="xd-whys" data-r="exwhys-${j}"></ul>
  </section>`;

const TEMPLATE = `
  <div class="xd-top">
    <div class="xd-tabs" role="group" aria-label="Mode">
      <button type="button" class="xd-tab" data-mode="drill">Random drill</button>
      <button type="button" class="xd-tab" data-mode="examples">Examples</button>
    </div>
    <dl class="xd-stats" data-r="stats" aria-label="Your record">
      <div><dt>Streak</dt><dd data-r="streak">0</dd></div>
      <div><dt>Best</dt><dd data-r="best">0</dd></div>
      <div><dt>Right</dt><dd data-r="right">0/0</dd></div>
    </dl>
  </div>

  <div class="xd-drill" data-r="drill-view">
    <section class="xd-sheet" aria-label="Market square">
      <p class="xd-prompt" data-r="prompt"></p>
      <p class="xd-hint" data-r="hint"></p>
      <div class="xd-wrap"><div class="xd-grid" data-r="board"></div></div>
    </section>
    <aside class="xd-docket">
      <div>
        <button type="button" class="primary-btn xd-main" data-r="primary">Done</button>
        <p class="xd-tryagain" data-r="tryagain" role="status" hidden>Wrong. Try again.</p>
        <p class="xd-marked" data-r="marked"></p>
      </div>
      <div class="xd-verdict" data-r="verdict" hidden>
        <div class="xd-stamp" data-r="stamp"></div>
        <p class="xd-summary" data-r="summary"></p>
        <ul class="xd-whys" data-r="whys"></ul>
      </div>
      <div class="xd-ref" data-r="drill-ref"></div>
      <section class="xd-size">
        <h3 class="xd-label">Market size</h3>
        <div class="xd-seg" data-r="sizes">
          <button type="button" data-n="6">6×6</button>
          <button type="button" data-n="8">8×8</button>
          <button type="button" data-n="10">10×10</button>
        </div>
        <p>Picking a size deals a fresh board.</p>
      </section>
    </aside>
  </div>

  <div class="xd-examples" data-r="ex-view" hidden>
    <div class="xd-ex-head">
      <div>
        <p class="xd-eyebrow" data-r="ex-count"></p>
        <h3 class="xd-lesson-title" data-r="ex-title"></h3>
        <p class="xd-ex-intro" data-r="ex-intro"></p>
      </div>
      <div class="xd-lesson-nav" data-r="lesson-nav" role="group" aria-label="Pick an example"></div>
    </div>
    <div class="xd-pair">${side(0)}${side(1)}</div>
    <div class="xd-ex-actions">
      <button type="button" class="primary-btn xd-main" data-r="ex-check">Check both</button>
      <button type="button" class="ghost-btn" data-r="ex-retry" hidden>Start this one over</button>
    </div>
    <section class="xd-lesson-text" data-r="ex-lesson" hidden>
      <h3 class="xd-label">Why they differ</h3>
      <p data-r="ex-lesson-text"></p>
    </section>
    <div class="xd-ref xd-ref-wide" data-r="ex-ref"></div>
  </div>

  <div class="xd-reference" data-r="reference">${REFERENCE}</div>`;

// ---- state --------------------------------------------------------------------

let mounted = false;
let mode = store.get("mode", "drill") === "examples" ? "examples" : "drill";
let size = STALLS_FOR[store.get("size", 8)] ? store.get("size", 8) : 8;
let stats = Object.assign({ streak: 0, best: 0, right: 0, played: 0 }, store.get("stats", {}));
let lesson = Math.min(LESSONS.length - 1, Math.max(0, Number(store.get("lesson", 0)) || 0));
const solved = new Set(store.get("solved", []));
let drill = null;
let exViews = [];

const q = (r) => els.gameBoard.querySelector(`[data-r="${r}"]`);

// ---- random drill --------------------------------------------------------------

function renderPrompt() {
  const P = drill.P;
  q("prompt").innerHTML = `A <b>${tileWord(P.tile.t)}</b> is built on ${drill.C(P.idx)}.`;
  q("hint").textContent = P.revealed
    ? drill.F.size
      ? "The shaded squares are the new paths. Tap one to see why."
      : "Nothing changed on this board."
    : "Which plots get expropriated? Tap them, then press Done.";
}

function renderDocket(justRevealed = false) {
  const P = drill.P, F = drill.F;
  q("primary").textContent = P.revealed ? "Next puzzle" : "Done";
  q("tryagain").hidden = P.revealed || P.tries === 0;
  const marked = q("marked");
  marked.hidden = P.revealed;
  marked.innerHTML = P.sel.length
    ? `Marked: ${list([...P.sel].sort((a, b) => a - b).map((i) => drill.C(i)))}.`
    : "Nothing marked. Pressing Done means no plot changes.";

  q("verdict").hidden = !P.revealed;
  if (!P.revealed) return;
  const forced = P.order;
  const stamp = q("stamp");
  stamp.className = "xd-stamp " + (P.correct ? "ok" : "bad") + (justRevealed ? " go" : "");
  stamp.style.setProperty("--d", `${forced.length * 70 + 120}ms`);
  stamp.textContent = P.correct ? "Correct" : "Answer";

  const paved =
    forced.length === 0
      ? "Nothing is expropriated."
      : forced.length === 1
        ? "One plot becomes a path."
        : `${forced.length} plots become paths.`;
  let summary = P.correct
    ? P.tries > 1
      ? `Right on the second try. ${paved}`
      : paved
    : `Two misses, so here is the answer. ${paved}`;
  if (P.correct && forced.length === 0) summary += " The network stays in one piece and every stall still touches it.";
  if (forced.length || P.sel.some((i) => !F.has(i))) summary += " Tap a plot or a line below to see why.";
  q("summary").textContent = summary;
}

function renderStats() {
  q("streak").textContent = stats.streak;
  q("best").textContent = stats.best;
  q("right").textContent = `${stats.right}/${stats.played}`;
  q("sizes")
    .querySelectorAll("button")
    .forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.n === drill.P.n)));
}

function renderDrill(justRevealed = false) {
  renderPrompt();
  renderDocket(justRevealed);
  renderStats();
}

function newPuzzle() {
  drill.load(generate(size) || generate(size));
  renderDrill();
}

// Solved on either try counts as right; only a reveal after two misses breaks the streak.
function drillDone() {
  const result = drill.check();
  if (result === "wrong") {
    renderDocket();
    return;
  }
  stats.played++;
  if (result === "right") {
    stats.right++;
    stats.streak++;
    stats.best = Math.max(stats.best, stats.streak);
  } else {
    stats.streak = 0;
  }
  store.set("stats", stats);
  renderDrill(true);
}

// ---- examples -------------------------------------------------------------------

function loadLesson(k) {
  lesson = k;
  store.set("lesson", k);
  LESSONS[k].boards.forEach((b, j) => {
    const P = parseBoard(b.rows, b.tile);
    exViews[j].load(P, (b.diff || []).map((name) => indexOf(P.n, name)));
  });
  renderLesson();
}

function renderLesson() {
  const L = LESSONS[lesson];
  const done = exViews.every((v) => v.P.revealed);
  q("ex-count").textContent = `Example ${lesson + 1} of ${LESSONS.length}`;
  q("ex-title").textContent = L.title;
  q("ex-intro").textContent = L.intro;
  L.boards.forEach((b, j) => {
    const v = exViews[j], P = v.P;
    q(`cap-${j}`).innerHTML = `A <b>${tileWord(b.tile)}</b> is built on ${v.C(P.idx)}.`;
    const note = q(`note-${j}`);
    note.hidden = !b.note;
    note.innerHTML = b.note
      ? coordSpans(b.note) + (b.diff ? ' It has the dashed ring<span class="xd-ring-key" aria-hidden="true"></span>.' : "")
      : "";
    const res = q(`res-${j}`);
    res.className = "xd-result";
    if (P.revealed) {
      const f = P.order.map((i) => v.C(i));
      const text = f.length ? `${list(f)} ${f.length === 1 ? "becomes a path" : "become paths"}.` : "Nothing changes.";
      res.innerHTML = `<span class="xd-pill ${P.correct ? "ok" : "bad"}">${P.correct ? "Right" : "Answer"}</span>${text}`;
      res.hidden = false;
    } else if (P.tries > 0) {
      res.classList.add("wrongtry");
      res.textContent = "Wrong. Try again.";
      res.hidden = false;
    } else {
      res.hidden = true;
    }
  });
  const anyRetry = exViews.some((v) => !v.P.revealed && v.P.tries > 0);
  q("ex-check").textContent = done
    ? lesson === LESSONS.length - 1
      ? "Back to example 1"
      : "Next example"
    : anyRetry
      ? "Check again"
      : "Check both";
  q("ex-retry").hidden = !exViews.some((v) => v.P.tries > 0);
  q("ex-lesson").hidden = !done;
  q("ex-lesson-text").innerHTML = coordSpans(L.explain);
  q("lesson-nav")
    .querySelectorAll("button")
    .forEach((b) => {
      b.setAttribute("aria-current", String(+b.dataset.k === lesson));
      b.classList.toggle("solved", solved.has(+b.dataset.k));
    });
}

// Each board gets its own two tries, so a right A is shown while B is still open.
function checkLesson() {
  if (exViews.every((v) => v.P.revealed)) {
    loadLesson((lesson + 1) % LESSONS.length);
    return;
  }
  const results = exViews.map((v) => v.check());
  if (results.every((r) => r === "right")) {
    solved.add(lesson);
    store.set("solved", [...solved]);
  }
  renderLesson();
}

// ---- mounting -------------------------------------------------------------------

function setMode(m) {
  mode = m;
  store.set("mode", m);
  q("drill-view").hidden = m !== "drill";
  q("ex-view").hidden = m !== "examples";
  q("stats").hidden = m !== "drill";
  els.gameBoard
    .querySelectorAll(".xd-tab")
    .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
  q(m === "examples" ? "ex-ref" : "drill-ref").append(q("reference"));
}

function mount() {
  els.gameBoard.classList.add("xd-board");
  els.gameBoard.removeAttribute("role"); // tabs and buttons, not a grid; resetUi puts it back
  els.gameBoard.innerHTML = TEMPLATE;
  mounted = true;

  drill = new BoardView(q("board"), q("whys"), () => renderDocket());
  exViews = [0, 1].map((j) => new BoardView(q(`exboard-${j}`), q(`exwhys-${j}`)));
  q("lesson-nav").innerHTML = LESSONS.map(
    (L, k) => `<button type="button" data-k="${k}" aria-label="Example ${k + 1}: ${L.title}" title="${L.title}">${k + 1}</button>`
  ).join("");

  els.gameBoard.querySelector(".xd-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".xd-tab");
    if (b) setMode(b.dataset.mode);
  });
  q("primary").addEventListener("click", () => (drill.P.revealed ? newPuzzle() : drillDone()));
  q("sizes").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-n]");
    if (!b) return;
    size = +b.dataset.n;
    store.set("size", size);
    newPuzzle();
  });
  q("ex-check").addEventListener("click", checkLesson);
  q("ex-retry").addEventListener("click", () => loadLesson(lesson));
  q("lesson-nav").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-k]");
    if (b) loadLesson(+b.dataset.k);
  });

  newPuzzle();
  loadLesson(lesson);
  setMode(mode);
}

// Enter on an unfocused page presses whichever main button is showing.
document.addEventListener("keydown", (e) => {
  if (!mounted || app.currentGame?.id !== "expropriation") return;
  if (e.key !== "Enter" || (e.target !== document.body && e.target !== document.documentElement)) return;
  e.preventDefault();
  q(mode === "examples" ? "ex-check" : "primary")?.click();
});

export const expropriation = {
  id: "expropriation",
  name: "Expropriation Drill",
  // A puzzle trainer: there is no one to queue for.
  soloOnly: true,

  handleState(payload, resetGameUi) {
    if (!payload.expropriation) return false;
    resetGameUi();
    els.hand.innerHTML = "";
    mount();
    return true;
  },

  clearState() {},

  resetUi() {
    if (els.gameBoard.classList.contains("xd-board")) els.gameBoard.setAttribute("role", "grid");
    mounted = false;
    els.gameBoard.classList.remove("xd-board");
  },

  onExit() {
    mounted = false;
  }
};
