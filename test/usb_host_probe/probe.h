// Common output conventions of the probe firmwares, as understood by run.py:
// lines go to RTT, a line containing FAIL fails the run, END_OF_TEST ends it.
#ifndef PROBE_H_
#define PROBE_H_

#include <stdarg.h>
#include <stdio.h>
#include "pico/stdlib.h"

// Prints one line prefixed with the time in microseconds since boot.
static inline void __printflike(1, 2) log_line(const char *fmt, ...) {
  uint32_t now = time_us_32();
  char line[160];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(line, sizeof line, fmt, ap);
  va_end(ap);
  printf("[%9lu] %s\n", (unsigned long)now, line);
}

static inline void probe_end(void) {
  printf("END_OF_TEST\n");
  stdio_flush();
}

#endif
