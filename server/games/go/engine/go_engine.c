// The Go engine. See go_engine.h for the interface.
//
// The search follows the design of Petr Baudiš's Michi (a minimal MCTS Go
// player, MIT licence): no exploration term, priors from simple heuristics
// as virtual wins and visits, RAVE blended in, and playouts guided by capture
// and atari-escape moves near the last move and by 3x3 shape patterns. The
// tuning constants below are Michi's. The code is written from scratch for
// speed: incremental chains with pseudo-liberties, no board hashing, one
// struct per search so searches can run on any thread.

#include "go_engine.h"

#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#define MAXW (GO_MAX_SIZE + 2)
#define MAXP (MAXW * MAXW)
/// The board's top-left padding point, which is never a real point.
#define PASS 0
#define MAX_CAND 64

enum { EMPTY = 0, BLACK = 1, WHITE = 2, EDGE = 3 };

// MARK: - Tuning

#define EXPAND_VISITS 8
#define RAVE_EQUIV 3500.0f
#define PRIOR_EVEN 10.0f
#define PRIOR_SELFATARI 10.0f
#define PRIOR_CAPTURE_ONE 15.0f
#define PRIOR_CAPTURE_MANY 30.0f
#define PRIOR_PAT3 10.0f
#define PRIOR_EMPTYAREA 10.0f
static const float PRIOR_CFG[3] = { 24.0f, 22.0f, 8.0f };
/// Out of 1000.
#define PROB_HEURISTIC_CAPTURE 900
#define PROB_HEURISTIC_PAT3 950
#define PROB_SSAREJECT 900
#define PROB_RSAREJECT 500

/// The engine passes first only when every empty point is at least this
/// settled (|ownership|): no dame, no open boundary, no fight left.
#define PASS_SETTLED 0.75f
/// ...and passing may score at most this much worse than playing it.
#define PASS_SLACK 0.02f
#define PASS_MIN_VISITS 40

// MARK: - Random numbers (SplitMix64)

static inline uint64_t rng_next(uint64_t *s) {
    uint64_t z = (*s += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}

/// Uniform in 0..<n.
static inline int rng_below(uint64_t *s, int n) {
    return (int)(((rng_next(s) >> 32) * (uint64_t)n) >> 32);
}

/// True with probability per_mille / 1000.
static inline int rng_chance(uint64_t *s, int per_mille) {
    return rng_below(s, 1000) < per_mille;
}

// MARK: - Board

struct GoBoard {
    int n, W, size;
    int to_move;
    /// The point the side to move may not play (simple ko), or PASS for none.
    int ko;
    /// The last two moves, for the heuristics. PASS when there were none.
    int last, last2;
    int passes;
    int nempty;
    uint8_t color[MAXP];
    /// For a stone: its chain's head. For a head: its chain's size and
    /// pseudo-liberties (empty neighbours counted once per adjacent stone,
    /// which is zero exactly when the chain has no liberty).
    int16_t head[MAXP], next[MAXP], csize[MAXP], plib[MAXP];
    int16_t empties[MAXP], epos[MAXP];
};

static inline int opp(int c) { return 3 - c; }
static inline int is_stone(int col) { return col == BLACK || col == WHITE; }

#define NB4(b, p) { (p) - (b)->W, (p) - 1, (p) + 1, (p) + (b)->W }
#define DIAG4(b, p) { (p) - (b)->W - 1, (p) - (b)->W + 1, (p) + (b)->W - 1, (p) + (b)->W + 1 }

static inline int to_point(const GoBoard *b, int idx) {
    return (idx / b->n + 1) * b->W + idx % b->n + 1;
}

static inline int to_index(const GoBoard *b, int p) {
    return (p / b->W - 1) * b->n + (p % b->W - 1);
}

static void board_clear(GoBoard *b, int n) {
    b->n = n;
    b->W = n + 2;
    b->size = b->W * b->W;
    b->to_move = BLACK;
    b->ko = PASS;
    b->last = b->last2 = PASS;
    b->passes = 0;
    b->nempty = 0;
    for (int p = 0; p < b->size; p++) b->color[p] = EDGE;
    for (int r = 0; r < n; r++) {
        for (int c = 0; c < n; c++) {
            int p = (r + 1) * b->W + c + 1;
            b->color[p] = EMPTY;
            b->epos[p] = (int16_t)b->nempty;
            b->empties[b->nempty++] = (int16_t)p;
        }
    }
}

static void board_copy(GoBoard *d, const GoBoard *s) {
    d->n = s->n; d->W = s->W; d->size = s->size;
    d->to_move = s->to_move; d->ko = s->ko;
    d->last = s->last; d->last2 = s->last2;
    d->passes = s->passes; d->nempty = s->nempty;
    size_t k = (size_t)s->size;
    memcpy(d->color, s->color, k);
    memcpy(d->head, s->head, k * sizeof(int16_t));
    memcpy(d->next, s->next, k * sizeof(int16_t));
    memcpy(d->csize, s->csize, k * sizeof(int16_t));
    memcpy(d->plib, s->plib, k * sizeof(int16_t));
    memcpy(d->epos, s->epos, k * sizeof(int16_t));
    memcpy(d->empties, s->empties, (size_t)s->nempty * sizeof(int16_t));
}

static inline void empty_remove(GoBoard *b, int p) {
    int i = b->epos[p];
    int last = b->empties[--b->nempty];
    b->empties[i] = (int16_t)last;
    b->epos[last] = (int16_t)i;
}

static inline void empty_add(GoBoard *b, int p) {
    b->epos[p] = (int16_t)b->nempty;
    b->empties[b->nempty++] = (int16_t)p;
}

/// How many of p's neighbours are stones of chain h.
static inline int adj_count(const GoBoard *b, int p, int h) {
    const int nb[4] = NB4(b, p);
    int k = 0;
    for (int i = 0; i < 4; i++) {
        int q = nb[i];
        if (is_stone(b->color[q]) && b->head[q] == h) k++;
    }
    return k;
}

/// Places a stone with no captures, merging chains. For loading positions.
static void put_stone(GoBoard *b, int p, int c) {
    const int nb[4] = NB4(b, p);
    b->color[p] = (uint8_t)c;
    empty_remove(b, p);
    b->head[p] = (int16_t)p;
    b->next[p] = (int16_t)p;
    b->csize[p] = 1;
    b->plib[p] = 0;
    for (int i = 0; i < 4; i++) {
        int col = b->color[nb[i]];
        if (col == EMPTY) b->plib[p]++;
        else if (is_stone(col)) b->plib[b->head[nb[i]]]--;
    }
    for (int i = 0; i < 4; i++) {
        int q = nb[i];
        if (b->color[q] != c || b->head[q] == b->head[p]) continue;
        int a = b->head[p], h = b->head[q];
        if (b->csize[a] < b->csize[h]) { int t = a; a = h; h = t; }
        int s = h;
        do { b->head[s] = (int16_t)a; s = b->next[s]; } while (s != h);
        int t = b->next[a];
        b->next[a] = b->next[h];
        b->next[h] = (int16_t)t;
        b->csize[a] += b->csize[h];
        b->plib[a] += b->plib[h];
    }
}

static void remove_chain(GoBoard *b, int h) {
    int s = h;
    do {
        b->color[s] = EMPTY;
        empty_add(b, s);
        s = b->next[s];
    } while (s != h);
    s = h;
    do {
        const int nb[4] = NB4(b, s);
        for (int i = 0; i < 4; i++)
            if (is_stone(b->color[nb[i]])) b->plib[b->head[nb[i]]]++;
        s = b->next[s];
    } while (s != h);
}

/// Legal for the side to move under simple ko. Suicide is illegal.
static int is_legal(const GoBoard *b, int p) {
    if (p == PASS) return 1;
    if (b->color[p] != EMPTY || p == b->ko) return 0;
    const int c = b->to_move;
    const int nb[4] = NB4(b, p);
    for (int i = 0; i < 4; i++) {
        int q = nb[i], col = b->color[q];
        if (col == EMPTY) return 1;
        if (col == EDGE) continue;
        int h = b->head[q], k = adj_count(b, p, h);
        // p is counted k times in h's pseudo-liberties; any more means
        // another liberty.
        if (col == c) { if (b->plib[h] > k) return 1; }
        else if (b->plib[h] == k) return 1;
    }
    return 0;
}

/// The side to move plays a legal move. Returns the stones captured.
static int play(GoBoard *b, int p) {
    const int c = b->to_move, o = opp(c);
    b->last2 = b->last;
    b->last = p;
    b->to_move = o;
    if (p == PASS) {
        b->ko = PASS;
        b->passes++;
        return 0;
    }
    b->passes = 0;
    put_stone(b, p, c);
    const int nb[4] = NB4(b, p);
    int captured = 0, kopoint = PASS;
    for (int i = 0; i < 4; i++) {
        int q = nb[i];
        if (b->color[q] == o && b->plib[b->head[q]] == 0) {
            captured += b->csize[b->head[q]];
            kopoint = q;
            remove_chain(b, b->head[q]);
        }
    }
    int h = b->head[p];
    b->ko = (captured == 1 && b->csize[h] == 1 && b->plib[h] == 1) ? kopoint : PASS;
    return captured;
}

/// Up to `max` distinct liberties of chain h, into out. Returns the count.
static int chain_libs(const GoBoard *b, int h, int max, int *out) {
    int n = 0, s = h;
    do {
        const int nb[4] = NB4(b, s);
        for (int i = 0; i < 4; i++) {
            int t = nb[i];
            if (b->color[t] != EMPTY) continue;
            int dup = 0;
            for (int j = 0; j < n; j++) if (out[j] == t) { dup = 1; break; }
            if (dup) continue;
            out[n++] = t;
            if (n >= max) return n;
        }
        s = b->next[s];
    } while (s != h);
    return n;
}

/// The liberties c's stone at p would have once played, capped at 2,
/// counting a neighbouring point a capture would free.
static int libs_after(const GoBoard *b, int p, int c) {
    const int nb[4] = NB4(b, p);
    int l1 = 0;
#define ADD_LIB(t) do { if (!l1) l1 = (t); else if ((t) != l1) return 2; } while (0)
    for (int i = 0; i < 4; i++) {
        int q = nb[i], col = b->color[q];
        if (col == EMPTY) ADD_LIB(q);
        else if (col == opp(c) && b->plib[b->head[q]] == adj_count(b, p, b->head[q])) ADD_LIB(q);
    }
    for (int i = 0; i < 4; i++) {
        int q = nb[i];
        if (b->color[q] != c) continue;
        int h = b->head[q], seen = 0;
        for (int j = 0; j < i; j++)
            if (b->color[nb[j]] == c && b->head[nb[j]] == h) { seen = 1; break; }
        if (seen) continue;
        int s = h;
        do {
            const int sn[4] = NB4(b, s);
            for (int k = 0; k < 4; k++)
                if (b->color[sn[k]] == EMPTY && sn[k] != p) ADD_LIB(sn[k]);
            s = b->next[s];
        } while (s != h);
    }
#undef ADD_LIB
    return l1 ? 1 : 0;
}

/// Every orthogonal neighbour is c's or the edge.
static int is_eyeish(const GoBoard *b, int p, int c) {
    const int nb[4] = NB4(b, p);
    for (int i = 0; i < 4; i++) {
        int col = b->color[nb[i]];
        if (col != c && col != EDGE) return 0;
    }
    return 1;
}

/// An eye of c's that isn't false: in the open, at most one diagonal is the
/// opponent's; on the edge, none.
static int is_eye(const GoBoard *b, int p, int c) {
    if (!is_eyeish(b, p, c)) return 0;
    const int d[4] = DIAG4(b, p);
    int bad = 0, edge = 0;
    for (int i = 0; i < 4; i++) {
        int col = b->color[d[i]];
        if (col == EDGE) edge = 1;
        else if (col == opp(c)) bad++;
    }
    return bad + edge < 2;
}

// MARK: - 3x3 patterns

// Michi's playout patterns (from MoGo's). The middle is the move. X and O
// are the two colours (both ways round), x is "not X", o is "not O", # is the
// edge, ? is anything.
static const char *PAT3_SRC[][3] = {
    { "XOX", "...", "???" },  // hane: enclosing hane
    { "XO.", "...", "?.?" },  // hane: non-cutting hane
    { "XO?", "X..", "x.?" },  // hane: magari
    { ".O.", "X..", "..." },  // katatsuke or diagonal attachment
    { "XO?", "O.o", "?o?" },  // cut1: unprotected cut
    { "XO?", "O.X", "???" },  // cut1: peeped cut
    { "?X?", "O.O", "ooo" },  // cut2
    { "OX?", "o.O", "???" },  // cut keima
    { "X.?", "O.?", "##?" },  // side: chase
    { "OX?", "X.O", "###" },  // side: block side cut
    { "?X?", "x.O", "###" },  // side: block side connection
    { "?XO", "x.x", "###" },  // side: sagari
    { "?OX", "X.O", "###" },  // side: cut
};

static uint8_t pat3_table[65536 / 8];
static pthread_once_t pat3_once = PTHREAD_ONCE_INIT;

/// The eight neighbours in code order: top row, middle left/right, bottom row.
static const int PAT_R[8] = { 0, 0, 0, 1, 1, 2, 2, 2 };
static const int PAT_C[8] = { 0, 1, 2, 0, 2, 0, 1, 2 };

static void pat3_expand(const char *cells, int i, int code) {
    if (i == 8) {
        pat3_table[code >> 3] |= (uint8_t)(1 << (code & 7));
        return;
    }
    static const int ANY[] = { EMPTY, BLACK, WHITE, EDGE };
    int options[4], n = 0;
    switch (cells[i]) {
        case '.': options[n++] = EMPTY; break;
        case 'X': options[n++] = BLACK; break;
        case 'O': options[n++] = WHITE; break;
        case '#': options[n++] = EDGE; break;
        case 'x': options[n++] = EMPTY; options[n++] = WHITE; options[n++] = EDGE; break;
        case 'o': options[n++] = EMPTY; options[n++] = BLACK; options[n++] = EDGE; break;
        default: for (int k = 0; k < 4; k++) options[n++] = ANY[k]; break;
    }
    for (int k = 0; k < n; k++) pat3_expand(cells, i + 1, code | (options[k] << (2 * i)));
}

static void pat3_init(void) {
    memset(pat3_table, 0, sizeof pat3_table);
    const int count = (int)(sizeof PAT3_SRC / sizeof PAT3_SRC[0]);
    for (int k = 0; k < count; k++) {
        for (int sym = 0; sym < 8; sym++) {
            for (int swap = 0; swap < 2; swap++) {
                char cells[8];
                for (int i = 0; i < 8; i++) {
                    // The cell of the source pattern that lands on neighbour i
                    // under this symmetry.
                    int r = PAT_R[i], c = PAT_C[i];
                    if (sym & 4) { int t = r; r = c; c = t; }
                    if (sym & 2) r = 2 - r;
                    if (sym & 1) c = 2 - c;
                    char ch = PAT3_SRC[k][r][c];
                    if (swap) {
                        switch (ch) {
                            case 'X': ch = 'O'; break;
                            case 'O': ch = 'X'; break;
                            case 'x': ch = 'o'; break;
                            case 'o': ch = 'x'; break;
                        }
                    }
                    cells[i] = ch;
                }
                pat3_expand(cells, 0, 0);
            }
        }
    }
}

static inline int pat3_match(const GoBoard *b, int p) {
    const int W = b->W;
    const uint8_t *col = b->color;
    int code = col[p - W - 1] | col[p - W] << 2 | col[p - W + 1] << 4
             | col[p - 1] << 6 | col[p + 1] << 8
             | col[p + W - 1] << 10 | col[p + W] << 12 | col[p + W + 1] << 14;
    return (pat3_table[code >> 3] >> (code & 7)) & 1;
}

// MARK: - Playout policy

static inline void cand_add(int *cand, int *nc, int p) {
    for (int i = 0; i < *nc; i++) if (cand[i] == p) return;
    if (*nc < MAX_CAND) cand[(*nc)++] = p;
}

/// If chain h is in atari: for the opponent's chain, the capture; for c's
/// own, captures of neighbours in atari and the extension if it gains
/// liberties. `sizes`, when given, records the size of the chain at stake.
static void fix_atari(const GoBoard *b, int h, int c, int *cand, int *nc, float *sizes) {
    int libs[2];
    if (chain_libs(b, h, 2, libs) != 1) return;
    if (b->color[h] != c) {
        cand_add(cand, nc, libs[0]);
        if (sizes && sizes[libs[0]] < b->csize[h]) sizes[libs[0]] = b->csize[h];
        return;
    }
    int s = h;
    do {
        const int nb[4] = NB4(b, s);
        for (int i = 0; i < 4; i++) {
            int t = nb[i];
            if (b->color[t] != opp(c)) continue;
            int l2[2];
            if (chain_libs(b, b->head[t], 2, l2) == 1) {
                cand_add(cand, nc, l2[0]);
                if (sizes && sizes[l2[0]] < b->csize[h]) sizes[l2[0]] = b->csize[h];
            }
        }
        s = b->next[s];
    } while (s != h);
    if (libs_after(b, libs[0], c) >= 2) {
        cand_add(cand, nc, libs[0]);
        if (sizes && sizes[libs[0]] < b->csize[h]) sizes[libs[0]] = b->csize[h];
    }
}

/// Tries the candidates in a random order; returns the first that is legal,
/// isn't c's own eye, and survives the self-atari check.
static int pick_candidate(const GoBoard *b, uint64_t *rng, int *cand, int nc, int sa_reject) {
    const int c = b->to_move;
    while (nc > 0) {
        int i = rng_below(rng, nc);
        int p = cand[i];
        cand[i] = cand[--nc];
        if (!is_legal(b, p) || is_eye(b, p, c)) continue;
        if (libs_after(b, p, c) < 2 && rng_chance(rng, sa_reject)) continue;
        return p;
    }
    return PASS;
}

static int playout_move(const GoBoard *b, uint64_t *rng) {
    const int c = b->to_move;
    int cand[MAX_CAND], nc;
    const int locals[2] = { b->last, b->last2 };

    if (b->last != PASS && rng_chance(rng, PROB_HEURISTIC_CAPTURE)) {
        nc = 0;
        int heads[9], nh = 0;
        const int p = b->last;
        const int around[9] = { p, p - b->W - 1, p - b->W, p - b->W + 1, p - 1, p + 1,
                                p + b->W - 1, p + b->W, p + b->W + 1 };
        for (int i = 0; i < 9; i++) {
            int q = around[i];
            if (!is_stone(b->color[q])) continue;
            int h = b->head[q], dup = 0;
            for (int j = 0; j < nh; j++) if (heads[j] == h) { dup = 1; break; }
            if (dup) continue;
            heads[nh++] = h;
            fix_atari(b, h, c, cand, &nc, NULL);
        }
        int m = pick_candidate(b, rng, cand, nc, PROB_SSAREJECT);
        if (m != PASS) return m;
    }

    if (b->last != PASS && rng_chance(rng, PROB_HEURISTIC_PAT3)) {
        nc = 0;
        for (int k = 0; k < 2; k++) {
            int p = locals[k];
            if (p == PASS) continue;
            const int around[8] = { p - b->W - 1, p - b->W, p - b->W + 1, p - 1, p + 1,
                                    p + b->W - 1, p + b->W, p + b->W + 1 };
            for (int i = 0; i < 8; i++) {
                int q = around[i];
                if (b->color[q] == EMPTY && pat3_match(b, q)) cand_add(cand, &nc, q);
            }
        }
        int m = pick_candidate(b, rng, cand, nc, PROB_SSAREJECT);
        if (m != PASS) return m;
    }

    const int n = b->nempty;
    if (n == 0) return PASS;
    const int start = rng_below(rng, n);
    for (int i = 0; i < n; i++) {
        int p = b->empties[(start + i) % n];
        if (!is_legal(b, p) || is_eye(b, p, c)) continue;
        if (libs_after(b, p, c) < 2 && rng_chance(rng, PROB_RSAREJECT)) continue;
        return p;
    }
    return PASS;
}

/// Plays the policy to the end (two passes in a row, or a length cap).
static void playout(GoBoard *b, uint64_t *rng, uint8_t *amaf) {
    const int cap = 3 * b->n * b->n;
    for (int moves = 0; b->passes < 2 && moves < cap; moves++) {
        const int c = b->to_move;
        int m = playout_move(b, rng);
        if (amaf && m != PASS && !amaf[m]) amaf[m] = (uint8_t)c;
        play(b, m);
    }
}

/// Area score for Black, before komi: stones, plus empty points that touch
/// only one colour. At the end of a playout every empty point is an eye or
/// dame, so this is the area score.
static int area_score(const GoBoard *b, int8_t *owner) {
    int score = 0;
    for (int r = 0; r < b->n; r++) {
        for (int c = 0; c < b->n; c++) {
            int p = (r + 1) * b->W + c + 1, col = b->color[p], o = 0;
            if (col == BLACK) o = 1;
            else if (col == WHITE) o = -1;
            else {
                const int nb[4] = NB4(b, p);
                int seen = 0;
                for (int i = 0; i < 4; i++) {
                    int cc = b->color[nb[i]];
                    if (is_stone(cc)) seen |= cc;
                }
                o = seen == BLACK ? 1 : seen == WHITE ? -1 : 0;
            }
            if (owner) owner[r * b->n + c] = (int8_t)o;
            score += o;
        }
    }
    return score;
}

// MARK: - Tree

typedef struct {
    float v, w;    // visits and wins, for the player who made this move
    float pv, pw;  // prior visits and wins
    float av, aw;  // AMAF visits and wins
    int32_t children;  // first child, or -1 while unexpanded
    int16_t nchildren;
    int16_t move;
} Node;

typedef struct {
    Node *nodes;
    int nnodes, cap;
    GoBoard root;
    double komi;
    uint64_t rng;
    /// Points forbidden at the root, by board point.
    uint8_t forbidden[MAXP];
    int root_pass;
    int playouts;
    double own_sum[GO_MAX_SIZE * GO_MAX_SIZE];
    /// Per root move: the sum of final scores (Black's area minus White's,
    /// komi included) over the playouts through it, and their number.
    double score_sum[MAXP];
    float score_n[MAXP];
} Tree;

static int new_nodes(Tree *t, int k) {
    if (t->nnodes + k > t->cap) return -1;
    int first = t->nnodes;
    t->nnodes += k;
    return first;
}

/// 0-1 BFS distance from the last move, where a chain counts as one point.
/// Points farther than 3 stay at 99.
static void cfg_distance(const GoBoard *b, int from, uint8_t *dist) {
    memset(dist, 99, (size_t)b->size);
    int queue[MAXP], qh = 0, qt = 0;
    if (is_stone(b->color[from])) {
        int s = from;
        do { dist[s] = 0; queue[qt++] = s; s = b->next[s]; } while (s != from);
    } else {
        dist[from] = 0;
        queue[qt++] = from;
    }
    while (qh < qt) {
        int p = queue[qh++];
        if (dist[p] >= 3) continue;
        const int nb[4] = NB4(b, p);
        for (int i = 0; i < 4; i++) {
            int q = nb[i];
            if (b->color[q] == EDGE || dist[q] != 99) continue;
            uint8_t d = (uint8_t)(dist[p] + 1);
            if (is_stone(b->color[q])) {
                int s = q;
                do { dist[s] = d; queue[qt++] = s; s = b->next[s]; } while (s != q);
            } else {
                dist[q] = d;
                queue[qt++] = q;
            }
        }
    }
}

/// No stone within Manhattan distance 3.
static int empty_area(const GoBoard *b, int p) {
    int r0 = p / b->W - 1, c0 = p % b->W - 1;
    for (int dr = -3; dr <= 3; dr++) {
        int r = r0 + dr;
        if (r < 0 || r >= b->n) continue;
        int span = 3 - abs(dr);
        for (int dc = -span; dc <= span; dc++) {
            int c = c0 + dc;
            if (c < 0 || c >= b->n) continue;
            if (is_stone(b->color[(r + 1) * b->W + c + 1])) return 0;
        }
    }
    return 1;
}

/// Gives a node its children, with priors. Returns 0 if the pool is full.
static int expand(Tree *t, Node *node, const GoBoard *b, int is_root) {
    const int c = b->to_move;
    int moves[MAXP], nm = 0;
    for (int i = 0; i < b->nempty; i++) {
        int p = b->empties[i];
        if (is_root && t->forbidden[p]) continue;
        if (is_legal(b, p) && !is_eye(b, p, c)) moves[nm++] = p;
    }
    const int with_pass = (is_root && t->root_pass) || nm == 0;
    const int total = nm + with_pass;
    const int first = new_nodes(t, total);
    if (first < 0) return 0;

    // Heuristics over the whole board: chains in atari.
    float atari[MAXP];
    memset(atari, 0, sizeof(float) * (size_t)b->size);
    {
        int cand[MAX_CAND], nc = 0;
        for (int p = 0; p < b->size; p++)
            if (is_stone(b->color[p]) && b->head[p] == p) fix_atari(b, p, c, cand, &nc, atari);
    }
    uint8_t dist[MAXP];
    const int has_last = b->last != PASS;
    if (has_last) cfg_distance(b, b->last, dist);

    for (int i = 0; i < nm; i++) {
        int p = moves[i];
        Node *ch = &t->nodes[first + i];
        memset(ch, 0, sizeof *ch);
        ch->children = -1;
        ch->move = (int16_t)p;
        ch->pv = PRIOR_EVEN;
        ch->pw = PRIOR_EVEN / 2;
        if (atari[p] > 0) {
            float bonus = atari[p] > 1 ? PRIOR_CAPTURE_MANY : PRIOR_CAPTURE_ONE;
            ch->pv += bonus;
            ch->pw += bonus;
        }
        if (pat3_match(b, p)) {
            ch->pv += PRIOR_PAT3;
            ch->pw += PRIOR_PAT3;
        }
        if (has_last && dist[p] >= 1 && dist[p] <= 3) {
            ch->pv += PRIOR_CFG[dist[p] - 1];
            ch->pw += PRIOR_CFG[dist[p] - 1];
        }
        if (libs_after(b, p, c) < 2) ch->pv += PRIOR_SELFATARI;
        int r = p / b->W - 1, col = p % b->W - 1;
        int line = 1 + (r < col ? r : col);
        int far = b->n - 1 - r < b->n - 1 - col ? b->n - 1 - r : b->n - 1 - col;
        if (far + 1 < line) line = far + 1;
        if (line <= 3 && empty_area(b, p)) {
            ch->pv += PRIOR_EMPTYAREA;
            if (line == 3) ch->pw += PRIOR_EMPTYAREA;
        }
    }
    if (with_pass) {
        Node *ch = &t->nodes[first + nm];
        memset(ch, 0, sizeof *ch);
        ch->children = -1;
        ch->move = PASS;
        ch->pv = PRIOR_EVEN;
        ch->pw = PRIOR_EVEN / 2;
    }
    node->children = first;
    node->nchildren = (int16_t)total;
    return 1;
}

static inline float urgency(const Node *n) {
    float expectation = (n->w + n->pw) / (n->v + n->pv);
    if (n->av == 0) return expectation;
    float rave = n->aw / n->av;
    float beta = n->av / (n->av + n->v + n->v * n->av / RAVE_EQUIV);
    return beta * rave + (1 - beta) * expectation;
}

static Node *select_child(Tree *t, const Node *node) {
    Node *ch = &t->nodes[node->children];
    const int k = node->nchildren;
    const int start = rng_below(&t->rng, k);
    Node *best = NULL;
    float best_u = -1;
    for (int i = 0; i < k; i++) {
        Node *c = &ch[(start + i) % k];
        float u = urgency(c);
        if (u > best_u) { best_u = u; best = c; }
    }
    return best;
}

#define MAX_DEPTH 512

static void simulate(Tree *t) {
    GoBoard b;
    board_copy(&b, &t->root);
    uint8_t amaf[MAXP];
    memset(amaf, 0, (size_t)b.size);

    Node *path[MAX_DEPTH];
    uint8_t mover[MAX_DEPTH];
    int len = 0;
    Node *node = &t->nodes[0];
    path[len] = node;
    mover[len++] = 0;

    while (b.passes < 2 && len < MAX_DEPTH - 1) {
        if (node->children < 0) {
            if (node->v < EXPAND_VISITS && node != &t->nodes[0]) break;
            if (!expand(t, node, &b, node == &t->nodes[0])) break;
        }
        Node *child = select_child(t, node);
        const int c = b.to_move;
        if (child->move != PASS && !amaf[child->move]) amaf[child->move] = (uint8_t)c;
        play(&b, child->move);
        node = child;
        path[len] = node;
        mover[len++] = (uint8_t)c;
        if (node->children < 0) {
            // A leaf: one more expansion level only when it is due.
            if (node->v < EXPAND_VISITS) break;
        }
    }

    if (b.passes < 2) playout(&b, &t->rng, amaf);

    int8_t owner[GO_MAX_SIZE * GO_MAX_SIZE];
    double score = area_score(&b, owner) - t->komi;
    const int winner = score > 0 ? BLACK : WHITE;
    const int cells = b.n * b.n;
    for (int i = 0; i < cells; i++) t->own_sum[i] += owner[i];
    t->playouts++;
    if (len > 1) {
        t->score_sum[path[1]->move] += score;
        t->score_n[path[1]->move] += 1;
    }

    for (int i = 0; i < len; i++) {
        Node *n = path[i];
        n->v += 1;
        if (i > 0 && mover[i] == winner) n->w += 1;
        if (n->children < 0) continue;
        // The colour to move at n is the mover of the next node down, or the
        // opposite of n's own mover.
        const int to_move = i == 0 ? t->root.to_move : opp(mover[i]);
        const float win = to_move == winner ? 1.0f : 0.0f;
        Node *ch = &t->nodes[n->children];
        for (int k = 0; k < n->nchildren; k++) {
            int m = ch[k].move;
            if (m != PASS && amaf[m] == to_move) {
                ch[k].av += 1;
                ch[k].aw += win;
            }
        }
    }
}

static void load_position(GoBoard *b, const GoPosition *pos) {
    board_clear(b, pos->n);
    for (int i = 0; i < pos->n * pos->n; i++) {
        int col = pos->cells[i];
        if (col == BLACK || col == WHITE) put_stone(b, to_point(b, i), col);
    }
    b->to_move = pos->to_move == WHITE ? WHITE : BLACK;
    b->ko = pos->ko >= 0 ? to_point(b, pos->ko) : PASS;
    // A last move whose stone has since gone (captured) is no use to the
    // heuristics.
    b->last = pos->last >= 0 && b->color[to_point(b, pos->last)] != EMPTY ? to_point(b, pos->last) : PASS;
    b->last2 = pos->last2 >= 0 && b->color[to_point(b, pos->last2)] != EMPTY ? to_point(b, pos->last2) : PASS;
}

typedef struct {
    Tree tree;
    int playouts;
    uint64_t seed;
} Job;

static void *run_job(void *arg) {
    Job *job = arg;
    Tree *t = &job->tree;
    t->rng = job->seed;
    Node *root = &t->nodes[0];
    memset(root, 0, sizeof *root);
    root->children = -1;
    t->nnodes = 1;
    expand(t, root, &t->root, 1);
    for (int i = 0; i < job->playouts; i++) simulate(t);
    return NULL;
}

void go_search(const GoPosition *pos, const GoSearchSettings *s, GoSearchResult *out) {
    pthread_once(&pat3_once, pat3_init);
    memset(out, 0, sizeof *out);
    const int n = pos->n;
    const int threads = s->threads < 1 ? 1 : s->threads > 8 ? 8 : s->threads;
    int playouts = s->playouts < 1 ? 1 : s->playouts;

    Job *jobs = calloc((size_t)threads, sizeof(Job));
    for (int k = 0; k < threads; k++) {
        Tree *t = &jobs[k].tree;
        load_position(&t->root, pos);
        t->komi = pos->komi;
        t->root_pass = s->allow_pass;
        if (pos->forbidden)
            for (int i = 0; i < n * n; i++)
                if (pos->forbidden[i]) t->forbidden[to_point(&t->root, i)] = 1;
        jobs[k].playouts = playouts / threads + (k < playouts % threads);
        // Each expansion adds at most n*n + 1 children.
        t->cap = (jobs[k].playouts / EXPAND_VISITS + 2) * (n * n + 1) + 1;
        t->nodes = malloc(sizeof(Node) * (size_t)t->cap);
        jobs[k].seed = s->seed + 0x632BE59BD9B4E019ULL * (uint64_t)(k + 1);
    }
    if (threads == 1) {
        run_job(&jobs[0]);
    } else {
        pthread_t tid[8];
        for (int k = 1; k < threads; k++) pthread_create(&tid[k], NULL, run_job, &jobs[k]);
        run_job(&jobs[0]);
        for (int k = 1; k < threads; k++) pthread_join(tid[k], NULL);
    }

    // Merge the roots' children by move.
    float visits[MAXP + 1], wins[MAXP + 1], score_n[MAXP + 1];
    double score_sum[MAXP + 1];
    memset(visits, 0, sizeof visits);
    memset(wins, 0, sizeof wins);
    memset(score_n, 0, sizeof score_n);
    memset(score_sum, 0, sizeof score_sum);
    int total = 0;
    for (int k = 0; k < threads; k++) {
        Tree *t = &jobs[k].tree;
        total += t->playouts;
        for (int i = 0; i < n * n; i++) out->ownership[i] += (float)t->own_sum[i];
        Node *root = &t->nodes[0];
        for (int p = 0; p < t->root.size; p++) {
            score_sum[p] += t->score_sum[p];
            score_n[p] += t->score_n[p];
        }
        if (root->children < 0) continue;
        for (int i = 0; i < root->nchildren; i++) {
            Node *ch = &t->nodes[root->children + i];
            visits[ch->move] += ch->v;
            wins[ch->move] += ch->w;
        }
    }
    for (int i = 0; i < n * n; i++) out->ownership[i] /= (float)(total > 0 ? total : 1);
    out->playouts = total;

    const GoBoard *rb = &jobs[0].tree.root;
    int best = -1;
    float best_v = 0, best_rate = 0;
    for (int p = 1; p < rb->size; p++) {
        if (visits[p] > best_v) { best_v = visits[p]; best = p; }
        if (visits[p] >= 10 && wins[p] / visits[p] > best_rate) best_rate = wins[p] / visits[p];
    }
    if (best < 0) {
        // No legal move that doesn't fill an own eye.
        out->move = GO_PASS;
        out->winrate = visits[PASS] > 0 ? wins[PASS] / visits[PASS] : 0.5f;
        out->visits = (int)visits[PASS];
    } else {
        float rate = wins[best] / best_v;
        out->move = to_index(rb, best);
        out->winrate = rate;
        out->visits = (int)best_v;
        if (s->allow_pass && visits[PASS] >= PASS_MIN_VISITS) {
            float pass_rate = wins[PASS] / visits[PASS];
            float settled = 1;
            for (int i = 0; i < n * n; i++)
                if (pos->cells[i] == EMPTY && fabsf(out->ownership[i]) < settled)
                    settled = fabsf(out->ownership[i]);
            if ((visits[PASS] >= best_v || pass_rate >= rate - PASS_SLACK) && settled >= PASS_SETTLED) {
                out->move = GO_PASS;
                out->winrate = pass_rate;
                out->visits = (int)visits[PASS];
            }
        }
    }
    if (visits[PASS] >= 10 && wins[PASS] / visits[PASS] > best_rate) best_rate = wins[PASS] / visits[PASS];
    out->best_winrate = best_rate > 0 ? best_rate : out->winrate;
    {
        const int m = out->move == GO_PASS ? PASS : to_point(rb, out->move);
        const double lead = score_n[m] > 0 ? score_sum[m] / score_n[m] : 0;
        out->score_lead = (float)(rb->to_move == BLACK ? lead : -lead);
    }

    for (int k = 0; k < threads; k++) free(jobs[k].tree.nodes);
    free(jobs);
}

int go_policy_move(const GoPosition *pos, uint64_t seed) {
    pthread_once(&pat3_once, pat3_init);
    GoBoard b;
    load_position(&b, pos);
    uint64_t rng = seed;
    for (int attempt = 0; attempt < 8; attempt++) {
        int m = playout_move(&b, &rng);
        if (m == PASS) return GO_PASS;
        int idx = to_index(&b, m);
        if (!pos->forbidden || !pos->forbidden[idx]) return idx;
    }
    return GO_PASS;
}

void go_ownership(const GoPosition *pos, int playouts, uint64_t seed, float *ownership) {
    pthread_once(&pat3_once, pat3_init);
    GoBoard root, b;
    load_position(&root, pos);
    uint64_t rng = seed;
    const int cells = pos->n * pos->n;
    double sum[GO_MAX_SIZE * GO_MAX_SIZE] = { 0 };
    int8_t owner[GO_MAX_SIZE * GO_MAX_SIZE];
    for (int k = 0; k < playouts; k++) {
        board_copy(&b, &root);
        playout(&b, &rng, NULL);
        area_score(&b, owner);
        for (int i = 0; i < cells; i++) sum[i] += owner[i];
    }
    for (int i = 0; i < cells; i++) ownership[i] = (float)(sum[i] / (playouts > 0 ? playouts : 1));
}

// MARK: - Test hooks

GoBoard *go_board_new(const GoPosition *pos) {
    pthread_once(&pat3_once, pat3_init);
    GoBoard *b = malloc(sizeof *b);
    load_position(b, pos);
    return b;
}

void go_board_free(GoBoard *b) { free(b); }

int go_board_is_legal(const GoBoard *b, int move) {
    if (move == GO_PASS) return 1;
    if (move < 0 || move >= b->n * b->n) return 0;
    return is_legal(b, to_point(b, move));
}

int go_board_play(GoBoard *b, int move) {
    if (!go_board_is_legal(b, move)) return -1;
    return play(b, move == GO_PASS ? PASS : to_point(b, move));
}

int go_board_policy_move(GoBoard *b, uint64_t *rng) {
    int m = playout_move(b, rng);
    return m == PASS ? GO_PASS : to_index(b, m);
}

void go_board_read(const GoBoard *b, int8_t *cells, int *to_move, int *ko) {
    for (int i = 0; i < b->n * b->n; i++) {
        int col = b->color[to_point(b, i)];
        cells[i] = (int8_t)(col == BLACK ? 1 : col == WHITE ? 2 : 0);
    }
    if (to_move) *to_move = b->to_move;
    if (ko) *ko = b->ko == PASS ? -1 : to_index(b, b->ko);
}
