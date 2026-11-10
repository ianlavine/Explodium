// Expropriation Drill: the hand-drawn example pairs. Each pair is one board in
// two versions that differ in exactly one way (`diff` lists the squares, which
// get a dashed ring on board B). `expect` is the answer the explanation
// describes; tools/expropriation/check.mjs proves every board starts settled
// and that the engine agrees with `expect`, so run it after editing one.
//
// Rows: "." open plot, "#" path, "S" stall, "F" flea market, "*" where the new
// tile goes (always an open plot before it lands).
export const LESSONS = [
  {
    title: "A second way round",
    intro: "The plot that gets paved can be far from the new tile.",
    boards: [
      { tile: "flea", rows: ["..*...", "..S.F.", "..F...", "#.S...", "..F.S.", ".#.#.."], expect: ["C6"] },
      {
        tile: "flea",
        rows: ["..*...", "..S.F.", "......", "#.S...", "..F.S.", ".#.#.."],
        expect: [],
        note: "Same board, except C3 is open.",
        diff: ["C3"]
      }
    ],
    explain:
      "The tiles down column C split the square into two halves. In A the halves meet only at C1 and C6, so building on C1 leaves C6 as the last link, and C6 is paved five rows away from the new tile. In B, C3 is open too, so the halves still meet in two places and nothing is forced."
  },
  {
    title: "Flea market or stall",
    intro: "The tile next door decides it.",
    boards: [
      { tile: "flea", rows: ["F.....", "*.F.S.", "....F.", ".F....", "...S.#", "#....."], expect: [] },
      {
        tile: "flea",
        rows: ["S.....", "*.F.S.", "....F.", ".F....", "...S.#", "#....."],
        expect: ["B1"],
        note: "Same board, except A1 is a stall, not a flea market.",
        diff: ["A1"]
      }
    ],
    explain:
      "A corner tile has only two sides, and building on A2 takes one of them. The flea market on A1 in A needs nothing, so nothing happens. The stall on A1 in B is left with only B1, so B1 is paved. Swapping the NEW tile would not change anything: a flea market and a stall on the same plot always force the same plots. On a settled board every open plot already touches a path or two open squares, so a new stall always has access. The difference shows up later, when its neighbors get built on."
  },
  {
    title: "Corners don’t count",
    intro: "Squares that touch only at a corner are not connected.",
    boards: [
      { tile: "flea", rows: ["..*...", "..S.F.", "..F..#", "......", "...S..", "..#.#."], expect: [] },
      {
        tile: "flea",
        rows: ["..*...", "..S.F.", "..F..#", "...F..", "...S..", "..#.#."],
        expect: ["D6"],
        note: "Same board, except D4 is a flea market.",
        diff: ["D4"]
      }
    ],
    explain:
      "In A, D4 is open, so the two halves meet through C4 and D4 as well as at D6. Losing C1 still leaves two links. In B, D4 is a flea market, so C4 and D3 touch only at a corner. A corner is not a link, so D6 is the last real one and it is paved."
  },
  {
    title: "A path already counts",
    intro: "A stall that touches a path needs nothing more.",
    boards: [
      { tile: "flea", rows: ["...#..", "..FSF.", "...*..", ".S....", "....F.", "#....."], expect: [] },
      {
        tile: "flea",
        rows: ["......", "..FSF.", "...*..", ".S....", "....F.", "#....."],
        expect: ["D1"],
        note: "Same board, except D1 is an open plot, not a path.",
        diff: ["D1"]
      }
    ],
    explain:
      "The flea market on D3 takes one of the stall’s two open sides. In A its other side, D1, is already a path, so the stall is fine. In B, D1 is an open plot and the last one beside the stall, so it is paved. After that, B looks exactly like A."
  },
  {
    title: "Dead ends",
    intro: "A lane one plot wide gets paved all the way in, but not at its tip.",
    boards: [
      { tile: "flea", rows: ["....#.", "*FSF..", "......", ".F..S.", "...F..", "..#..."], expect: ["B1", "C1", "D1"] },
      {
        tile: "flea",
        rows: ["......", "*FSF..", "......", ".F..S.", "...F..", "..#..."],
        expect: ["B1", "C1", "D1", "E1"],
        note: "Same board, except E1 is an open plot, not a path.",
        diff: ["E1"]
      }
    ],
    explain:
      "Building on A2 closes the left end of the top lane, so A1 to D1 become a dead end. Every plot on the only way in is paved: B1, C1 and D1. A1 stays open in both, because building there cuts nothing off. In B, E1 is open as well, and it is also the only way into the lane, so it is paved too. The paving stops where the network is two plots wide again."
  }
];
