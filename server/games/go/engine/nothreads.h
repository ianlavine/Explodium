// Enough of <pthread.h> to compile go_engine.c where there are no threads.
#pragma once
#define _PTHREAD_H 1
typedef int go_once_t;
static int go_once(go_once_t *once, void (*f)(void)) { if (!*once) { *once = 1; f(); } return 0; }
static int go_create(int *id, const void *attr, void *(*f)(void *), void *arg) { (void)attr; *id = 0; f(arg); return 0; }
#define pthread_once_t go_once_t
#undef PTHREAD_ONCE_INIT
#define PTHREAD_ONCE_INIT 0
#define pthread_once go_once
#define pthread_t int
#define pthread_create go_create
#define pthread_join(id, out) ((void)(id))
