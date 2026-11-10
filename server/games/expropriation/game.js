// Expropriation Drill: the socket layer, such as it is.
//
// The drill is a solo puzzle trainer that runs entirely in the browser
// (public/games/expropriation/): it deals its own boards, checks answers and
// explains them. The room only exists so the lobby can open the game screen,
// so this sends one state and listens for nothing.
export function createExpropriationGame({ io }) {
  function emitState(roomId, room) {
    io.to(roomId).emit("state_update", { expropriation: room.expropriation, turn: room.turn });
  }

  return {
    id: "expropriation",

    createRoomState() {
      return { expropriation: { ready: true } };
    },

    emitState,

    registerHandlers() {}
  };
}
