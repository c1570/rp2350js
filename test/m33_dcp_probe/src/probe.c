/*
 * Dumps the raw DCP state of an RP2350A so the emulator's register-level model can be
 * checked against it.
 *
 * - The reciprocal and reciprocal square root seeds (RYMR, RXMQ) for the 4096 values of
 *   the top twelve mantissa bits, and for a sample with the lower mantissa bits set.
 * - RXVD for a set of operand classes.
 * - A snapshot of the whole state (xm, ym, efd, xvd, cmp, taken with the non-engaging
 *   peek instructions) after every DCP instruction of the canned add, multiply, divide,
 *   square root and conversion sequences, over a set of operands.
 *
 * Every line ends up in UART0 and USB CDC output; a run ends with "--- done ---" and
 * repeats every 2 s.
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>

#include "pico/stdio_usb.h"
#include "pico/stdlib.h"

typedef uint64_t u64;
typedef uint32_t u32;

void t_rymr(u64 y, u32 *out);
void t_rxmq(u64 x, u32 *out);
u32 t_engaged(void);
u32 t_rxvd(u64 x);
u32 t_trace_dadd(u64 x, u64 y, u32 *out);
u32 t_trace_dmul(u64 x, u64 y, u32 *out);
u32 t_trace_ddiv(u64 x, u64 y, u32 *out);
u32 t_trace_dsqrt(u64 x, u32 *out);
u32 t_trace_i2d(int32_t x, u32 *out);
u32 t_trace_d2i(u64 x, u32 *out);
u32 t_trace_d2i_r(u64 x, u32 *out);
u64 p_dadd(u64 a, u64 b);
u64 p_dsub(u64 a, u64 b);
u64 p_dmul(u64 a, u64 b);
u64 p_ddiv(u64 a, u64 b);
u64 p_dsqrt(u64 a);
u32 p_d2f(u64 a);
u64 p_f2d(u32 a);
u32 p_fadd(u32 a, u32 b);
u32 p_fsub(u32 a, u32 b);
u32 p_fmul(u32 a, u32 b);
u32 p_fdiv(u32 a, u32 b);
u32 p_fsqrt(u32 a);

#ifndef PROBE_PART
#define PROBE_PART 0
#endif

// The first eight cover the operand classes; the rest add rounding and range cases.
static const u64 values[] = {
    0x3ff0000000000000ull, // 1
    0xbff0000000000000ull, // -1
    0x0000000000000000ull, // 0
    0x7ff0000000000000ull, // inf
    0x7ff8000000000000ull, // NaN
    0x0000000000000001ull, // smallest denormal
    0x3ff8000000000000ull, // 1.5
    0xc002000000000000ull, // -2.25
    0x8000000000000000ull, // -0
    0xfff0000000000000ull, // -inf
    0x7ff0000000000001ull, // signalling NaN
    0x3fb999999999999aull, // 0.1
    0x0010000000000000ull, // smallest normal
    0x7fefffffffffffffull, // largest finite
};

// printf makes one slow USB transfer per call, so lines are collected and written in
// blocks.
static char out_buf[4096];
static unsigned out_len;

static void flush_out(void) {
    fwrite(out_buf, 1, out_len, stdout);
    fflush(stdout);
    out_len = 0;
}

static void emit(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(out_buf + out_len, sizeof(out_buf) - out_len, fmt, ap);
    va_end(ap);
    if (n >= (int)(sizeof(out_buf) - out_len)) {
        // The line did not fit: write what was there before it, then format it again.
        out_buf[out_len] = 0;
        flush_out();
        va_start(ap, fmt);
        n = vsnprintf(out_buf, sizeof(out_buf), fmt, ap);
        va_end(ap);
    }
    out_len += n;
    if (out_len > sizeof(out_buf) - 256) flush_out();
}

// One line per snapshot: the operation, operand indexes (into the values table, which is
// printed first), the step, then xm, ym, efd (low word first), xvd and cmp.
static void print_snapshots(const char *tag, int xi, int yi, const u32 *s, u32 n) {
    for (u32 k = 0; k < n; k++) {
        const u32 *p = s + k * 8;
        emit("%s %d %d %u %08lx%08lx %08lx%08lx %08lx %08lx %08lx %08lx\n", tag, xi, yi, (unsigned)k,
             (unsigned long)p[1], (unsigned long)p[0], (unsigned long)p[3], (unsigned long)p[2], (unsigned long)p[4],
             (unsigned long)p[5], (unsigned long)p[6], (unsigned long)p[7]);
    }
}

// The seeds for the 4096 values of the top twelve mantissa bits with the lower bits
// clear, then for every 64th one with the lower bits set.
static void seed_table(const char *name, int variant) {
    u32 out[2];
    for (u32 i = 0; i < 4096; i += 16) {
        emit("%s %03lx:", name, (unsigned long)i);
        for (u32 j = i; j < i + 16; j++) {
            u64 mant = (u64)j << 40;
            if (variant == 0) {
                t_rymr((1023ull << 52) | mant, out);
            } else {
                t_rxmq(((u64)(1023 + variant - 1) << 52) | mant, out);
            }
            emit(" %08lx", (unsigned long)out[0]);
        }
        emit("\n");
    }
    emit("%s low-bits-set:", name);
    for (u32 j = 0; j < 4096; j += 64) {
        u64 mant = ((u64)j << 40) | 0xffffffffffull;
        if (variant == 0) {
            t_rymr((1023ull << 52) | mant, out);
        } else {
            t_rxmq(((u64)(1023 + variant - 1) << 52) | mant, out);
        }
        emit(" %08lx", (unsigned long)out[0]);
    }
    emit("\n");
}

static void seeds(void) {
    u32 out[2];
    // The seed does not depend on the exponent
    for (int e = 0; e < 3; e++) {
        static const u32 exps[] = {1000, 1023, 1100};
        t_rymr(((u64)exps[e] << 52) | (0x123ull << 40), out);
        emit("RYMR exp %u: %08lx %08lx\n", (unsigned)exps[e], (unsigned long)out[0], (unsigned long)out[1]);
        t_rxmq(((u64)exps[e] << 52) | (0x123ull << 40), out);
        emit("RXMQ exp %u: %08lx %08lx\n", (unsigned)exps[e], (unsigned long)out[0], (unsigned long)out[1]);
    }
    seed_table("RYMR", 0);
    seed_table("RXMQ0", 1);
    seed_table("RXMQ1", 2);
}

static void traces(void) {
    u32 snaps[32 * 8];
    u32 n;
    for (unsigned i = 0; i < count_of(values); i++) emit("V %u %016llx\n", i, values[i]);
    emit("PCMP idle/engaged/after RDDA: %03lx\n", (unsigned long)t_engaged());
    for (unsigned i = 0; i < count_of(values); i++) {
        emit("RXVD %u: %08lx\n", i, (unsigned long)t_rxvd(values[i]));
    }
    for (unsigned i = 0; i < 8; i++) {
        for (unsigned j = 0; j < 8; j++) {
            n = t_trace_dadd(values[i], values[j], snaps);
            print_snapshots("dadd", i, j, snaps, n);
        }
    }
    for (unsigned i = 0; i < 6; i++) {
        for (unsigned j = 0; j < 6; j++) {
            n = t_trace_dmul(values[i], values[j], snaps);
            print_snapshots("dmul", i, j, snaps, n);
        }
    }
    for (unsigned i = 0; i < 4; i++) {
        for (unsigned j = 0; j < 4; j++) {
            n = t_trace_ddiv(values[i], values[j], snaps);
            print_snapshots("ddiv", i, j, snaps, n);
        }
    }
    for (unsigned i = 0; i < count_of(values); i++) {
        n = t_trace_dsqrt(values[i], snaps);
        print_snapshots("dsqrt", i, 0, snaps, n);
        n = t_trace_d2i(values[i], snaps);
        print_snapshots("d2i", i, 0, snaps, n);
        n = t_trace_d2i_r(values[i], snaps);
        print_snapshots("d2i_r", i, 0, snaps, n);
    }
    static const int32_t ints[] = {0, 1, -1, 12345, -2147483647 - 1, 2147483647};
    for (unsigned i = 0; i < count_of(ints); i++) {
        n = t_trace_i2d(ints[i], snaps);
        print_snapshots("i2d", (int)ints[i], 0, snaps, n);
    }
}

// Results on NaN, infinity, zero and denormal operands: payload handling, the sign of
// NaNs and flushing.
static void specials(void) {
    static const u64 d[] = {
        0x7ff8000000000000ull, 0xfff8000000000001ull, 0x7ff0000000000001ull, 0x7ffc000000000000ull,
        0x3ff0000000000000ull, 0xbff0000000000000ull, 0x7ff0000000000000ull, 0xfff0000000000000ull,
        0x0000000000000000ull, 0x8000000000000000ull, 0x0000000000000001ull, 0x000fffffffffffffull,
        0x0010000000000000ull, 0x7fefffffffffffffull,
    };
    static const u32 f[] = {
        0x7fc00000, 0xffc00001, 0x7f800001, 0x7fe00000, 0x3f800000, 0xbf800000, 0x7f800000,
        0xff800000, 0x00000000, 0x80000000, 0x00000001, 0x007fffff, 0x00800000, 0x7f7fffff,
    };
    for (unsigned i = 0; i < count_of(d); i++) {
        for (unsigned j = 0; j < count_of(d); j++) {
            emit("D %u %u: add %016llx sub %016llx mul %016llx div %016llx\n", i, j, p_dadd(d[i], d[j]),
                 p_dsub(d[i], d[j]), p_dmul(d[i], d[j]), p_ddiv(d[i], d[j]));
        }
        emit("D %u: sqrt %016llx d2f %08lx\n", i, p_dsqrt(d[i]), (unsigned long)p_d2f(d[i]));
    }
    for (unsigned i = 0; i < count_of(f); i++) {
        for (unsigned j = 0; j < count_of(f); j++) {
            emit("F %u %u: add %08lx sub %08lx mul %08lx div %08lx\n", i, j, (unsigned long)p_fadd(f[i], f[j]),
                 (unsigned long)p_fsub(f[i], f[j]), (unsigned long)p_fmul(f[i], f[j]),
                 (unsigned long)p_fdiv(f[i], f[j]));
        }
        emit("F %u: sqrt %08lx f2d %016llx\n", i, (unsigned long)p_fsqrt(f[i]), p_f2d(f[i]));
    }
}

int main(void) {
    stdio_init_all();
    while (true) {
        // Give a USB host time to open the port; UART-only runs go on after the timeout.
        for (int i = 0; i < 100 && !stdio_usb_connected(); i++) sleep_ms(50);
        sleep_ms(500);
        emit("--- DCP probe ---\n");
#if PROBE_PART == 0
        traces();
        seeds();
#else
        specials();
#endif
        emit("--- done ---\n");
        flush_out();
        sleep_ms(2000);
    }
}
