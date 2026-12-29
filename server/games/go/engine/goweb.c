// The Go app's engine (go_engine.c, copied unchanged from
// ~/Desktop/Go/Sources/CGoEngine) for the browser: built to
// public/games/go/engine.wasm by build.sh, run by engine-worker.js.
//
// go_search runs its trees on threads and then merges them. WebAssembly has
// no plain threads, so here each tree is run on its own (web_tree, in as many
// workers as there are trees) and leaves its totals in a Tally; web_finish
// merges the tallies and picks the move, line for line as the second half of
// go_search does.
//
// JavaScript writes the position into web_cells() and web_forbidden(), then
// calls web_position.
#include "nothreads.h"
#include "go_engine.c"

#define EXPORT(name) __attribute__((export_name(#name))) name
#define MAX_TREES 8

typedef struct {
    double score_sum[MAXP + 1];
    double own_sum[GO_MAX_SIZE * GO_MAX_SIZE];
    float visits[MAXP + 1], wins[MAXP + 1], score_n[MAXP + 1];
    int playouts, unused;
} Tally;

static int8_t cells[GO_MAX_SIZE * GO_MAX_SIZE];
static uint8_t forbidden[GO_MAX_SIZE * GO_MAX_SIZE];
static float ownership[GO_MAX_SIZE * GO_MAX_SIZE];
static GoPosition pos;
static Tally tallies[MAX_TREES];
static double result[4];

int8_t *EXPORT(web_cells)(void) { return cells; }
uint8_t *EXPORT(web_forbidden)(void) { return forbidden; }
float *EXPORT(web_ownership)(void) { return ownership; }
Tally *EXPORT(web_tallies)(void) { return tallies; }
int EXPORT(web_tally_size)(void) { return sizeof(Tally); }
/// move, winrate, best_winrate, score_lead.
double *EXPORT(web_result)(void) { return result; }

void EXPORT(web_position)(int n, int to_move, int ko, int last, int last2, double komi, int has_forbidden) {
    pos = (GoPosition){ n, cells, to_move, ko, last, last2, komi, has_forbidden ? forbidden : NULL };
}

int EXPORT(web_policy)(uint64_t seed) { return go_policy_move(&pos, seed); }
void EXPORT(web_own)(int playouts, uint64_t seed) { go_ownership(&pos, playouts, seed, ownership); }

/// Runs tree k of `trees`, sharing `playouts`, into tallies[0].
void EXPORT(web_tree)(int k, int trees, int playouts, uint64_t seed, int allow_pass) {
    pthread_once(&pat3_once, pat3_init);
    const int n = pos.n;
    Job *job = calloc(1, sizeof(Job));
    Tree *t = &job->tree;
    load_position(&t->root, &pos);
    t->komi = pos.komi;
    t->root_pass = allow_pass;
    if (pos.forbidden)
        for (int i = 0; i < n * n; i++)
            if (pos.forbidden[i]) t->forbidden[to_point(&t->root, i)] = 1;
    job->playouts = playouts / trees + (k < playouts % trees);
    t->cap = (job->playouts / EXPAND_VISITS + 2) * (n * n + 1) + 1;
    t->nodes = malloc(sizeof(Node) * (size_t)t->cap);
    job->seed = seed + 0x632BE59BD9B4E019ULL * (uint64_t)(k + 1);
    run_job(job);

    Tally *y = &tallies[0];
    memset(y, 0, sizeof *y);
    y->playouts = t->playouts;
    for (int i = 0; i < n * n; i++) y->own_sum[i] = t->own_sum[i];
    for (int p = 0; p < t->root.size; p++) {
        y->score_sum[p] = t->score_sum[p];
        y->score_n[p] = t->score_n[p];
    }
    Node *root = &t->nodes[0];
    if (root->children >= 0)
        for (int i = 0; i < root->nchildren; i++) {
            Node *ch = &t->nodes[root->children + i];
            y->visits[ch->move] += ch->v;
            y->wins[ch->move] += ch->w;
        }
    free(t->nodes);
    free(job);
}

/// Merges tallies[0 ..< trees] and picks the move.
void EXPORT(web_finish)(int trees, int allow_pass) {
    static float visits[MAXP + 1], wins[MAXP + 1], score_n[MAXP + 1];
    static double score_sum[MAXP + 1];
    memset(visits, 0, sizeof visits);
    memset(wins, 0, sizeof wins);
    memset(score_n, 0, sizeof score_n);
    memset(score_sum, 0, sizeof score_sum);
    memset(ownership, 0, sizeof ownership);
    const int n = pos.n;
    GoBoard board;
    const GoBoard *rb = &board;
    load_position(&board, &pos);
    int total = 0;
    for (int k = 0; k < trees; k++) {
        const Tally *y = &tallies[k];
        total += y->playouts;
        for (int i = 0; i < n * n; i++) ownership[i] += (float)y->own_sum[i];
        for (int p = 0; p < rb->size; p++) {
            score_sum[p] += y->score_sum[p];
            score_n[p] += y->score_n[p];
            visits[p] += y->visits[p];
            wins[p] += y->wins[p];
        }
    }
    for (int i = 0; i < n * n; i++) ownership[i] /= (float)(total > 0 ? total : 1);

    int best = -1, move;
    float best_v = 0, best_rate = 0, winrate;
    for (int p = 1; p < rb->size; p++) {
        if (visits[p] > best_v) { best_v = visits[p]; best = p; }
        if (visits[p] >= 10 && wins[p] / visits[p] > best_rate) best_rate = wins[p] / visits[p];
    }
    if (best < 0) {
        move = GO_PASS;
        winrate = visits[PASS] > 0 ? wins[PASS] / visits[PASS] : 0.5f;
    } else {
        float rate = wins[best] / best_v;
        move = to_index(rb, best);
        winrate = rate;
        if (allow_pass && visits[PASS] >= PASS_MIN_VISITS) {
            float pass_rate = wins[PASS] / visits[PASS];
            float settled = 1;
            for (int i = 0; i < n * n; i++)
                if (pos.cells[i] == EMPTY && fabsf(ownership[i]) < settled) settled = fabsf(ownership[i]);
            if ((visits[PASS] >= best_v || pass_rate >= rate - PASS_SLACK) && settled >= PASS_SETTLED) {
                move = GO_PASS;
                winrate = pass_rate;
            }
        }
    }
    if (visits[PASS] >= 10 && wins[PASS] / visits[PASS] > best_rate) best_rate = wins[PASS] / visits[PASS];
    const int m = move == GO_PASS ? PASS : to_point(rb, move);
    const double lead = score_n[m] > 0 ? score_sum[m] / score_n[m] : 0;
    result[0] = move;
    result[1] = winrate;
    result[2] = best_rate > 0 ? best_rate : winrate;
    result[3] = (float)(rb->to_move == BLACK ? lead : -lead);
}
