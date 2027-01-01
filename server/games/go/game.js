// Go (9x9, area scoring, komi 7.5): the socket layer. Rules live in
// ./rules.js, the bots in ./engine.js (the Go app's own C engine, run in
// a player's browser).
//
// Two seats, online, hot-seat (Solo with no bot: one socket drives both
// seats) or against a bot, which is always seat 1. Seat 0 plays Black in the
// first game and the colours swap with every "Play again".
//
// How a game ends, as in the app:
// - Two passes in a row: the bot marks dead stones and counts. Accept the
//   count to end the game, or play on to show which stones live (the next
//   move is yours; pass again when done and it's counted again). Online,
//   both players have to accept.
// - Resigning. Bots from level 2 up resign a game no move wins.
// Against a bot or hot-seat, moves can be taken back.
import { GameState, PASS, BLACK, parseCode, scoreArea } from "../../../public/games/go/rules.js";
import {
  BOT_LEVELS,
  BrowserEngine,
  TERRITORY_PLAYOUTS,
  GOLDEN,
  decide,
  estimate,
  fallbackMove,
  ownership,
  randomSeed,
  seedForBoard,
  wrap64
} from "./engine.js";

const GAME_ID = "go";
export const GO_BOT_ID = "go-bot";
const BOT_SEAT = 1;
const BOT_DEFAULT_LEVEL = 0;
// The shortest time a bot's turn appears to take, so the easy levels that
// answer at once don't feel broken.
const BOT_MIN_MS = 450;
const COUNT_MIN_MS = 300;

function newGame(blackSeat) {
  return {
    state: new GameState(),
    start: null, // { cells, toMove } when the game was set up from a code
    blackSeat,
    phase: "playing", // "playing" | "counting" | "over"
    score: null, // the count, while counting and after a counted game
    result: null, // { winnerSeat (0, 1 or null for a tie), reason: "count" | "resign" }
    playingOn: false,
    accepted: [false, false],
    undo: [], // earlier positions, latest last (bot and hot-seat games)
    thinking: false
  };
}

const seatOfColour = (g, colour) => (colour === BLACK ? g.blackSeat : 1 - g.blackSeat);

function scoreView(score) {
  if (!score) return null;
  return {
    dead: score.dead,
    owner: score.owner,
    stones: score.stones,
    territory: score.territory,
    total: score.total,
    margin: score.margin,
    winner: score.winner
  };
}

// Why each empty point that can't be played can't be ("ko", "suicide",
// "superko"), for the client's notes and ghost stone.
function illegalNotes(state) {
  const notes = {};
  if (state.isOver) return notes;
  for (let p = 0; p < state.pointCount; p += 1) {
    if (state.cells[p] !== 0) continue;
    const why = state.legality(p);
    if (why !== "legal") notes[p] = why;
  }
  return notes;
}

function view(room) {
  const g = room.go;
  const s = g.state;
  return {
    size: s.size,
    komi: s.komi,
    cells: s.cells,
    toMove: s.toMove,
    ko: s.ko,
    prisoners: s.prisoners,
    moveCount: s.moveCount,
    // The whole game: for the review, and to put it back after a lost connection.
    start: g.start,
    moves: s.moves,
    lastMove: s.lastMove,
    blackSeat: g.blackSeat,
    phase: g.phase,
    counting: g.phase === "counting" && !g.score,
    score: scoreView(g.score),
    result: g.result,
    playingOn: g.playingOn,
    accepted: g.accepted,
    canUndo: (room.isBot || room.players[0] === room.players[1]) && g.undo.length > 0,
    illegal: g.phase === "playing" ? illegalNotes(s) : {},
    vsBot: !!room.isBot,
    botLevel: room.isBot ? room.botLevel : null,
    thinking: g.thinking
  };
}

export function createGoGame({ io, rooms }) {
  const isSolo = (room) => !room.isBot && room.players[0] === room.players[1];
  // Bots think, and games are counted, in the first player's browser.
  const engineOf = (room, options) => new BrowserEngine(io.sockets.sockets.get(room.players[0]), options);
  const canTakeBack = (room) => room.isBot || isSolo(room);

  function syncTurn(room) {
    const g = room.go;
    if (g.phase === "playing") room.turn = room.players[seatOfColour(g, g.state.toMove)];
    else if (g.phase === "counting") room.turn = room.isBot ? room.players[0] : null;
    else room.turn = null;
  }

  function emitState(roomId, room) {
    io.to(roomId).emit("state_update", { go: view(room), turn: room.turn });
  }

  // Anything in flight (a bot search, a count) no longer matches the room.
  function invalidate(room) {
    room.goSeq = (room.goSeq || 0) + 1;
  }

  function after(roomId, room) {
    syncTurn(room);
    emitState(roomId, room);
    if (room.turn) io.to(roomId).emit("turn_update", { turn: room.turn });
    maybeRunBot(roomId, room);
  }

  const live = (roomId, room, seq) => rooms.get(roomId) === room && room.goSeq === seq;

  function finish(room, winnerSeat, reason) {
    const g = room.go;
    g.phase = "over";
    g.thinking = false;
    g.result = { winnerSeat, reason };
  }

  // Two passes: mark dead stones and count.
  function beginCounting(roomId, room) {
    const g = room.go;
    g.phase = "counting";
    g.score = null;
    g.accepted = [false, false];
    g.thinking = false;
    invalidate(room);
    const seq = room.goSeq;
    const state = g.state.clone();
    const started = Date.now();
    estimate(engineOf(room, { analysis: true }), state)
      .catch((err) => {
        console.error("go count failed, counting with every stone alive:", err.message);
        return scoreArea(state.cells, state.size, state.komi);
      })
      .then((score) => {
        const wait = Math.max(0, COUNT_MIN_MS - (Date.now() - started));
        setTimeout(() => {
          if (!live(roomId, room, seq) || g.phase !== "counting") return;
          g.score = score;
          emitState(roomId, room);
        }, wait);
      });
  }

  // Plays a move for the side to move; two passes start the count.
  function play(roomId, room, move) {
    const g = room.go;
    const mover = g.state.toMove;
    const snapshot = g.state.clone();
    if (!g.state.play(move)) return false;
    invalidate(room);
    const humanMove = !room.isBot || seatOfColour(g, mover) !== BOT_SEAT;
    if (humanMove) {
      if (canTakeBack(room)) g.undo.push(snapshot);
      g.playingOn = false;
    }
    if (g.state.isOver) beginCounting(roomId, room);
    after(roomId, room);
    return true;
  }

  function maybeRunBot(roomId, room) {
    const g = room.go;
    if (!room.isBot || g.phase !== "playing" || g.state.isOver) return;
    if (seatOfColour(g, g.state.toMove) !== BOT_SEAT) return;
    if (g.thinking) return;
    g.thinking = true;
    const seq = room.goSeq;
    const state = g.state.clone();
    const level = BOT_LEVELS[room.botLevel] ?? BOT_LEVELS[BOT_DEFAULT_LEVEL];
    room.goSeed = wrap64((room.goSeed ?? randomSeed()) + GOLDEN);
    const seed = room.goSeed;
    const started = Date.now();
    decide(engineOf(room), state, level, seed)
      .catch((err) => {
        console.error("go bot failed, playing a fallback move:", err.message);
        return { move: fallbackMove(state) };
      })
      .then((action) => {
        const wait = Math.max(0, BOT_MIN_MS - (Date.now() - started));
        setTimeout(() => {
          if (!live(roomId, room, seq) || g.phase !== "playing") return;
          g.thinking = false;
          if (action.resign) {
            finish(room, 1 - BOT_SEAT, "resign");
            invalidate(room);
            after(roomId, room);
          } else if (!play(roomId, room, action.move)) {
            // Can't happen (the move was checked); never stall the game.
            play(roomId, room, PASS);
          }
        }, wait);
      });
  }

  // The room, if this socket is in it and it's a Go room.
  function goRoom(socket, roomId) {
    const room = rooms.get(roomId);
    if (!room || room.gameId !== GAME_ID || !room.go || !room.players.includes(socket.id)) return null;
    return room;
  }

  // Which seat a socket speaks for: the side to move in hot-seat.
  function seatOf(socket, room) {
    if (isSolo(room)) return seatOfColour(room.go, room.go.state.toMove);
    return room.players.indexOf(socket.id);
  }

  return {
    id: GAME_ID,

    createRoomState() {
      return { go: newGame(0), goSeq: 0 };
    },

    onRoomCreated(roomId, room) {
      syncTurn(room);
    },

    emitState,

    bot: {
      id: GO_BOT_ID,
      normalizeLevel(level) {
        return BOT_LEVELS[level] ? level : BOT_DEFAULT_LEVEL;
      },
      onRoomCreated(roomId, room) {
        maybeRunBot(roomId, room);
      }
    },

    registerHandlers(socket) {
      socket.on("go_play", ({ roomId, point } = {}) => {
        const room = goRoom(socket, roomId);
        if (!room || room.go.phase !== "playing" || room.turn !== socket.id) return;
        if (!Number.isInteger(point) || point < 0) return;
        play(roomId, room, point);
      });

      socket.on("go_pass", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        if (!room || room.go.phase !== "playing" || room.turn !== socket.id) return;
        play(roomId, room, PASS);
      });

      socket.on("go_resign", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        const g = room?.go;
        if (!g || g.phase === "over") return;
        if (canTakeBack(room)) g.undo.push(g.state.clone());
        const seat = room.isBot ? 0 : seatOf(socket, room);
        finish(room, 1 - seat, "resign");
        invalidate(room);
        after(roomId, room);
      });

      socket.on("go_accept", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        const g = room?.go;
        if (!g || g.phase !== "counting" || !g.score) return;
        if (room.isBot || isSolo(room)) g.accepted = [true, true];
        else g.accepted[room.players.indexOf(socket.id)] = true;
        if (g.accepted[0] && g.accepted[1]) {
          const w = g.score.winner;
          finish(room, w ? seatOfColour(g, w) : null, "count");
          invalidate(room);
          after(roomId, room);
        } else {
          emitState(roomId, room);
        }
      });

      // Doesn't accept the count: play on. Against the bot, if it's the
      // bot's turn it passes again, so the next move is yours.
      socket.on("go_play_on", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        const g = room?.go;
        if (!g || g.phase !== "counting") return;
        invalidate(room);
        g.state.resume();
        if (room.isBot && seatOfColour(g, g.state.toMove) === BOT_SEAT) g.state.play(PASS);
        g.score = null;
        g.accepted = [false, false];
        g.playingOn = true;
        g.phase = "playing";
        after(roomId, room);
      });

      // Back to your previous turn: your last move and the bot's reply (in
      // hot-seat, the last move). Works mid-search, while counting and after
      // the game.
      socket.on("go_undo", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        const g = room?.go;
        if (!g || !canTakeBack(room) || !g.undo.length) return;
        invalidate(room);
        g.state = g.undo.pop();
        g.phase = "playing";
        g.score = null;
        g.result = null;
        g.accepted = [false, false];
        g.playingOn = false;
        g.thinking = false;
        after(roomId, room);
      });

      socket.on("go_restart", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        if (!room) return;
        invalidate(room);
        room.go = newGame(1 - room.go.blackSeat);
        after(roomId, room);
      });

      // Sets up a position from a code (see rules.js), then any moves played
      // from it. Not in online games.
      socket.on("go_load", ({ roomId, code, moves } = {}) => {
        const room = goRoom(socket, roomId);
        if (!room || !canTakeBack(room)) return;
        const p = parseCode(code);
        if (p.error) return;
        invalidate(room);
        const g = newGame(room.isBot && p.you !== BLACK ? BOT_SEAT : 0);
        g.start = { cells: p.cells, toMove: p.toMove };
        g.state = GameState.fromBoard(p.cells, p.toMove);
        for (const m of Array.isArray(moves) ? moves.slice(0, 1000) : []) {
          if (g.state.isOver) g.state.resume();
          const before = g.state.clone();
          if (!g.state.play(m)) break;
          if (!room.isBot || seatOfColour(g, before.toMove) !== BOT_SEAT) g.undo.push(before);
        }
        room.go = g;
        if (g.state.isOver) beginCounting(roomId, room);
        after(roomId, room);
      });

      // Who owns what, as the bot sees it: sent to the asker only.
      socket.on("go_territory", ({ roomId } = {}) => {
        const room = goRoom(socket, roomId);
        if (!room) return;
        const state = room.go.state.clone();
        ownership(new BrowserEngine(socket, { analysis: true }), state, TERRITORY_PLAYOUTS, seedForBoard(state.cells))
          .then((own) => socket.emit("go_territory", { roomId, moveCount: state.moveCount, cells: state.cells.join(""), ownership: own }))
          .catch((err) => console.error("go territory failed:", err.message));
      });
    }
  };
}
