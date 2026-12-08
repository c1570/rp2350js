/*
 * Checks the RP2350 double-precision coprocessor (DCP) through the pico-sdk canned
 * sequences, so the same output can be compared between an RP2350A and the emulator.
 *
 * - Random operands for every canned operation, compared bit for bit against
 *   references that do not use the DCP: libgcc's soft-float routines (reachable as
 *   __real___aeabi_* because pico_double wraps them), the single-precision FPU, and
 *   integer code. Operands are kept away from the denormal range. The per-operation
 *   hash covers the DCP results, so two runs can be compared even where no
 *   reference exists (the _fast variants are not correctly rounded).
 * - Edge operands (zeros, denormals, infinities, NaNs, halfway cases, integer
 *   limits). Every result that differs from the reference is printed, which shows how
 *   the DCP treats denormals, NaNs and conversions out of range.
 * - Raw intermediate values (reciprocal and square root seeds, register contents,
 *   status, the engaged flag).
 * - The SDK's own wrappers, including fma, and an interrupt handler that uses doubles
 *   while the main loop is in the middle of canned sequences, which exercises the
 *   engaged flag and the state save and restore.
 *
 * Every line ends up in UART0 and USB CDC output; a run ends with "--- done ---" and
 * repeats every 5 s.
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "hardware/irq.h"
#include "hardware/timer.h"
#include "pico/stdlib.h"

typedef uint64_t u64;
typedef uint32_t u32;

// ---- DCP canned sequences (dcp_ops.S)
u64 t_dadd(u64 a, u64 b);
u64 t_dsub(u64 a, u64 b);
u64 t_dmul(u64 a, u64 b);
u64 t_ddiv(u64 a, u64 b);
u64 t_ddiv_fast(u64 a, u64 b);
u64 t_dsqrt(u64 a);
u64 t_dsqrt_fast(u64 a);
u32 t_dclassify(u64 a);
u32 t_dcmp(u64 a, u64 b);
u32 t_d2f(u64 a);
u32 t_d2i(u64 a);
u32 t_d2ui(u64 a);
u32 t_d2i_r(u64 a);
u32 t_d2ui_r(u64 a);
u64 t_i2d(u32 a);
u64 t_ui2d(u32 a);
u32 t_i2f(u32 a);
u32 t_ui2f(u32 a);
u32 t_fadd(u32 a, u32 b);
u32 t_fsub(u32 a, u32 b);
u32 t_fmul(u32 a, u32 b);
u32 t_fdiv(u32 a, u32 b);
u32 t_fdiv_fast(u32 a, u32 b);
u32 t_fsqrt(u32 a);
u32 t_fsqrt_fast(u32 a);
u32 t_fclassify(u32 a);
u32 t_fcmp(u32 a, u32 b);
u64 t_fxprod(u32 a, u32 b);
u64 t_f2d(u32 a);
u32 t_f2i(u32 a);
u32 t_f2ui(u32 a);
u32 t_f2i_r(u32 a);
u32 t_f2ui_r(u32 a);
void t_probe_rymr(u64 y, u32 *out);
void t_probe_rxmq(u64 x, u32 *out);
void t_probe_state(u64 x, u64 y, u32 *out);
u32 t_probe_engaged(void);

// ---- libgcc soft-float references (base AAPCS: doubles travel in core registers)
u64 __real___aeabi_dadd(u64 a, u64 b);
u64 __real___aeabi_dsub(u64 a, u64 b);
u64 __real___aeabi_dmul(u64 a, u64 b);
u64 __real___aeabi_ddiv(u64 a, u64 b);
int __real___aeabi_dcmplt(u64 a, u64 b);
int __real___aeabi_dcmpeq(u64 a, u64 b);
int __real___aeabi_dcmpun(u64 a, u64 b);
u64 __real___aeabi_i2d(int32_t a);
u64 __real___aeabi_ui2d(u32 a);
int32_t __real___aeabi_d2iz(u64 a);
u32 __real___aeabi_d2uiz(u64 a);
u32 __real___aeabi_d2f(u64 a);
double __real_sqrt(double a);

static u64 dbits(double d) {
    u64 u;
    memcpy(&u, &d, 8);
    return u;
}
static double dval(u64 u) {
    double d;
    memcpy(&d, &u, 8);
    return d;
}
static u32 fbits(float f) {
    u32 u;
    memcpy(&u, &f, 4);
    return u;
}
static float fval(u32 u) {
    float f;
    memcpy(&f, &u, 4);
    return f;
}

// ---- references without the DCP

static u64 ref_dsqrt(u64 a) { return dbits(__real_sqrt(dval(a))); }

static u32 ref_fadd(u32 a, u32 b) {
    volatile float x = fval(a), y = fval(b);
    return fbits(x + y);
}
static u32 ref_fsub(u32 a, u32 b) {
    volatile float x = fval(a), y = fval(b);
    return fbits(x - y);
}
static u32 ref_fmul(u32 a, u32 b) {
    volatile float x = fval(a), y = fval(b);
    return fbits(x * y);
}
static u32 ref_fdiv(u32 a, u32 b) {
    volatile float x = fval(a), y = fval(b);
    return fbits(x / y);
}
static u32 ref_fsqrt(u32 a) {
    float r, x = fval(a);
    __asm__ volatile("vsqrt.f32 %0, %1" : "=t"(r) : "t"(x));
    return fbits(r);
}
static u32 ref_i2f(u32 a) {
    volatile int32_t i = (int32_t)a;
    return fbits((float)i);
}
static u32 ref_ui2f(u32 a) {
    volatile u32 i = a;
    return fbits((float)i);
}

/** Exact single to double conversion. */
static u64 ref_f2d(u32 a) {
    u64 sign = (u64)(a >> 31) << 63;
    u32 e = (a >> 23) & 0xff;
    u64 m = a & 0x7fffff;
    if (e == 0xff) return sign | 0x7ff0000000000000ull | (m << 29) | (m ? 1ull << 51 : 0);
    if (e == 0) {
        if (m == 0) return sign;
        e = 1;
        while (!(m & 0x800000)) {
            m <<= 1;
            e--;
        }
        m &= 0x7fffff;
    }
    return sign | ((u64)(e + 896) << 52) | (m << 29);
}

/** Double to 32-bit integer, truncating or rounding to nearest even, saturating; NaN gives 0. */
static u32 ref_d2int(u64 a, int is_unsigned, int round) {
    int negative = (int)(a >> 63);
    int e = (int)((a >> 52) & 0x7ff);
    u64 m = a & 0xfffffffffffffull;
    if (e == 0x7ff) {
        if (m) return 0;
        if (is_unsigned) return negative ? 0 : 0xffffffffu;
        return negative ? 0x80000000u : 0x7fffffffu;
    }
    if (e) m |= 1ull << 52;
    else e = 1;
    int shift = e - 1075;
    u64 ip;
    if (shift > 11) {
        ip = ~0ull >> 1;
    } else if (shift >= 0) {
        ip = m << shift;
    } else if (shift <= -64) {
        ip = 0;
    } else {
        ip = m >> -shift;
        u64 rem = m & ((1ull << -shift) - 1);
        u64 half = 1ull << (-shift - 1);
        if (round && (rem > half || (rem == half && (ip & 1)))) ip++;
    }
    if (is_unsigned) {
        if (negative) return 0;
        return ip > 0xffffffffull ? 0xffffffffu : (u32)ip;
    }
    if (negative) return ip >= 0x80000000ull ? 0x80000000u : (u32)(-(int64_t)ip);
    return ip > 0x7fffffffull ? 0x7fffffffu : (u32)ip;
}

static u32 ref_d2i_r(u64 a) { return ref_d2int(a, 0, 1); }
static u32 ref_d2ui_r(u64 a) { return ref_d2int(a, 1, 1); }
static u32 ref_d2i(u64 a) { return (u32)__real___aeabi_d2iz(a); }
static u32 ref_d2ui(u64 a) { return __real___aeabi_d2uiz(a); }
static u32 ref_f2i(u32 a) { return ref_d2int(ref_f2d(a), 0, 0); }
static u32 ref_f2ui(u32 a) { return ref_d2int(ref_f2d(a), 1, 0); }
static u32 ref_f2i_r(u32 a) { return ref_d2int(ref_f2d(a), 0, 1); }
static u32 ref_f2ui_r(u32 a) { return ref_d2int(ref_f2d(a), 1, 1); }
static u64 ref_fxprod(u32 a, u32 b) { return __real___aeabi_dmul(ref_f2d(a), ref_f2d(b)); }
static u64 ref_i2d(u32 a) { return __real___aeabi_i2d((int32_t)a); }

/** Expected RCMP flags: N (engaged), Z (equal), C (greater or equal), V (unordered). */
static u32 ref_dcmp(u64 a, u64 b) {
    if (__real___aeabi_dcmpun(a, b)) return 0x9;
    if (__real___aeabi_dcmpeq(a, b)) return 0xe;
    return __real___aeabi_dcmplt(a, b) ? 0x8 : 0xa;
}
static u32 ref_fcmp(u32 a, u32 b) {
    volatile float x = fval(a), y = fval(b);
    if (x != x || y != y) return 0x9;
    if (x == y) return 0xe;
    return x < y ? 0x8 : 0xa;
}

/** Expected classification flags: sign, zero (including denormals), infinity, NaN. */
static u32 ref_dclassify(u64 a) {
    u32 e = (a >> 52) & 0x7ff;
    u64 m = a & 0xfffffffffffffull;
    return (u32)(a >> 63) << 3 | (e == 0) << 2 | (e == 0x7ff && !m) << 1 | (e == 0x7ff && m);
}
static u32 ref_fclassify(u32 a) { return ref_dclassify(ref_f2d(a)); }

// ---- statistics

typedef struct {
    const char *name;
    u32 n, bad, hash;
} stat_t;

static void stat_begin(stat_t *s, const char *name) {
    s->name = name;
    s->n = s->bad = 0;
    s->hash = 2166136261u;
}

static void stat_hash(stat_t *s, u32 w) { s->hash = (s->hash ^ w) * 16777619u; }

static int is_nan64(u64 v) { return ((v >> 52) & 0x7ff) == 0x7ff && (v & 0xfffffffffffffull); }
static int is_nan32(u32 v) { return ((v >> 23) & 0xff) == 0xff && (v & 0x7fffff); }

static void stat_end(stat_t *s, int informational) {
    printf("%-14s %5lu vectors %5lu %s  hash %08lx\n", s->name, (unsigned long)s->n,
           (unsigned long)s->bad, informational ? "differ    " : "mismatches", (unsigned long)s->hash);
}

static int verbose_edges;

/** Record a 64-bit result; NaNs match any NaN. */
static void check64(stat_t *s, u64 a, u64 b, u64 dut, u64 ref) {
    s->n++;
    stat_hash(s, (u32)dut);
    stat_hash(s, (u32)(dut >> 32));
    if (dut == ref || (is_nan64(dut) && is_nan64(ref))) return;
    if (s->bad < 3 || verbose_edges)
        printf("  %s(%016llx, %016llx) = %016llx, expected %016llx\n", s->name, a, b, dut, ref);
    s->bad++;
}

static void check32(stat_t *s, u64 a, u64 b, u32 dut, u32 ref, int nan_is_float) {
    s->n++;
    stat_hash(s, dut);
    if (dut == ref || (nan_is_float && is_nan32(dut) && is_nan32(ref))) return;
    if (s->bad < 3 || verbose_edges)
        printf("  %s(%016llx, %016llx) = %08lx, expected %08lx\n", s->name, a, b, (unsigned long)dut,
               (unsigned long)ref);
    s->bad++;
}

// ---- operands

static u32 rng;

static void seed(const char *name) {
    rng = 0x9e3779b9u;
    while (*name) rng = (rng ^ (uint8_t)*name++) * 16777619u;
    if (!rng) rng = 1;
}

static u32 rnd(void) {
    rng ^= rng << 13;
    rng ^= rng >> 17;
    rng ^= rng << 5;
    return rng;
}

/** Random double with an unbiased exponent in [emin, emax] and some mantissas that stress rounding. */
static u64 rand_double(int emin, int emax) {
    u32 hi = rnd(), lo = rnd();
    int e = emin + (int)(rnd() % (u32)(emax - emin + 1));
    switch (rnd() & 15) {
    case 0:
        hi |= 0xfffff;
        lo = 0xffffffff;
        break;
    case 1:
        hi &= ~0xfffffu;
        lo = 0;
        break;
    case 2:
        lo &= 0xfffff000;
        break;
    default:
        break;
    }
    return ((u64)((hi & 0x800fffffu) | ((u32)(e + 1023) << 20)) << 32) | lo;
}

/** Second operand for an addition: of nearby magnitude, of a nearby exponent, or unrelated. */
static u64 add_partner(u64 a) {
    int ea = (int)((a >> 52) & 0x7ff) - 1023;
    switch (rnd() % 3) {
    case 0:
        return a ^ (rnd() & 0x3ff) ^ ((u64)(rnd() & 1) << 63);
    case 1:
        return rand_double(ea - 60, ea + 60);
    default:
        return rand_double(-100, 100);
    }
}

static u32 rand_float(int emin, int emax) {
    u32 w = rnd();
    int e = emin + (int)(rnd() % (u32)(emax - emin + 1));
    switch (rnd() & 15) {
    case 0:
        w |= 0x7fffff;
        break;
    case 1:
        w &= ~0x7fffffu;
        break;
    default:
        break;
    }
    return (w & 0x807fffffu) | ((u32)(e + 127) << 23);
}

static u32 float_add_partner(u32 a) {
    int ea = (int)((a >> 23) & 0xff) - 127;
    switch (rnd() % 3) {
    case 0:
        return a ^ (rnd() & 0x3f) ^ (rnd() & 0x80000000u);
    case 1:
        return rand_float(ea - 30, ea + 30);
    default:
        return rand_float(-40, 40);
    }
}

/** Random integer, biased towards the ends of the range and small magnitudes. */
static u32 rand_int(void) {
    u32 w = rnd();
    switch (rnd() & 3) {
    case 0:
        return w >> (rnd() & 31);
    case 1:
        return (u32)-(int32_t)(w >> (rnd() & 31));
    default:
        return w;
    }
}

/** Random double around the 32-bit integer range, with halfway cases. */
static u64 rand_conv_double(void) {
    if ((rnd() & 3) == 0) {
        int32_t i = (int32_t)rand_int();
        return __real___aeabi_dadd(__real___aeabi_i2d(i), dbits((rnd() & 1) ? 0.5 : -0.5));
    }
    return rand_double(-3, 33);
}

#define N_RANDOM 4096

// ---- random-operand checks

typedef u64 (*dbin_fn)(u64, u64);
typedef u32 (*fbin_fn)(u32, u32);

static void random_dbin(const char *name, dbin_fn dut, dbin_fn ref, int add_like, int info) {
    stat_t s;
    stat_begin(&s, name);
    seed(name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-400, 400);
        u64 b = add_like ? add_partner(a) : rand_double(-400, 400);
        check64(&s, a, b, dut(a, b), ref(a, b));
    }
    stat_end(&s, info);
}

static void random_fbin(const char *name, fbin_fn dut, fbin_fn ref, int add_like, int info) {
    stat_t s;
    stat_begin(&s, name);
    seed(name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-50, 50);
        u32 b = add_like ? float_add_partner(a) : rand_float(-50, 50);
        check32(&s, a, b, dut(a, b), ref(a, b), 1);
    }
    stat_end(&s, info);
}

static void random_checks(void) {
    stat_t s;
    printf("random operands:\n");
    random_dbin("dadd", t_dadd, __real___aeabi_dadd, 1, 0);
    random_dbin("dsub", t_dsub, __real___aeabi_dsub, 1, 0);
    random_dbin("dmul", t_dmul, __real___aeabi_dmul, 0, 0);
    random_dbin("ddiv", t_ddiv, __real___aeabi_ddiv, 0, 0);
    random_dbin("ddiv_fast", t_ddiv_fast, __real___aeabi_ddiv, 0, 1);

    stat_begin(&s, "dsqrt");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-400, 400) & ~(1ull << 63);
        check64(&s, a, 0, t_dsqrt(a), ref_dsqrt(a));
    }
    stat_end(&s, 0);
    stat_begin(&s, "dsqrt_fast");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-400, 400) & ~(1ull << 63);
        check64(&s, a, 0, t_dsqrt_fast(a), ref_dsqrt(a));
    }
    stat_end(&s, 1);

    stat_begin(&s, "dcmp");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-10, 10);
        u64 b = (rnd() & 3) == 0 ? a ^ ((u64)(rnd() & 1) << 63) : add_partner(a);
        check32(&s, a, b, t_dcmp(a, b) >> 28, ref_dcmp(a, b), 0);
    }
    stat_end(&s, 0);

    random_fbin("fadd", t_fadd, ref_fadd, 1, 0);
    random_fbin("fsub", t_fsub, ref_fsub, 1, 0);
    random_fbin("fmul", t_fmul, ref_fmul, 0, 0);
    random_fbin("fdiv", t_fdiv, ref_fdiv, 0, 0);
    random_fbin("fdiv_fast", t_fdiv_fast, ref_fdiv, 0, 1);

    stat_begin(&s, "fsqrt");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-50, 50) & 0x7fffffffu;
        check32(&s, a, 0, t_fsqrt(a), ref_fsqrt(a), 1);
    }
    stat_end(&s, 0);
    stat_begin(&s, "fsqrt_fast");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-50, 50) & 0x7fffffffu;
        check32(&s, a, 0, t_fsqrt_fast(a), ref_fsqrt(a), 1);
    }
    stat_end(&s, 1);

    stat_begin(&s, "fcmp");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-10, 10);
        u32 b = (rnd() & 3) == 0 ? a ^ (rnd() & 0x80000000u) : float_add_partner(a);
        check32(&s, a, b, t_fcmp(a, b) >> 28, ref_fcmp(a, b), 0);
    }
    stat_end(&s, 0);

    stat_begin(&s, "fxprod");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-50, 50), b = rand_float(-50, 50);
        check64(&s, a, b, t_fxprod(a, b), ref_fxprod(a, b));
    }
    stat_end(&s, 0);

    stat_begin(&s, "f2d");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_float(-126, 127);
        check64(&s, a, 0, t_f2d(a), ref_f2d(a));
    }
    stat_end(&s, 0);
    stat_begin(&s, "d2f");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-120, 120);
        check32(&s, a, 0, t_d2f(a), __real___aeabi_d2f(a), 1);
    }
    stat_end(&s, 0);

    stat_begin(&s, "i2d");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_int();
        check64(&s, a, 0, t_i2d(a), ref_i2d(a));
    }
    stat_end(&s, 0);
    stat_begin(&s, "ui2d");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_int();
        check64(&s, a, 0, t_ui2d(a), __real___aeabi_ui2d(a));
    }
    stat_end(&s, 0);
    stat_begin(&s, "i2f");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_int();
        check32(&s, a, 0, t_i2f(a), ref_i2f(a), 1);
    }
    stat_end(&s, 0);
    stat_begin(&s, "ui2f");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u32 a = rand_int();
        check32(&s, a, 0, t_ui2f(a), ref_ui2f(a), 1);
    }
    stat_end(&s, 0);

    static const struct {
        const char *name;
        u32 (*dut)(u64);
        u32 (*ref)(u64);
    } d2int[] = {
        {"d2i", t_d2i, ref_d2i},
        {"d2ui", t_d2ui, ref_d2ui},
        {"d2i_r", t_d2i_r, ref_d2i_r},
        {"d2ui_r", t_d2ui_r, ref_d2ui_r},
    };
    for (unsigned k = 0; k < count_of(d2int); k++) {
        stat_begin(&s, d2int[k].name);
        seed(s.name);
        for (int i = 0; i < N_RANDOM; i++) {
            u64 a = rand_conv_double();
            check32(&s, a, 0, d2int[k].dut(a), d2int[k].ref(a), 0);
        }
        stat_end(&s, 0);
    }
    static const struct {
        const char *name;
        u32 (*dut)(u32);
        u32 (*ref)(u32);
    } f2int[] = {
        {"f2i", t_f2i, ref_f2i},
        {"f2ui", t_f2ui, ref_f2ui},
        {"f2i_r", t_f2i_r, ref_f2i_r},
        {"f2ui_r", t_f2ui_r, ref_f2ui_r},
    };
    for (unsigned k = 0; k < count_of(f2int); k++) {
        stat_begin(&s, f2int[k].name);
        seed(s.name);
        for (int i = 0; i < N_RANDOM; i++) {
            u32 a = __real___aeabi_d2f(rand_conv_double());
            check32(&s, a, 0, f2int[k].dut(a), f2int[k].ref(a), 0);
        }
        stat_end(&s, 0);
    }
}

// ---- edge operands

static const u64 edge_doubles[] = {
    0x0000000000000000ull, // +0
    0x8000000000000000ull, // -0
    0x0000000000000001ull, // smallest denormal
    0x800fffffffffffffull, // largest negative denormal
    0x0010000000000000ull, // smallest normal
    0x0010000000000001ull,
    0x3fe0000000000000ull, // 0.5
    0x3fdfffffffffffffull, // largest below 0.5
    0x3ff0000000000000ull, // 1
    0xbff0000000000000ull, // -1
    0x3ff0000000000001ull,
    0x3ff8000000000000ull, // 1.5
    0x4004000000000000ull, // 2.5
    0xc004000000000000ull, // -2.5
    0x41dfffffffc00000ull, // 2^31 - 1
    0x41dfffffffe00000ull, // 2^31 - 0.5
    0x41e0000000000000ull, // 2^31
    0xc1e0000000000000ull, // -2^31
    0xc1e0000000100000ull, // -2^31 - 0.5
    0xc1e0000000200000ull, // -2^31 - 1
    0x41efffffffe00000ull, // 2^32 - 1
    0x41f0000000000000ull, // 2^32
    0x7fefffffffffffffull, // largest normal
    0xffefffffffffffffull,
    0x7ff0000000000000ull, // +inf
    0xfff0000000000000ull, // -inf
    0x7ff8000000000000ull, // quiet NaN
    0x7ff0000000000001ull, // signalling NaN
    0xfff8000000001234ull, // negative NaN with payload
};

static const u32 edge_floats[] = {
    0x00000000, 0x80000000, 0x00000001, 0x807fffff, 0x00800000, 0x3f000000, 0x3f800000, 0xbf800000,
    0x3fc00000, 0x40200000, 0xc0200000, 0x4effffff, 0x4f000000, 0xcf000000, 0x4f7fffff, 0x4f800000,
    0x7f7fffff, 0x7f800000, 0xff800000, 0x7fc00000, 0x7f800001, 0xffc01234,
};

static void edge_checks(void) {
    stat_t s;
    const unsigned nd = count_of(edge_doubles), nf = count_of(edge_floats);
    printf("edge operands (each difference from the reference is listed):\n");
    verbose_edges = 1;

    static const struct {
        const char *name;
        dbin_fn dut, ref;
    } dbin[] = {
        {"dadd", t_dadd, __real___aeabi_dadd},
        {"dsub", t_dsub, __real___aeabi_dsub},
        {"dmul", t_dmul, __real___aeabi_dmul},
        {"ddiv", t_ddiv, __real___aeabi_ddiv},
    };
    for (unsigned k = 0; k < count_of(dbin); k++) {
        stat_begin(&s, dbin[k].name);
        for (unsigned i = 0; i < nd; i++)
            for (unsigned j = 0; j < nd; j++)
                check64(&s, edge_doubles[i], edge_doubles[j], dbin[k].dut(edge_doubles[i], edge_doubles[j]),
                        dbin[k].ref(edge_doubles[i], edge_doubles[j]));
        stat_end(&s, 1);
    }
    stat_begin(&s, "dcmp");
    for (unsigned i = 0; i < nd; i++)
        for (unsigned j = 0; j < nd; j++)
            check32(&s, edge_doubles[i], edge_doubles[j], t_dcmp(edge_doubles[i], edge_doubles[j]) >> 28,
                    ref_dcmp(edge_doubles[i], edge_doubles[j]), 0);
    stat_end(&s, 1);

    static const struct {
        const char *name;
        u32 (*dut)(u64);
        u32 (*ref)(u64);
    } dunary32[] = {
        {"dclassify", t_dclassify, ref_dclassify}, {"d2f", t_d2f, __real___aeabi_d2f},
        {"d2i", t_d2i, ref_d2i},                   {"d2ui", t_d2ui, ref_d2ui},
        {"d2i_r", t_d2i_r, ref_d2i_r},             {"d2ui_r", t_d2ui_r, ref_d2ui_r},
    };
    for (unsigned k = 0; k < count_of(dunary32); k++) {
        stat_begin(&s, dunary32[k].name);
        for (unsigned i = 0; i < nd; i++) {
            u32 dut = dunary32[k].dut(edge_doubles[i]);
            check32(&s, edge_doubles[i], 0, k == 0 ? dut >> 28 : dut, dunary32[k].ref(edge_doubles[i]), k == 1);
        }
        stat_end(&s, 1);
    }
    stat_begin(&s, "dsqrt");
    for (unsigned i = 0; i < nd; i++) check64(&s, edge_doubles[i], 0, t_dsqrt(edge_doubles[i]), ref_dsqrt(edge_doubles[i]));
    stat_end(&s, 1);

    static const struct {
        const char *name;
        fbin_fn dut, ref;
    } fbin[] = {
        {"fadd", t_fadd, ref_fadd},
        {"fsub", t_fsub, ref_fsub},
        {"fmul", t_fmul, ref_fmul},
        {"fdiv", t_fdiv, ref_fdiv},
    };
    for (unsigned k = 0; k < count_of(fbin); k++) {
        stat_begin(&s, fbin[k].name);
        for (unsigned i = 0; i < nf; i++)
            for (unsigned j = 0; j < nf; j++)
                check32(&s, edge_floats[i], edge_floats[j], fbin[k].dut(edge_floats[i], edge_floats[j]),
                        fbin[k].ref(edge_floats[i], edge_floats[j]), 1);
        stat_end(&s, 1);
    }
    static const struct {
        const char *name;
        u32 (*dut)(u32);
        u32 (*ref)(u32);
    } funary32[] = {
        {"fclassify", t_fclassify, ref_fclassify}, {"fsqrt", t_fsqrt, ref_fsqrt},
        {"f2i", t_f2i, ref_f2i},                   {"f2ui", t_f2ui, ref_f2ui},
        {"f2i_r", t_f2i_r, ref_f2i_r},             {"f2ui_r", t_f2ui_r, ref_f2ui_r},
    };
    for (unsigned k = 0; k < count_of(funary32); k++) {
        stat_begin(&s, funary32[k].name);
        for (unsigned i = 0; i < nf; i++) {
            u32 dut = funary32[k].dut(edge_floats[i]);
            check32(&s, edge_floats[i], 0, k == 0 ? dut >> 28 : dut, funary32[k].ref(edge_floats[i]), k == 1);
        }
        stat_end(&s, 1);
    }
    stat_begin(&s, "f2d");
    for (unsigned i = 0; i < nf; i++) check64(&s, edge_floats[i], 0, t_f2d(edge_floats[i]), ref_f2d(edge_floats[i]));
    stat_end(&s, 1);
    verbose_edges = 0;
}

// ---- raw intermediate values

static void probes(void) {
    static const u64 seeds[] = {0x3ff0000000000000ull, 0x3ff0000000000001ull, 0x3ff4000000000000ull,
                                0x3ff8000000000000ull, 0x3fffffffffffffffull, 0x4000000000000000ull,
                                0x4008000000000000ull, 0x3fe0000000000000ull};
    u32 out[7];
    printf("probes:\n");
    for (unsigned i = 0; i < count_of(seeds); i++) {
        t_probe_rymr(seeds[i], out);
        printf("  RYMR %016llx: %08lx %08lx", seeds[i], (unsigned long)out[0], (unsigned long)out[1]);
        t_probe_rxmq(seeds[i], out);
        printf("   RXMQ: %08lx %08lx\n", (unsigned long)out[0], (unsigned long)out[1]);
    }
    static const u64 pairs[][2] = {
        {0x3ff8000000000000ull, 0xc002000000000000ull}, // 1.5, -2.25
        {0x3ff0000000000000ull, 0x3ff0000000000000ull}, // 1, 1
        {0x0000000000000000ull, 0x7ff8000000000000ull}, // 0, NaN
        {0xfff0000000000000ull, 0x0000000000000001ull}, // -inf, smallest denormal
    };
    for (unsigned i = 0; i < count_of(pairs); i++) {
        t_probe_state(pairs[i][0], pairs[i][1], out);
        printf("  state %016llx %016llx: xm %08lx%08lx ym %08lx%08lx efd %08lx %08lx rcmp %08lx\n", pairs[i][0],
               pairs[i][1], (unsigned long)out[1], (unsigned long)out[0], (unsigned long)out[3],
               (unsigned long)out[2], (unsigned long)out[5], (unsigned long)out[4], (unsigned long)out[6]);
    }
    printf("  RXVD of 1.0: %08lx\n", (unsigned long)t_dclassify(0x3ff0000000000000ull));
    printf("  PCMP idle/engaged/after RDDA: %03lx\n", (unsigned long)t_probe_engaged());
}

// ---- SDK wrappers and fma

/** Double with the low 27 mantissa bits clear, so the product of two of them is exact. */
static u64 rand_short_double(int emin, int emax) { return rand_double(emin, emax) & ~0x7ffffffull; }

static void sdk_checks(void) {
    stat_t s;
    volatile double x, y;
    printf("SDK wrappers:\n");

    stat_begin(&s, "sdk_dops");
    seed(s.name);
    for (int i = 0; i < N_RANDOM / 4; i++) {
        u64 a = rand_double(-200, 200), b = add_partner(a);
        x = dval(a);
        y = dval(b);
        check64(&s, a, b, dbits(x + y), t_dadd(a, b));
        check64(&s, a, b, dbits(x - y), t_dsub(a, b));
        check64(&s, a, b, dbits(x * y), t_dmul(a, b));
        check64(&s, a, b, dbits(x / y), t_ddiv(a, b));
        check64(&s, a, 0, dbits(sqrt(fabs(x))), t_dsqrt(a & ~(1ull << 63)));
        check32(&s, a, b, x < y, (t_dcmp(b, a) >> 28) == 0xa, 0);
        check32(&s, a, 0, fbits((float)x), t_d2f(a), 1);
    }
    stat_end(&s, 0);

    // fma with an exact product, so adding the product with libgcc gives the reference
    stat_begin(&s, "fma_exact");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_short_double(-100, 100), b = rand_short_double(-100, 100);
        u64 p = __real___aeabi_dmul(a, b);
        int ep = (int)((p >> 52) & 0x7ff) - 1023;
        u64 c;
        switch (rnd() & 3) {
        case 0:
            c = p ^ (1ull << 63) ^ (rnd() & 0xff); // near cancellation
            break;
        case 1:
            c = p ^ (1ull << 63);
            break;
        case 2:
            c = rand_double(ep - 120, ep + 120);
            break;
        default:
            c = rand_double(ep - 5, ep + 5);
            break;
        }
        u64 dut = dbits(fma(dval(a), dval(b), dval(c)));
        check64(&s, a, c, dut, __real___aeabi_dadd(p, c));
    }
    stat_end(&s, 0);

    stat_begin(&s, "fma_general");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-100, 100), b = rand_double(-100, 100);
        u64 c = rand_double(-200, 200);
        u64 r = dbits(fma(dval(a), dval(b), dval(c)));
        s.n++;
        stat_hash(&s, (u32)r);
        stat_hash(&s, (u32)(r >> 32));
    }
    stat_end(&s, 1);
}

// ---- state save and restore under interrupts

#define STRESS_ALARM 0
static volatile u32 irq_count, irq_engaged, irq_bad_engaged;
static volatile u32 irq_bad[4];
static volatile double irq_a = 1.2345, irq_b = 6.789, irq_c = -0.5;
static u64 irq_expect[4];

/** PCMP: bit 31 is the engaged flag. */
static inline u32 dcp_engaged(void) {
    u32 v;
    __asm__ volatile("mrc2 p4, #0, %0, c0, c0, #1" : "=r"(v));
    return v >> 31;
}

static void stress_irq(void) {
    hw_clear_bits(&timer_hw->intr, 1u << STRESS_ALARM);
    u32 engaged = dcp_engaged();
    // Uses the SDK wrappers, which save and restore a DCP that the main loop left engaged
    double p = irq_a * irq_b;
    double q = p + irq_c;
    double r = sqrt(q);
    double d = r / irq_b;
    u64 got[4] = {dbits(p), dbits(q), dbits(r), dbits(d)};
    for (int i = 0; i < 4; i++) {
        if (got[i] != irq_expect[i]) {
            irq_bad[i]++;
            if (engaged) irq_bad_engaged++;
            break;
        }
    }
    irq_engaged += engaged;
    irq_count++;
    timer_hw->alarm[STRESS_ALARM] = timer_hw->timerawl + 3 + (irq_count & 7);
}

static void interrupt_checks(void) {
    stat_t s;
    irq_expect[0] = __real___aeabi_dmul(dbits(irq_a), dbits(irq_b));
    irq_expect[1] = __real___aeabi_dadd(irq_expect[0], dbits(irq_c));
    irq_expect[2] = dbits(__real_sqrt(dval(irq_expect[1])));
    irq_expect[3] = __real___aeabi_ddiv(irq_expect[2], dbits(irq_b));
    irq_count = irq_engaged = irq_bad_engaged = 0;
    for (int i = 0; i < 4; i++) irq_bad[i] = 0;

    hardware_alarm_claim(STRESS_ALARM);
    irq_set_exclusive_handler(TIMER0_IRQ_0 + STRESS_ALARM, stress_irq);
    hw_set_bits(&timer_hw->inte, 1u << STRESS_ALARM);
    irq_set_enabled(TIMER0_IRQ_0 + STRESS_ALARM, true);
    timer_hw->alarm[STRESS_ALARM] = timer_hw->timerawl + 10;

    stat_begin(&s, "irq_main");
    seed(s.name);
    for (int i = 0; i < N_RANDOM; i++) {
        u64 a = rand_double(-200, 200), b = rand_double(-200, 200);
        check64(&s, a, b, t_ddiv(a, b), __real___aeabi_ddiv(a, b));
        check64(&s, a, b, t_dmul(a, b), __real___aeabi_dmul(a, b));
        check64(&s, a, 0, t_dsqrt(a & ~(1ull << 63)), ref_dsqrt(a & ~(1ull << 63)));
    }

    irq_set_enabled(TIMER0_IRQ_0 + STRESS_ALARM, false);
    hw_clear_bits(&timer_hw->inte, 1u << STRESS_ALARM);
    irq_remove_handler(TIMER0_IRQ_0 + STRESS_ALARM, stress_irq);
    hardware_alarm_unclaim(STRESS_ALARM);

    s.hash = 0; // the interleaving differs from run to run
    stat_end(&s, 0);
    printf("irq_handler    %5lu calls, %lu with the DCP engaged; mismatches in dmul %lu, dadd %lu, sqrt %lu, ddiv %lu"
           " (%lu with the DCP engaged)\n",
           (unsigned long)irq_count, (unsigned long)irq_engaged, (unsigned long)irq_bad[0], (unsigned long)irq_bad[1],
           (unsigned long)irq_bad[2], (unsigned long)irq_bad[3], (unsigned long)irq_bad_engaged);
}

int main(void) {
    stdio_init_all();
    while (true) {
        printf("--- DCP check ---\n");
        printf("printf: %.17g %f %e\n", 0.1, 3.25, -1.5e-7);
        random_checks();
        edge_checks();
        probes();
        sdk_checks();
        interrupt_checks();
        printf("--- done ---\n");
        sleep_ms(5000);
    }
}
