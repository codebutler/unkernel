/* Delay repeated connection failures, including immediate peer disconnects.
 * A connection that stayed up for a minute gets a fast first retry. */
#ifndef GUEST_RECONNECT_H
#define GUEST_RECONNECT_H
#include <time.h>

struct reconnect {
  unsigned delay;
  time_t connected_at;
};

static inline time_t monotonic_seconds(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec;
}

static inline unsigned reconnect_delay(struct reconnect *state) {
  if (!state->delay ||
      (state->connected_at && monotonic_seconds() - state->connected_at >= 60))
    state->delay = 1;
  unsigned delay = state->delay;
  state->delay = delay < 30 ? delay * 2 : 60;
  state->connected_at = 0;
  return delay;
}
#endif
