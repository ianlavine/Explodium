#ifndef GO_ENGINE_H
#define GO_ENGINE_H

// The Go engine: Monte Carlo tree search with RAVE, priors and a playout
// policy with capture / atari-escape heuristics and 3x3 shape patterns.
//
// Points are numbered r * n + c (row 0 at the top). Positions come in as n*n
// cells: 0 empty, 1 black, 2 white. Everything here is reentrant: no globals
// except a pattern table built once, so searches may run on any thread.

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// The largest board the engine handles.
#define GO_MAX_SIZE 19
/// Not a point: a pass.
#define GO_PASS (-1)

typedef struct {
    int n;
    /// n*n cells: 0 empty, 1 black, 2 white. Every chain has a liberty.
    const int8_t *cells;
    /// 1 black, 2 white.
    int to_move;
    /// The point the side to move may not play this turn (simple ko), or -1.
    int ko;
    /// The last two moves (r*n+c), or -1 for a pass or none. The
    /// heuristics look around them.
    int last, last2;
    /// Added to White's area.
    double komi;
    /// Optional n*n flags: points the caller forbids at the root, for
    /// positional superko. May be NULL.
    const uint8_t *forbidden;
} GoPosition;

typedef struct {
    /// Total playouts, shared between the threads.
    int playouts;
    /// Independent trees searched in parallel and merged at the root. >= 1.
    int threads;
    uint64_t seed;
    /// Consider passing. The engine passes only when the best move is in an
    /// area already settled and passing scores as well as playing.
    int allow_pass;
} GoSearchSettings;

typedef struct {
    /// r * n + c, or GO_PASS.
    int move;
    /// The chosen move's win rate for the side to move (0...1).
    float winrate;
    /// The best win rate of any move with real visits (for resigning).
    float best_winrate;
    int playouts;
    /// Visits of the chosen move, over all threads.
    int visits;
    /// The chosen move's mean final score for the side to move, in points
    /// (komi included): how far ahead the playouts through it finish.
    float score_lead;
    /// Per point, +1 always Black's at the end of a playout ... -1 always White's.
    float ownership[GO_MAX_SIZE * GO_MAX_SIZE];
} GoSearchResult;

/// Searches the position and picks a move. With no legal move that doesn't
/// fill one of its own eyes, the answer is a pass.
void go_search(const GoPosition *pos, const GoSearchSettings *settings, GoSearchResult *out);

/// One move from the playout policy alone: captures and escapes near the last
/// move, then shape, then a random move that doesn't fill an own eye. No
/// search.
int go_policy_move(const GoPosition *pos, uint64_t seed);

/// Plays `playouts` playouts from the position and writes, for each point,
/// how often it ended Black's (+1) or White's (-1).
void go_ownership(const GoPosition *pos, int playouts, uint64_t seed, float *ownership);

// MARK: - Test hooks: the engine's own board, so the tests can check its
// rules against the Swift rules move by move.

typedef struct GoBoard GoBoard;
GoBoard *go_board_new(const GoPosition *pos);
void go_board_free(GoBoard *board);
/// Legal under simple ko (the engine never sees the game history).
int go_board_is_legal(const GoBoard *board, int move);
/// Plays a legal move for the side to move. Returns stones captured, or -1 if
/// the move was illegal (and nothing changed).
int go_board_play(GoBoard *board, int move);
/// The playout policy's move for the side to move.
int go_board_policy_move(GoBoard *board, uint64_t *rng);
void go_board_read(const GoBoard *board, int8_t *cells, int *to_move, int *ko);

#ifdef __cplusplus
}
#endif

#endif
