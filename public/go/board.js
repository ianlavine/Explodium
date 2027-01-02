// The board, drawn as in the iPhone app's BoardView: wood, grid, star points
// and stones, with the last move ringed. In units of 100 to a cell.
import { BLACK, starPoints } from "../games/go/rules.js";

const SVG = "http://www.w3.org/2000/svg";
const INK = { 1: "#111214", 2: "#f4f2ec" }; // small marks for each side

export const stone = (colour) =>
  `<circle cx="1.2" cy="2.9" r="51" fill="url(#shade)"/><circle r="46.8" fill="url(#stone${colour})" stroke="#000" stroke-opacity="${colour === BLACK ? 0.5 : 0.18}" stroke-width="1.4"/>`;

// A stone on its own, for the player cards.
export const stoneIcon = (colour, size) =>
  `<svg class="stone-icon" width="${size}" height="${size}" viewBox="-48 -48 96 96" overflow="visible">${stone(colour)}</svg>`;

export class BoardView {
  // `cell` is a cell's rough size on screen, for lines that have a least
  // width. `onTap` and `onHover` make it playable.
  constructor({ size = 9, cell = 41, onTap, onHover } = {}) {
    this.size = size;
    this.px = 100 / cell; // one pixel
    const full = size * 100;
    this.el = document.createElement("div");
    this.el.className = "board";
    this.el.innerHTML = `<svg viewBox="0 0 ${full} ${full}" role="img">
      <rect width="${full}" height="${full}" fill="url(#wood)"/>
      <g>${this.grid()}</g><g class="area"></g><g class="cross"></g><g class="stones"></g><g class="marks"></g></svg>`;
    this.svg = this.el.firstElementChild;
    for (const name of ["area", "cross", "stones", "marks"]) this[name] = this.svg.querySelector(`.${name}`);
    this.onBoard = new Map(); // "point:colour" -> element
    if (onTap) this.listen(onTap, onHover);
  }

  at(p) {
    return [(p % this.size) * 100 + 50, Math.floor(p / this.size) * 100 + 50];
  }

  grid() {
    const { size, px } = this;
    const hi = size * 100 - 50;
    let d = "";
    for (let i = 0; i < size; i += 1) d += `M50 ${i * 100 + 50}H${hi}M${i * 100 + 50} 50V${hi}`;
    const dots = starPoints(size).map((p) => {
      const [x, y] = this.at(p);
      return `<circle cx="${x}" cy="${y}" r="${Math.max(2.5 * px, 8.5)}" fill="#3b2a12"/>`;
    });
    return `<path d="${d}" stroke="#3b2a12" stroke-opacity=".85" stroke-width="${Math.max(px, 2.5)}"/>
      <rect x="50" y="50" width="${hi - 50}" height="${hi - 50}" fill="none" stroke="#3b2a12" stroke-width="${Math.max(1.5 * px, 3.85)}"/>${dots.join("")}`;
  }

  // dead: a Set; owner: who each point counts for; territory: +1 Black's ...
  // -1 White's; marks: [{ p, kind, colour }].
  draw({ cells, last = null, ghost = null, ghostColour, dead = new Set(), owner, territory, marks = [] }) {
    const { px } = this;
    this.drawStones(cells, dead, ghost, ghostColour);

    const squares = [];
    const square = (p, s, w) => {
      const [x, y] = this.at(p);
      squares.push(`<rect x="${x - w / 2}" y="${y - w / 2}" width="${w}" height="${w}" rx="${w * 0.15}" fill="${INK[s]}" fill-opacity=".9"${s === BLACK ? "" : ` stroke="#000" stroke-opacity=".25" stroke-width="${px / 2}"`}/>`);
    };
    if (owner) owner.forEach((s, p) => s && (!cells[p] || dead.has(p)) && square(p, s, 34));
    else if (territory) {
      territory.forEach((v, p) => {
        const s = v > 0 ? 1 : 2;
        if (Math.abs(v) > 0.3 && cells[p] !== s) square(p, s, 16 + 24 * Math.abs(v));
      });
    }
    this.area.innerHTML = squares.join("");

    if (ghost === null) this.cross.innerHTML = "";
    else {
      const [x, y] = this.at(ghost);
      const hi = this.size * 100 - 50;
      this.cross.innerHTML = `<path d="M50 ${y}H${hi}M${x} 50V${hi}" stroke="#fff" stroke-opacity=".55" stroke-width="${Math.max(2 * px, 7.1)}"/>`;
    }

    const out = [];
    const ring = (p, r, colour, width, more = "") => {
      const [x, y] = this.at(p);
      out.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${colour}" stroke-width="${width}" ${more}/>`);
    };
    if (last !== null && last >= 0 && cells[last]) {
      ring(last, 20, cells[last] === BLACK ? "#ffffffe6" : "#000000bf", Math.max(1.5 * px, 5));
    }
    for (const p of dead) {
      const [x, y] = this.at(p);
      out.push(`<path d="M${x - 17} ${y - 17}l34 34m0 -34l-34 34" stroke="var(--loss)" stroke-width="${Math.max(2 * px, 7.1)}" stroke-linecap="round"/>`);
    }
    for (const { p, kind, colour } of marks) {
      const [x, y] = this.at(p);
      const faint = (r, o) => out.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${INK[colour]}" fill-opacity="${o}"/>`);
      if (kind === "liberty") ring(p, 16, "var(--loss)", Math.max(2 * px, 6.25));
      if (kind === "ring") ring(p, 22, colour, Math.max(2.5 * px, 10));
      if (kind === "better") {
        faint(44, 0.45);
        ring(p, 44, "var(--win)", Math.max(2 * px, 7.1));
      }
      if (kind === "target") {
        faint(47, 0.5);
        ring(p, 47, "var(--loss)", 2 * px, `stroke-dasharray="${4 * px} ${3 * px}"`);
      }
    }
    this.marks.innerHTML = out.join("");
    const count = (s) => cells.filter((c) => c === s).length;
    this.svg.setAttribute("aria-label", `Board, ${count(1)} black stones and ${count(2)} white stones`);
  }

  // Stones that appear or go do so with a short animation.
  drawStones(cells, dead, ghost, ghostColour) {
    const want = new Set();
    cells.forEach((c, p) => {
      if (!c) return;
      const key = `${p}:${c}`;
      want.add(key);
      let el = this.onBoard.get(key);
      if (!el) {
        el = this.place(p, c);
        if (this.drawn) el.firstElementChild.classList.add("in");
        this.onBoard.set(key, el);
      }
      el.setAttribute("opacity", dead.has(p) ? 0.45 : 1);
    });
    for (const [key, el] of this.onBoard) {
      if (want.has(key)) continue;
      this.onBoard.delete(key);
      el.firstElementChild.classList.add("out");
      setTimeout(() => el.remove(), 200);
    }
    this.ghost?.remove();
    this.ghost = null;
    if (ghost !== null && !cells[ghost]) {
      this.ghost = this.place(ghost, ghostColour);
      this.ghost.setAttribute("opacity", 0.55);
    }
    this.drawn = true;
  }
  place(p, colour) {
    const el = document.createElementNS(SVG, "g");
    const [x, y] = this.at(p);
    el.setAttribute("transform", `translate(${x} ${y})`);
    el.innerHTML = `<g>${stone(colour)}</g>`;
    this.stones.append(el);
    return el;
  }

  // For a new game: no animations from the old one.
  reset() {
    this.stones.innerHTML = "";
    this.onBoard.clear();
    this.drawn = false;
  }

  // A tap picks the point, or plays it if it holds the faint stone. A drag
  // only moves the faint stone; lifting on a point that can't be played says
  // why.
  listen(onTap, onHover) {
    let start = null;
    let moved = false;
    let hovered = null;
    const point = (e) => {
      const box = this.svg.getBoundingClientRect();
      const c = Math.floor(((e.clientX - box.left) / box.width) * this.size);
      const r = Math.floor(((e.clientY - box.top) / box.height) * this.size);
      return r >= 0 && c >= 0 && r < this.size && c < this.size ? r * this.size + c : null;
    };
    this.el.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary) return;
      this.el.setPointerCapture(e.pointerId);
      start = point(e);
      moved = false;
      hovered = null;
    });
    this.el.addEventListener("pointermove", (e) => {
      if (start === null || !e.isPrimary) return;
      const p = point(e);
      if (p !== start) moved = true;
      if (moved && p !== null && p !== hovered) onHover((hovered = p));
    });
    this.el.addEventListener("pointerup", (e) => {
      if (start === null || !e.isPrimary) return;
      const p = point(e);
      start = null;
      if (p !== null) onTap(p, moved);
    });
    this.el.addEventListener("pointercancel", () => (start = null));
  }
}

// A small board from rows of text, for the rules: X black, O white, L a
// liberty, B / W where to play.
export function diagram(rows) {
  const size = rows.length;
  const text = rows.join("");
  const view = new BoardView({ size, cell: 104 / size });
  const marks = [];
  [...text].forEach((ch, p) => {
    if (ch === "L") marks.push({ p, kind: "liberty" });
    if (ch === "B" || ch === "W") marks.push({ p, kind: "target", colour: ch === "B" ? 1 : 2 });
  });
  view.draw({ cells: [...text].map((ch) => (ch === "X" ? 1 : ch === "O" ? 2 : 0)), marks });
  return view.el;
}
