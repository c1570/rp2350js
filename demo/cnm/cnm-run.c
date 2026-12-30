// C port of cnm-run.ts: a co-simulation of the chips of a Commodore 64 built from
// RP2040/RP2350 microcontrollers ("cnm64"), wired together via a virtual GPIO bus, and
// optionally of the p64oFloppy disk drive on its IEC lines. The SID is optional, too.
//
// Build: gcc -O3 -ffp-contract=off -o demo/cnm/cnm-run demo/cnm/cnm-run.c -lm -lz
//
// demo/cnm/cnm-run [--sid <cnm64_sid.hex>] [--floppy <p64ofloppy.hex>] [--type 'LOAD"$",8\r']
// adds the SID and the drive, and types once the C64 waits for input (\r is the Return key).
//
// demo/cnm/cnm-run --record <file> [--seconds 10] [--interval-ms 1]
// writes a recording for the debug page (FORMAT.md): firmware, snapshots and video
// frames. Ctrl-C ends it early; --seconds 0 stores just the firmware.

#include "../../build/transpile/rp2350js-c.h"
#include "cnm-recording.h"

#include <inttypes.h>
#include <signal.h>
#include <string.h>

#define NUM_CHIPS 7 // with FLOPPY and SID, which may be missing
#define MAX_BUS_CHIPS 6
#define MAIN 0
#define CIA1 3
#define CIA2 4
#define FLOPPY 5
#define SID 6
#define PIN_COUNT 9
#define MAIN_LOOP_STATS_CAP 1000
#define VIC_LOOP_STATS_CAP 1000
#define LOG_RING_CAP 5000

#define RP2350_ENTRY_PC 0x10000036u
#define RP2040_ENTRY_PC 0x10000000u
#define MAIN_HZ 400000000.0
#define FULL_SNAPSHOT_EVERY 50 // the snapshots in between are stored as changes

#define RP2350_SRAM_BYTES ((256 * 2 + 8) * 1024)

// ─── Chip abstraction ───────────────────────────────────────────────────
// Only 2 concrete chip kinds, both statically known — a tagged
// union with small inline dispatch helpers is simpler than a vtable here.
typedef struct {
  bool isRp2040;
  union {
    RP2040* rp2040;
    RP2350* rp2350;
  } u;
  const char* name;
  const char* hexPath;
  char tag[2][32]; // mcu_tags[mcuNumber][coreNumber], written by on_trace()
} Chip;

static Chip chips[NUM_CHIPS];
// The chips on the bus. The optional one comes last and only counts if it is there.
static const int bus_chips[MAX_BUS_CHIPS] = {MAIN, 1, 2, CIA1, CIA2, SID};
static int num_bus_chips = MAX_BUS_CHIPS - 1;

static inline bool chip_there(int id) { return chips[id].hexPath != NULL; }

static inline int32_t chip_stepCores(Chip* c) {
  return c->isRp2040 ? RP2040_stepCores(c->u.rp2040) : RP2350_stepCores(c->u.rp2350);
}
static inline void chip_stepThings(Chip* c, int32_t n) {
  if (c->isRp2040)
    RP2040_stepThings(c->u.rp2040, n);
  else
    RP2350_stepThings(c->u.rp2350, n);
}
static inline int64_t chip_cycles(Chip* c) {
  return c->isRp2040 ? (int64_t)RP2040_cycles_get(c->u.rp2040) : RP2350_cycles_get(c->u.rp2350);
}
static inline int32_t chip_fdebug(Chip* c, int pio) {
  return c->isRp2040 ? c->u.rp2040->pio[pio]->fdebug : c->u.rp2350->pio[pio]->fdebug;
}
static inline GPIOPinState chip_gpio_inputValue(Chip* c, int pin) {
  return c->isRp2040 ? (GPIOPinState)GPIOPin__RP2040_inputValue_get(c->u.rp2040->gpio[pin])
                      : (GPIOPinState)GPIOPin_inputValue_get(c->u.rp2350->gpio[pin]);
}
static inline void chip_gpio_setInputValue(Chip* c, int pin, bool v) {
  if (c->isRp2040)
    GPIOPin__RP2040_setInputValue(c->u.rp2040->gpio[pin], v);
  else
    GPIOPin_setInputValue(c->u.rp2350->gpio[pin], v);
}
// Only MAIN/VIC (RP2350, riscv coreArch) use this — the fat ICpuCore pointer's `.obj`
// viewed as a concrete CPU*, same pattern as cts2c/helper-cts2c-ensure-parity.c.
static inline CPU* chip_riscv_core(Chip* c, int coreIdx) {
  return (CPU*)(c->u.rp2350->core[coreIdx].obj);
}

// ─── UART / trace callbacks (shared across all chips) ────────────────
static void on_uart_byte(void* ctx, int32_t value) {
  (void)ctx;
  putchar((int)(value & 0xff));
}

static void on_trace(void* ctx, int32_t coreNumber, int32_t pc, const char* tag) {
  (void)pc;
  Chip* c = (Chip*)ctx;
  size_t n = sizeof(c->tag[0]) - 1;
  strncpy(c->tag[coreNumber], tag, n);
  c->tag[coreNumber][n] = '\0';
  if (tag[0] == '!') {
    int64_t cycles = c->isRp2040 ? (int64_t)c->u.rp2040->core[coreNumber]->cycles
                                 : chip_riscv_core(c, coreNumber)->cycles;
    printf("cycle_tag %s on mcu %d core %d cycle %" PRId64 "\n", tag, (int)(c - chips), coreNumber,
           cycles);
  }
}

// ─── GPIO bus model ─────────────────────────────────────────────────────
// GPIO pins 2-10 ("clock", "d0".."d7") are cross-wired between the chips to model a
// shared bidirectional bus. GPIOPinListener carries no context parameter, so each
// (chip, pin) pair (chip as position in bus_chips) needs its own static trampoline to recover identity (same technique
// demo/emulator-run.c uses for 1 chip x 11 pins, extended here to 6 chips x 9 pins).
static const int pin_gpio[PIN_COUNT] = {2, 3, 4, 5, 6, 7, 8, 9, 10};

static int pin_state_inp[MAX_BUS_CHIPS][PIN_COUNT];
static int pin_state_res[PIN_COUNT]; // 7-stage x2-bit shift pipeline (see exact_pin_tick)

#define GPIO_LISTENER(mcu, pin)                                                     \
  static void gpio_listener_##mcu##_##pin(GPIOPinState state, GPIOPinState oldState) { \
    (void)oldState;                                                                 \
    pin_state_inp[mcu][pin] = state;                                                \
  }
#define FOR_EACH_PIN(X, mcu) X(mcu, 0) X(mcu, 1) X(mcu, 2) X(mcu, 3) X(mcu, 4) X(mcu, 5) X(mcu, 6) X(mcu, 7) X(mcu, 8)
#define GEN_MCU_LISTENERS(mcu) FOR_EACH_PIN(GPIO_LISTENER, mcu)
GEN_MCU_LISTENERS(0)
GEN_MCU_LISTENERS(1)
GEN_MCU_LISTENERS(2)
GEN_MCU_LISTENERS(3)
GEN_MCU_LISTENERS(4)
GEN_MCU_LISTENERS(5)

#define LISTENER_ROW(mcu)                                                                    \
  {gpio_listener_##mcu##_0, gpio_listener_##mcu##_1, gpio_listener_##mcu##_2,                 \
   gpio_listener_##mcu##_3, gpio_listener_##mcu##_4, gpio_listener_##mcu##_5,                 \
   gpio_listener_##mcu##_6, gpio_listener_##mcu##_7, gpio_listener_##mcu##_8},

static GPIOPinListener gpio_listener_table[MAX_BUS_CHIPS][PIN_COUNT] = {
  LISTENER_ROW(0) LISTENER_ROW(1) LISTENER_ROW(2) LISTENER_ROW(3) LISTENER_ROW(4)
    LISTENER_ROW(5)};

// OR together every chip's 2-bit state for a pin, push it through a 7-cycle-latency
// shift pipeline, and on change, broadcast the new bus value to every chip's
// corresponding GPIO pin.
static void exact_pin_tick(void) {
  static const int stateMap[5] = {0b01, 0b10, 0b00, 0b00, 0b00}; // Low,High,Input,PullUp,PullDown
  const int latency = 7;
  for (int i = 0; i < PIN_COUNT; i++) {
    int v_in = 0;
    for (int k = 0; k < num_bus_chips; k++) v_in |= stateMap[pin_state_inp[k][i]];
    if (v_in == 0b00) v_in = (pin_state_res[i] >> (latency * 2)) & 0b11;
    pin_state_res[i] = pin_state_res[i] | (v_in << ((latency + 1) * 2));
    int v_old = pin_state_res[i] & 0b11;
    pin_state_res[i] = pin_state_res[i] >> 2;
    int v_new = pin_state_res[i] & 0b11;
    if (v_old != v_new) {
      bool tfv = (v_new & 0b01) == 0;
      for (int k = 0; k < num_bus_chips; k++)
        chip_gpio_setInputValue(&chips[bus_chips[k]], pin_gpio[i], tfv);
    }
  }
}

// ─── Port pins, IEC lines and RESET ─────────────────────────────────────
#define PORT_PINS 16
#define NUM_LINES 4
#define RESET_GPIO 18 // MAIN pulls RESET low with it
#define CLK_IN 6      // port pins of CIA2 that read CLK and DATA
#define DATA_IN 7
// PA0 to PA7, then PB0 to PB7 of a CIA
static const int port_gpio[PORT_PINS] = {11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 26, 27, 28, 0};
// ATN, CLK, DATA, RESET on the floppy
static const int line_gpio[NUM_LINES] = {2, 3, 4, 5};
// Port pins of CIA2 that pull ATN, CLK and DATA low through an inverter (74LS06)
static const int line_out[3] = {3, 4, 5};

static int32_t port_levels[2] = {0xffff, 0xffff}; // of CIA1 and CIA2, a bit per pin
static int32_t line_levels = 0xf;
static int32_t line_changes = 0;
static bool lines_changed = true; // a chip changed a pin that tick_lines() looks at

// Cycles from a chip's output to the inputs on the line. The pullup (1k to 5V) makes rising edges
// slower than falling ones; the inverter adds to both.
static int32_t line_fall = 8, line_rise = 20, line_inverter = 5;
// Who pulls the lines low: the C64 (MAIN or CIA2) or the floppy. Bit n is for n cycles ago.
static uint32_t line_pulls[2][NUM_LINES];
// Cycles since the last pull arrived at a line, up to the time it needs to rise
static int32_t line_released[NUM_LINES];
static bool lines_busy = false; // edges are on their way
static double floppy_clock = 400; // cycles of the floppy in 400 cycles of MAIN

static void on_line_pin(GPIOPinState state, GPIOPinState oldState) {
  (void)state;
  (void)oldState;
  lines_changed = true;
}

static void chip_gpio_addListener(Chip* c, int pin, GPIOPinListener listener) {
  if (c->isRp2040)
    GPIOPin__RP2040_addListener(c->u.rp2040->gpio[pin], listener);
  else
    GPIOPin_addListener(c->u.rp2350->gpio[pin], listener);
}

static bool is_low(Chip* c, int pin) {
  return (c->isRp2040 ? (int)GPIOPin__RP2040_value_get(c->u.rp2040->gpio[pin])
                      : (int)GPIOPin_value_get(c->u.rp2350->gpio[pin])) == GPIOPinState_Low;
}

static int32_t port_pins(Chip* c) {
  int32_t levels = 0;
  for (int i = 0; i < PORT_PINS; i++) levels |= !is_low(c, port_gpio[i]) << i;
  return levels;
}

// Passes on what the chips drive on their pins that are not on the bus. All of these are open
// collector: high unless somebody pulls them low. Chips also read back their own pins.
// `cycles` have passed since the last call; if it was longer ago, no edges were on their way.
static void tick_lines(int32_t cycles) {
  lines_changed = lines_busy = false;
  int32_t ports[2] = {port_pins(&chips[CIA1]), port_pins(&chips[CIA2])};
  int32_t lines = 0;
  for (int i = 0; i < NUM_LINES; i++) {
    bool reset = i == NUM_LINES - 1;
    bool pulls[2] = {reset ? is_low(&chips[MAIN], RESET_GPIO) : (ports[1] >> line_out[i]) & 1,
                     chip_there(FLOPPY) && is_low(&chips[FLOPPY], line_gpio[i])};
    uint32_t arrived = 0;
    for (int from = 0; from < 2; from++) {
      uint32_t before = line_pulls[from][i];
      uint32_t held = -(before & 1); // the level at the end of the last call lasted until now
      uint32_t now = cycles < 32 ? before << cycles | (held & ((1u << cycles) - 1)) : held;
      now = (now & ~1u) | pulls[from];
      line_pulls[from][i] = now;
      if (now != 0 && now != 0xffffffff) lines_busy = true;
      arrived |= now >> (line_fall + (from == 0 && !reset ? line_inverter : 0));
    }
    int32_t rise = line_rise - line_fall;
    int32_t released = arrived ? __builtin_ctz(arrived) : line_released[i] + cycles;
    if (released > rise) {
      released = rise + 1;
      lines |= 1 << i;
    } else if (!(arrived & 1)) {
      lines_busy = true;
    }
    line_released[i] = released;
  }
  if (!(lines & 2)) ports[1] &= ~(1 << CLK_IN);
  if (!(lines & 4)) ports[1] &= ~(1 << DATA_IN);

  for (int i = 0; i < 2; i++) {
    int32_t changed = ports[i] ^ port_levels[i];
    port_levels[i] = ports[i];
    for (int pin = 0; pin < PORT_PINS; pin++)
      if ((changed >> pin) & 1)
        chip_gpio_setInputValue(&chips[CIA1 + i], port_gpio[pin], (ports[i] >> pin) & 1);
  }
  int32_t changed = lines ^ line_levels;
  line_levels = lines;
  if (chip_there(FLOPPY))
    for (int i = 0; i < NUM_LINES; i++)
      if ((changed >> i) & 1) chip_gpio_setInputValue(&chips[FLOPPY], line_gpio[i], (lines >> i) & 1);
  if (changed) line_changes++;
  if (changed & 8) chip_gpio_setInputValue(&chips[MAIN], RESET_GPIO, (lines >> 3) & 1);
}

// ─── Symbol offset lookup (see cnm-run.ts getVarOffs) ──────────────
static long get_var_offset(const char* elfMapPath, const char* varName) {
  FILE* f = fopen(elfMapPath, "r");
  if (!f) {
    fprintf(stderr, "Could not open map file %s\n", elfMapPath);
    exit(1);
  }
  char line[1024], line2[1024];
  while (fgets(line, sizeof line, f)) {
    if (strstr(line, varName)) {
      char* hexptr = strstr(line, "0x");
      if (!hexptr && fgets(line2, sizeof line2, f)) hexptr = strstr(line2, "0x");
      if (hexptr) {
        fclose(f);
        return strtol(hexptr, NULL, 16);
      }
    }
  }
  fclose(f);
  fprintf(stderr, "Could not find offset of variable %s in map file %s\n", varName, elfMapPath);
  exit(1);
}

static long framebuffer_off;
static long cpu_addr_off;
static long c64_memory_off;

// ─── BMP snapshot writer ───────────────────────────
#define PIC_WIDTH 400
#define PIC_HEIGHT 300

static void write_pic(const char* filename) {
  static uint8_t pixels[PIC_WIDTH * PIC_HEIGHT];
  for (int i = 0; i < PIC_WIDTH * PIC_HEIGHT; i++)
    pixels[i] = (uint8_t)RP2040_readUint8(chips[2].u.rp2040, (uint32_t)(framebuffer_off + i));

  char tmp[512];
  snprintf(tmp, sizeof tmp, "%s_new", filename);
  FILE* f = fopen(tmp, "wb");
  if (!f) return;

  uint32_t fileSize = 54 + PIC_WIDTH * PIC_HEIGHT * 3;
  uint8_t hdr[54] = {0};
  hdr[0] = 'B';
  hdr[1] = 'M';
  memcpy(&hdr[2], &fileSize, 4);
  uint32_t dataOffset = 54;
  memcpy(&hdr[10], &dataOffset, 4);
  uint32_t infoSize = 40;
  memcpy(&hdr[14], &infoSize, 4);
  int32_t w = PIC_WIDTH, h = PIC_HEIGHT;
  memcpy(&hdr[18], &w, 4);
  memcpy(&hdr[22], &h, 4);
  uint16_t planes = 1, bpp = 24;
  memcpy(&hdr[26], &planes, 2);
  memcpy(&hdr[28], &bpp, 2);
  fwrite(hdr, 1, sizeof hdr, f);

  for (int row = PIC_HEIGHT - 1; row >= 0; row--) { // BMP rows are stored bottom-up
    for (int col = 0; col < PIC_WIDTH; col++) {
      uint8_t p = pixels[row * PIC_WIDTH + col];
      uint8_t bgr[3] = {(uint8_t)((p & 0x03) << 6), (uint8_t)((p & 0x1C) << 3), (uint8_t)(p & 0xE0)};
      fwrite(bgr, 1, 3, f);
    }
  }
  fclose(f);
  rename(tmp, filename);
}

// ─── Diagnostics: ring buffers + crash dump ────────────────────────────────────────────
typedef struct {
  int64_t startCycle, duration, idle, idle2;
  int vic_h, vic_l, addr6510;
  int64_t cycle6510;
} LoopStat;

static LoopStat main_loop_stats[MAIN_LOOP_STATS_CAP];
static long main_loop_stats_count = 0;
static LoopStat vic_loop_stats[VIC_LOOP_STATS_CAP];
static long vic_loop_stats_count = 0;

static inline void push_stat(LoopStat* ring, int cap, long* count, LoopStat s) {
  ring[(*count) % cap] = s;
  (*count)++;
}

static char log_ring[LOG_RING_CAP][256];
static long log_ring_count = 0;

static inline void log_line(const char* fmt, ...) {
  char* dst = log_ring[log_ring_count % LOG_RING_CAP];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(dst, sizeof log_ring[0], fmt, ap);
  va_end(ap);
  log_ring_count++;
}

// Diagnostic state used by log_state() / the main loop below.
static const char* bus_state_labels[5] = {"p1 ", "p2a", "p2b", "p3 ", "p4 "};
static int bus_state = -1;
static int64_t bus_cycle_start_at = 0;
static int64_t main_cycle_start_at = 0;
static int vic_h = 0, vic_l = 0;
static int64_t cycles_6510 = 0;
static char pTags[8][32];

static double mcu_cycles_behind[NUM_CHIPS];
static double pio_cycles_behind[NUM_CHIPS];
static int64_t main_idle_cycles = 0, main_idle2_cycles = 0;
static int64_t vic_idle_cycles = 0, render_idle_cycles = 0;
static int64_t vic_cycle_start_at = 0;
static int vic_cycle_state = -1;
static int clock_pin_state = 0;
static int32_t main_cycle_start_off = 0;

// ─── Typing ─────────────────────────────────────────────────────────────
// Addresses in the C64's memory
#define KEY_COUNT 0xc6
#define CURSOR_OFF 0xcc // 0 while the C64 waits for input
#define KEY_BUFFER 0x277
#define KEY_BUFFER_SIZE 10
#define BASIC_VECTOR 0x302 // set when BASIC starts; the memory is all zeros before
#define TYPING_PAUSE 16000000 // main cycles that the C64 has to wait for input before the next keys

static char type_text[1024];
static int32_t typed = 0;
static double waiting_since = -1;

// Puts the next characters into the C64's keyboard buffer when it waits for input.
static void type_keys(int64_t now) {
  RP2350* main_chip = chips[MAIN].u.rp2350;
  uint32_t memory = (uint32_t)c64_memory_off;
  if (!type_text[typed]) return;
  bool waiting = RP2350_readUint8(main_chip, memory + CURSOR_OFF) == 0 &&
                 RP2350_readUint8(main_chip, memory + KEY_COUNT) == 0 &&
                 RP2350_readUint16(main_chip, memory + BASIC_VECTOR) != 0;
  if (!waiting) {
    waiting_since = -1;
  } else if (waiting_since < 0) {
    waiting_since = (double)now;
  } else if ((double)now - waiting_since >= TYPING_PAUSE) {
    uint32_t count = 0;
    char last = 0;
    // Up to the end of the line: the C64 is busy with it then.
    while (count < KEY_BUFFER_SIZE && type_text[typed] && last != '\r') {
      last = type_text[typed++];
      RP2350_writeUint8(main_chip, memory + KEY_BUFFER + count++, (uint8_t)last);
    }
    RP2350_writeUint8(main_chip, memory + KEY_COUNT, count);
    waiting_since = -1;
  }
}

// Mirrors cnm-run.ts's log_state(): one formatted diagnostic line per call, only used
// when do_tracing is on.
static void log_state(void) {
  int32_t cpu_addr = RP2350_readUint16(chips[0].u.rp2350, (uint32_t)cpu_addr_off);
  StateMachine* m_pio0_sm0 = chips[0].u.rp2350->pio[0]->machines[0];
  StateMachine* v_pio1_sm0 = chips[1].u.rp2350->pio[1]->machines[0];
  StateMachine* v_pio1_sm1 = chips[1].u.rp2350->pio[1]->machines[1];
  StateMachine__RP2040* o_pio1_sm0 = chips[2].u.rp2040->pio[1]->machines[0];

  char pTags_updated[8][32];
  snprintf(pTags_updated[0], sizeof pTags_updated[0], "%s", chips[0].tag[0]);
  snprintf(pTags_updated[1], sizeof pTags_updated[1], "%s", chips[0].tag[1]);
  snprintf(pTags_updated[2], sizeof pTags_updated[2], "%s", chips[1].tag[0]);
  snprintf(pTags_updated[3], sizeof pTags_updated[3], "%s", chips[1].tag[1]);
  snprintf(pTags_updated[4], sizeof pTags_updated[4], "%d", m_pio0_sm0->pc);
  snprintf(pTags_updated[5], sizeof pTags_updated[5], "%d", v_pio1_sm0->pc);
  snprintf(pTags_updated[6], sizeof pTags_updated[6], "%d", v_pio1_sm1->pc);
  snprintf(pTags_updated[7], sizeof pTags_updated[7], "%d", o_pio1_sm0->pc);

  int32_t pInstrs[8] = {
    0, 0, 0, 0,
    chips[0].u.rp2350->pio[0]->instructions[m_pio0_sm0->pc],
    chips[1].u.rp2350->pio[1]->instructions[v_pio1_sm0->pc],
    chips[1].u.rp2350->pio[1]->instructions[v_pio1_sm1->pc],
    chips[2].u.rp2040->pio[1]->instructions[o_pio1_sm0->pc],
  };

  // Sized well past the 32-byte source strings so gcc's format-truncation checker (which
  // otherwise assumes an unbounded %s) can prove these snprintf calls never truncate.
  char wTags[8][300];
  for (int i = 0; i < 4; i++) {
    if (strcmp(pTags_updated[i], pTags[i]) == 0)
      snprintf(wTags[i], sizeof wTags[i], "%-18s", "...");
    else
      snprintf(wTags[i], sizeof wTags[i], "%-18s", pTags_updated[i]);
  }
  for (int i = 4; i < 8; i++) {
    if (strcmp(pTags_updated[i], pTags[i]) == 0) {
      snprintf(wTags[i], sizeof wTags[i], "~~ ");
    } else {
      char instrAnn = ' ';
      int32_t opcPar = pInstrs[i] & 0b1110000011100000;
      if (opcPar == 0b0100000000000000)
        instrAnn = 'i'; // IN PINS
      else if (opcPar == 0b0110000000000000)
        instrAnn = 'o'; // OUT PINS
      else if (opcPar == 0b0110000010000000)
        instrAnn = 'd'; // OUT PINDIRS
      int pc = i == 4   ? m_pio0_sm0->pc
               : i == 5 ? v_pio1_sm0->pc
               : i == 6 ? v_pio1_sm1->pc
                        : o_pio1_sm0->pc;
      snprintf(wTags[i], sizeof wTags[i], "%02d%c", pc, instrAnn);
    }
  }
  memcpy(pTags, pTags_updated, sizeof pTags);

  CPU* main_c0 = chip_riscv_core(&chips[0], 0);
  CPU* main_c1 = chip_riscv_core(&chips[0], 1);
  CPU* vic_c0 = chip_riscv_core(&chips[1], 0);
  CPU* vic_c1 = chip_riscv_core(&chips[1], 1);

  char cycleTag[16];
  if (main_c0->cycles == main_cycle_start_at)
    snprintf(cycleTag, sizeof cycleTag, "%10" PRId64, main_c0->cycles);
  else {
    char plus[16];
    snprintf(plus, sizeof plus, "+%" PRId64, main_c0->cycles - main_cycle_start_at);
    snprintf(cycleTag, sizeof cycleTag, "%10s", plus);
  }
  char busTag[24];
  snprintf(busTag, sizeof busTag, "%3" PRId64, main_c0->cycles - bus_cycle_start_at);
  const char* bus_state_str = bus_state >= 0 ? bus_state_labels[bus_state] : "---";

  char bus_pins[16] = "";
  int bus_bin = 0;
  for (int i = 8; i > 0; i--) {
    int bus_pin = (int)chip_gpio_inputValue(&chips[2], pin_gpio[i]) != 0;
    bus_bin = (bus_bin << 1) + bus_pin;
    char c[2] = {(char)('0' + bus_pin), '\0'};
    strcat(bus_pins, c);
  }
  char bus_pins_full[24];
  snprintf(bus_pins_full, sizeof bus_pins_full, "%d %s",
           (int)chip_gpio_inputValue(&chips[2], pin_gpio[0]) != 0, bus_pins);

  log_line(
    "%s / %s | %s | M %08x/%s %08x/%s | V %08x/%s %08x/%s | M_PIO@%s V_PIO@%s/r%d/t%d "
    "V_OUT@%s O_INP@%s | V_H_COUNT@%02d 6510@%04x %s %02x | IEC@%d%d%d%d",
    cycleTag, busTag, bus_state_str, (uint32_t)main_c0->pc, wTags[0], (uint32_t)main_c1->pc,
    wTags[1], (uint32_t)vic_c0->pc, wTags[2], (uint32_t)vic_c1->pc, wTags[3], wTags[4], wTags[5],
    FIFO_itemCount_get(v_pio1_sm0->rxFIFO), FIFO_itemCount_get(v_pio1_sm0->txFIFO), wTags[6],
    wTags[7], vic_h, (uint32_t)cpu_addr, bus_pins_full, (unsigned)bus_bin, line_levels & 1,
    (line_levels >> 1) & 1, (line_levels >> 2) & 1, (line_levels >> 3) & 1);
}

// ─── Stop / control-flow handling (replaces cnm-run.ts's throw/catch dance) ────────────
typedef enum {
  STOP_NONE = 0,
  STOP_SIGINT,
  STOP_QUIT_TAG,
  STOP_DEBUG_CYCLE_LIMIT,
  STOP_PIO_TX_STALL,
  STOP_PIO_TX_OVERFLOW,
  STOP_PIO_RX_UNDERFLOW,
} StopReason;

static StopReason stop_reason = STOP_NONE;
static char stop_message[256];

static volatile sig_atomic_t got_sigint = 0;
static void sigint_handler(int sig) {
  (void)sig;
  got_sigint = 1;
}

// ─── Recording ──────────────────────────────────────────────────────────
static Recording recording;
static double record_interval, record_until;
static double next_snapshot = 0;
static long snapshot_count = 0;
static int last_vic_l = 0;

typedef struct {
  int32_t version, bus_state, clock_pin_state, vic_h, vic_l, vic_cycle_state, main_cycle_start_off,
    line_changes;
  double bus_cycle_start_at, main_cycle_start_at, vic_cycle_start_at, cycles_6510;
  double main_idle_cycles, main_idle2_cycles, vic_idle_cycles, render_idle_cycles;
  double mcu_cycles_behind[SID], pio_cycles_behind[FLOPPY];
  int32_t pin_state_inp[FLOPPY][PIN_COUNT], pin_state_res[PIN_COUNT];
  int32_t port_levels[2], line_levels, typed;
  double waiting_since;
  char tag[SID][2][32];
  uint32_t line_pulls[2][NUM_LINES];
  int32_t line_released[NUM_LINES];
  double sid_mcu_cycles_behind, sid_pio_cycles_behind;
  int32_t sid_pin_state_inp[PIN_COUNT], zero;
  char sid_tag[2][32];
} RunnerState;
_Static_assert(sizeof(RunnerState) == 976, "layout of FORMAT.md");

static void record_header(void) {
  char meta[8192];
  char text[6 * sizeof type_text + 1] = ""; // as JSON
  for (int i = 0; type_text[i]; i++)
    sprintf(text + strlen(text), "\\u%04x", (unsigned char)type_text[i]);
  int n = snprintf(meta, sizeof meta,
                   "{\"saveStateVersion\":%d,\"mainHz\":%.0f,\"intervalCycles\":%.0f,"
                   "\"cpuAddrOffset\":%ld,\"frameBufferOffset\":%ld,\"c64MemoryOffset\":%ld,"
                   "\"typeText\":\"%s\",\"lineDelays\":{\"fall\":%d,\"rise\":%d,\"inverter\":%d},"
                   "\"floppyClock\":%.17g,\"chips\":[",
                   (int)SAVE_STATE_VERSION, MAIN_HZ, record_interval, cpu_addr_off, framebuffer_off,
                   c64_memory_off, text, (int)line_fall, (int)line_rise, (int)line_inverter,
                   floppy_clock);
  char* hex[NUM_CHIPS];
  size_t hexSize[NUM_CHIPS];
  for (int i = 0; i < NUM_CHIPS; i++) {
    if (!chip_there(i)) {
      n += snprintf(meta + n, sizeof meta - (size_t)n, ",null");
      continue;
    }
    char entry[16] = "null"; // through the boot ROM
    if (i != FLOPPY)
      snprintf(entry, sizeof entry, "%u", chips[i].isRp2040 ? RP2040_ENTRY_PC : RP2350_ENTRY_PC);
    hex[i] = rec_read_file(chips[i].hexPath, &hexSize[i]);
    if (!hex[i]) rec_fail(chips[i].hexPath);
    n += snprintf(meta + n, sizeof meta - (size_t)n,
                  "%s{\"name\":\"%s\",\"type\":\"%s\",\"entryPc\":%s,\"hexSize\":%zu,\"hexCrc32\":%lu}",
                  i ? "," : "", chips[i].name, chips[i].isRp2040 ? "rp2040" : "rp2350",
                  entry, hexSize[i],
                  crc32(0, (const Bytef*)hex[i], (uInt)hexSize[i]));
  }
  n += snprintf(meta + n, sizeof meta - (size_t)n, "]}");
  rec_chunk(&recording, "META", meta, (size_t)n, NULL, 0);

  for (uint32_t i = 0; i < NUM_CHIPS; i++) {
    if (!chip_there((int)i)) continue;
    rec_chunk_zlib(&recording, "FIRM", &i, sizeof i, hex[i], hexSize[i], 9);
    free(hex[i]);
    char path[512];
    int stem = (int)strlen(chips[i].hexPath) - 4; // without ".hex"
    size_t size, symsSize;
    snprintf(path, sizeof path, "%.*s.elf.map", stem, chips[i].hexPath);
    char* map = rec_read_file(path, &size);
    if (map) {
      char* syms = rec_symbols_from_map(map, &symsSize);
      rec_chunk_zlib(&recording, "SYMS", &i, sizeof i, syms, symsSize, 9);
      free(syms);
      free(map);
    } else {
      fprintf(stderr, "No %s: recording without symbols for %s\n", path, chips[i].name);
    }
    snprintf(path, sizeof path, "%.*s.dis", stem, chips[i].hexPath);
    char* dis = rec_read_file(path, &size);
    if (dis) {
      size = rec_strip_home_paths(dis);
      rec_chunk_zlib(&recording, "DISA", &i, sizeof i, dis, size, 9);
      free(dis);
    }
  }
}

static void record_snapshot(int64_t main_cycles_now) {
  static uint8_t* state[NUM_CHIPS];
  static int32_t stateCap[NUM_CHIPS];
  RunnerState rs = {.version = 4,
                    .bus_state = bus_state,
                    .clock_pin_state = clock_pin_state,
                    .vic_h = vic_h,
                    .vic_l = vic_l,
                    .vic_cycle_state = vic_cycle_state,
                    .main_cycle_start_off = main_cycle_start_off,
                    .line_changes = line_changes,
                    .line_levels = line_levels,
                    .typed = typed,
                    .waiting_since = waiting_since,
                    .bus_cycle_start_at = (double)bus_cycle_start_at,
                    .main_cycle_start_at = (double)main_cycle_start_at,
                    .vic_cycle_start_at = (double)vic_cycle_start_at,
                    .cycles_6510 = (double)cycles_6510,
                    .main_idle_cycles = (double)main_idle_cycles,
                    .main_idle2_cycles = (double)main_idle2_cycles,
                    .vic_idle_cycles = (double)vic_idle_cycles,
                    .render_idle_cycles = (double)render_idle_cycles};
  memcpy(rs.mcu_cycles_behind, mcu_cycles_behind, sizeof rs.mcu_cycles_behind);
  memcpy(rs.pio_cycles_behind, pio_cycles_behind, sizeof rs.pio_cycles_behind);
  memcpy(rs.pin_state_inp, pin_state_inp, sizeof rs.pin_state_inp);
  rs.sid_mcu_cycles_behind = mcu_cycles_behind[SID];
  rs.sid_pio_cycles_behind = pio_cycles_behind[SID];
  memcpy(rs.sid_pin_state_inp, pin_state_inp[MAX_BUS_CHIPS - 1], sizeof rs.sid_pin_state_inp);
  memcpy(rs.pin_state_res, pin_state_res, sizeof pin_state_res);
  memcpy(rs.port_levels, port_levels, sizeof port_levels);
  memcpy(rs.line_pulls, line_pulls, sizeof line_pulls);
  memcpy(rs.line_released, line_released, sizeof line_released);

  const uint8_t* parts[REC_PARTS] = {(const uint8_t*)&rs};
  uint32_t sizes[REC_PARTS] = {sizeof rs};
  for (int i = 0; i < NUM_CHIPS; i++) {
    if (!chip_there(i)) continue;
    Chip* c = &chips[i];
    for (int core = 0; core < 2; core++)
      strncpy(i == SID ? rs.sid_tag[core] : rs.tag[i][core], c->tag[core], 31);
    if (!state[i]) {
      stateCap[i] = c->isRp2040 ? RP2040_serializeSize(c->u.rp2040, 0) : RP2350_serializeSize(c->u.rp2350, 0);
      state[i] = calloc((size_t)stateCap[i], 1);
      if (!state[i]) rec_fail("out of memory");
    }
    bool ok = c->isRp2040 ? RP2040_serialize(c->u.rp2040, state[i], stateCap[i], 0)
                          : RP2350_serialize(c->u.rp2350, state[i], stateCap[i], 0);
    if (!ok) rec_fail("serialize");
    uint32_t bodyWords;
    memcpy(&bodyWords, state[i] + 5 * 4, 4);
    parts[i + 1] = state[i];
    sizes[i + 1] = (SAVE_STATE_HEADER_WORDS + bodyWords) * 4;
  }
  rec_snapshot(&recording, (double)main_cycles_now, parts, sizes,
               snapshot_count++ % FULL_SNAPSHOT_EVERY == 0);
}

static void record_frame(int64_t main_cycles_now) {
  static uint8_t pixels[(PIC_WIDTH / 2) * (PIC_HEIGHT / 2)];
  uint8_t* dst = pixels;
  for (int y = 0; y < PIC_HEIGHT; y += 2)
    for (int x = 0; x < PIC_WIDTH; x += 2)
      *dst++ = (uint8_t)RP2040_readUint8(chips[2].u.rp2040,
                                         (uint32_t)(framebuffer_off + y * PIC_WIDTH + x));
  rec_frame(&recording, (double)main_cycles_now, PIC_WIDTH / 2, PIC_HEIGHT / 2, pixels);
}

// The SID outputs sound as PWM on GPIO 13, channel B of this slice. A sample is the average duty
// cycle over its time; same as in web/src/sound.ts.
#define SOUND_SLICE 6
#define SOUND_CHUNK (REC_SOUND_RATE / 10)
static int16_t sound_samples[SOUND_CHUNK];
static uint32_t sound_count = 0, sound_next = 0; // buffered samples, number of the current one
static double sound_area = 0, sound_covered = 0;

static void record_sound_chunk(void) {
  if (!sound_count) return;
  uint32_t first = sound_next - sound_count;
  rec_sound(&recording, (double)first / REC_SOUND_RATE * MAIN_HZ, first, sound_samples, sound_count);
  sound_count = 0;
}

static void record_sound(double from, double to) {
  const double period = MAIN_HZ / REC_SOUND_RATE;
  PWMChannel__RP2040* slice = chips[SID].u.rp2040->pwm->channels[SOUND_SLICE];
  double duty = slice->csr & 1 ? fmin(1, ((uint32_t)slice->cc >> 16) / (slice->top + 1.0)) : 0;
  for (;;) {
    double end = (sound_next + 1.0) * period;
    double until = fmin(to, end);
    sound_area += duty * (until - from);
    sound_covered += until - from;
    if (to < end) return;
    double average = sound_covered > 0 ? sound_area / sound_covered : duty;
    sound_samples[sound_count++] = (int16_t)floor((average - 0.5) * 65534 + 0.5);
    sound_next++;
    if (sound_count == SOUND_CHUNK) record_sound_chunk();
    sound_area = sound_covered = 0;
    from = until;
  }
}

static void record_end(const char* reason, const char* message) {
  record_sound_chunk();
  rec_close(&recording, (double)chip_cycles(&chips[0]), reason, message);
  printf("Recorded %ld snapshots up to cycle %" PRId64 ", %.1f MB\n", snapshot_count,
         (int64_t)chip_cycles(&chips[0]), recording.offset / 1e6);
}

// Called at the start of every main loop step.
static inline void record_step(int64_t main_cycles_now) {
  if (main_cycles_now >= record_until) {
    record_end("finished", "");
    exit(0);
  }
  if (main_cycles_now >= next_snapshot) {
    record_snapshot(main_cycles_now);
    next_snapshot = (floor((double)main_cycles_now / record_interval) + 1) * record_interval;
  }
  if (vic_l != last_vic_l) {
    if (vic_l == 0) record_frame(main_cycles_now);
    last_vic_l = vic_l;
  }
}

static void dump_and_exit(void) {
  if (recording.f)
    record_end(stop_reason == STOP_SIGINT     ? "interrupted"
               : stop_reason == STOP_QUIT_TAG ? "quit"
               : stop_reason == STOP_DEBUG_CYCLE_LIMIT ? "finished"
                                                       : "error",
               stop_message);
  log_line("*** Exception %s - try running with CNM64_RUN_TO_CYCLE=%" PRId64 " ***", stop_message,
           chip_cycles(&chips[0]));
  log_state();

  long n = log_ring_count < LOG_RING_CAP ? log_ring_count : LOG_RING_CAP;
  for (long k = 0; k < n; k++) {
    long idx = (log_ring_count - n + k) % LOG_RING_CAP;
    fprintf(stderr, "%s\n", log_ring[idx]);
  }

  fprintf(stderr, "\n*** 6510 statistics ***\n");
  {
    long n2 = main_loop_stats_count < MAIN_LOOP_STATS_CAP ? main_loop_stats_count : MAIN_LOOP_STATS_CAP;
    for (long k = 0; k < n2; k++) {
      LoopStat* l = &main_loop_stats[(main_loop_stats_count - n2 + k) % MAIN_LOOP_STATS_CAP];
      fprintf(stderr,
              "6510 cycle %" PRId64 ", ARM cycle %" PRId64 ", MAIN total/idle %" PRId64 "/%" PRId64
              " cycles, core1 idle %" PRId64 " cycles, bus addr %04x, vic_l %d, vic_h %d\n",
              l->cycle6510, l->startCycle, l->duration, l->idle, l->idle2, (unsigned)l->addr6510,
              l->vic_l, l->vic_h);
    }
  }
  fprintf(stderr, "\n*** VIC-II statistics ***\n");
  {
    long n2 = vic_loop_stats_count < VIC_LOOP_STATS_CAP ? vic_loop_stats_count : VIC_LOOP_STATS_CAP;
    for (long k = 0; k < n2; k++) {
      LoopStat* l = &vic_loop_stats[(vic_loop_stats_count - n2 + k) % VIC_LOOP_STATS_CAP];
      fprintf(stderr,
              "6510 cycle %" PRId64 ", ARM cycle %" PRId64 ", VIC tick/idle %" PRId64 "/%" PRId64
              " cycles, render idle %" PRId64 " cycles, vic_l %d, vic_h %d\n",
              l->cycle6510, l->startCycle, l->duration, l->idle, l->idle2, l->vic_l, l->vic_h);
    }
  }

  FILE* f = fopen("/tmp/rp2040_crash.bin", "wb");
  if (f) {
    fwrite(chips[0].u.rp2350->sram, 1, RP2350_SRAM_BYTES, f);
    fclose(f);
  }

  write_pic("/tmp/cnm64.bmp");

  bool graceful =
    stop_reason == STOP_SIGINT || stop_reason == STOP_QUIT_TAG || stop_reason == STOP_DEBUG_CYCLE_LIMIT;
  exit(graceful ? 0 : 1);
}

// ─── Main ───────────────────────────────────────────────────────────────
static void usage(const char* program) {
  fprintf(stderr, "Usage: %s [--sid <hex file>] [--floppy <hex file>] [--type <text>]\n"
                  "       [--line-delays <fall>,<rise>,<inverter>] [--floppy-clock 400]\n"
                  "       [--record <file> [--seconds 10] [--interval-ms 1]]\n", program);
  exit(2);
}

static double number_arg(const char* program, const char* text, double min) {
  char* end;
  double v = strtod(text, &end);
  if (end == text || *end || !(v >= min)) usage(program);
  return v;
}

int main(int argc, char** argv) {
  const char* record_path = NULL;
  const char *floppy_path = NULL, *sid_path = NULL;
  double record_seconds = 10, record_interval_ms = 1;
  for (int i = 1; i < argc; i += 2) {
    if (i + 1 >= argc) usage(argv[0]);
    if (strcmp(argv[i], "--floppy") == 0) {
      floppy_path = argv[i + 1];
      continue;
    }
    if (strcmp(argv[i], "--sid") == 0) {
      sid_path = argv[i + 1];
      continue;
    }
    if (strcmp(argv[i], "--type") == 0) {
      const char* from = argv[i + 1];
      if (strlen(from) >= sizeof type_text) usage(argv[0]);
      for (char* to = type_text; *from; from++) {
        if (from[0] == '\\' && from[1] == 'r') {
          *to++ = '\r';
          from++;
        } else {
          *to++ = *from;
        }
      }
      continue;
    }
    if (strcmp(argv[i], "--line-delays") == 0) {
      int end = 0;
      sscanf(argv[i + 1], "%d,%d,%d%n", &line_fall, &line_rise, &line_inverter, &end);
      if (!end || argv[i + 1][end] || line_fall < 0 || line_rise < line_fall || line_inverter < 0 ||
          line_fall + line_inverter > 31)
        usage(argv[0]);
      continue;
    }
    if (strcmp(argv[i], "--record") == 0)
      record_path = argv[i + 1];
    else if (strcmp(argv[i], "--seconds") == 0)
      record_seconds = number_arg(argv[0], argv[i + 1], 0);
    else if (strcmp(argv[i], "--floppy-clock") == 0)
      floppy_clock = number_arg(argv[0], argv[i + 1], 1);
    else if (strcmp(argv[i], "--interval-ms") == 0)
      record_interval_ms = number_arg(argv[0], argv[i + 1], 0.001);
    else
      usage(argv[0]);
  }
  static const char* cnm_names[NUM_CHIPS] = {"MAIN", "VIC",    "OUTPUT", "CIA1",
                                              "CIA2", "FLOPPY", "SID"};
  const char* cnm_files[NUM_CHIPS] = {
    "../cnm/cnm64_main.hex", "../cnm/cnm64_vic.hex", "../cnm/cnm64_output.hex",
    "../cnm/cnm64_cia1.hex", "../cnm/cnm64_cia2.hex", floppy_path, sid_path};
  if (sid_path) num_bus_chips = MAX_BUS_CHIPS;
  for (int i = 0; i < NUM_LINES; i++) line_released[i] = line_rise - line_fall + 1;

  for (int i = 0; i < NUM_CHIPS; i++) {
    Chip* c = &chips[i];
    c->name = cnm_names[i];
    c->hexPath = cnm_files[i];
    c->isRp2040 = i >= 2 && i != FLOPPY;
    if (!chip_there(i)) continue;
    if (c->isRp2040) {
      RP2040Options options = {.loadFirmware = NULL};
      c->u.rp2040 = RP2040_new(&options);
      LoadFirmwareOptions lfo = {.entryPc = RP2040_ENTRY_PC};
      RP2040_loadFirmware(c->u.rp2040, c->hexPath, &lfo);
      c->u.rp2040->core[1]->waiting = true;
      c->u.rp2040->uart[0]->onByte_fn = on_uart_byte;
      c->u.rp2040->onTrace_fn = on_trace;
      c->u.rp2040->onTrace_ctx = c;
    } else {
      RP2350Options options = {.loadFirmware = NULL};
      c->u.rp2350 = RP2350_new(&options);
      RP2350_loadFirmware(c->u.rp2350, c->hexPath, NULL);
      if (i != FLOPPY) { // that one starts through the boot ROM
        chip_riscv_core(c, 0)->pc = RP2350_ENTRY_PC;
        chip_riscv_core(c, 1)->pc = RP2350_ENTRY_PC;
      }
      c->u.rp2350->uart[0]->onByte_fn = on_uart_byte;
      c->u.rp2350->onTrace_fn = on_trace;
      c->u.rp2350->onTrace_ctx = c;
    }
  }

  // Wire the 9 shared-bus pins between the chips, plus default pull-up on unused pins.
  for (int i = 0; i < PIN_COUNT; i++) {
    for (int k = 0; k < MAX_BUS_CHIPS; k++) pin_state_inp[k][i] = GPIOPinState_InputPullUp;
    for (int k = 0; k < num_bus_chips; k++)
      chip_gpio_addListener(&chips[bus_chips[k]], pin_gpio[i], gpio_listener_table[k][i]);
  }
  for (int mcu_id = 0; mcu_id < NUM_CHIPS; mcu_id++) {
    if (!chip_there(mcu_id)) continue;
    Chip* c = &chips[mcu_id];
    for (int i = 11; i < 30; i++) chip_gpio_setInputValue(c, i, true);
    chip_gpio_setInputValue(c, 0, true);
    chip_gpio_setInputValue(c, 1, true);
  }
  chip_gpio_addListener(&chips[MAIN], RESET_GPIO, on_line_pin);
  for (int i = 0; i < PORT_PINS; i++) {
    chip_gpio_addListener(&chips[CIA1], port_gpio[i], on_line_pin);
    chip_gpio_addListener(&chips[CIA2], port_gpio[i], on_line_pin);
  }
  if (chip_there(FLOPPY)) {
    for (int i = 0; i < PIN_COUNT; i++) chip_gpio_setInputValue(&chips[FLOPPY], pin_gpio[i], true);
    for (int i = 0; i < NUM_LINES; i++)
      chip_gpio_addListener(&chips[FLOPPY], line_gpio[i], on_line_pin);
  }

  cpu_addr_off = get_var_offset("../cnm/cnm64_main.elf.map", ".sbss.addr");
  c64_memory_off = get_var_offset("../cnm/cnm64_main.elf.map", ".bss.mem ");
  framebuffer_off = get_var_offset("../cnm/cnm64_output.elf.map", ".bss.frame_buffer");

  if (record_path) {
    record_interval = floor(record_interval_ms * MAIN_HZ / 1000);
    record_until = record_seconds * MAIN_HZ;
    rec_open(&recording, record_path);
    record_header();
  }

  signal(SIGINT, sigint_handler);

  int64_t next_cycle_time_output = 0;
  bool do_tracing = false;
  const char* env;
  int64_t debug_crash_cycle = (env = getenv("CNM64_RUN_TO_CYCLE")) ? atol(env) : 0;
  int64_t debug_trace_from_emu_cycle = (env = getenv("CNM64_TRACE_FROM_EMU_CYCLE")) ? atol(env) : 0;
  int32_t debug_trace_from_emu_addr = (env = getenv("CNM64_TRACE_FROM_EMU_ADDR")) ? (int32_t)atol(env) : 0;

  for (;;) {
    int64_t main_cycles_now = chip_cycles(&chips[0]);
    if (recording.f) record_step(main_cycles_now);
    if (main_cycles_now > next_cycle_time_output) {
      write_pic("/tmp/cnm64.bmp");
      next_cycle_time_output += 4000000;
      printf("clock: %g secs\n", ((double)(main_cycles_now / 40000000)) / 10.0);
      fflush(stdout);
    }

    int32_t cycles_consumed = chip_stepCores(&chips[0]);
    pio_cycles_behind[0] += cycles_consumed;
    if (chips[0].tag[0][0] == '*') main_idle_cycles += cycles_consumed;
    if (chips[0].tag[1][0] == '*') main_idle2_cycles += cycles_consumed;

    for (int k = 1; k < num_bus_chips; k++) {
      int mcu_id = bus_chips[k];
      double cycles_for_mcu =
        (mcu_id != 2) ? (double)cycles_consumed : (double)cycles_consumed * (295.0 / 400.0);
      mcu_cycles_behind[mcu_id] += cycles_for_mcu;
      pio_cycles_behind[mcu_id] += cycles_for_mcu;
      while (mcu_cycles_behind[mcu_id] > 0) {
        int32_t cycles_mcu = chip_stepCores(&chips[mcu_id]);
        mcu_cycles_behind[mcu_id] -= (double)cycles_mcu;
        if (mcu_id == 1) {
          if (chips[1].tag[0][0] == '*') vic_idle_cycles += cycles_mcu;
          if (chips[1].tag[1][0] == '*') render_idle_cycles += cycles_mcu;
          if (vic_cycle_state != 0 && strcmp(chips[1].tag[0], "^vic tick") == 0) {
            vic_cycle_state = 0;
            vic_cycle_start_at = chip_cycles(&chips[1]);
          } else if (vic_cycle_state != 1 && strcmp(chips[1].tag[0], "$vic tick") == 0) {
            vic_cycle_state = 1;
            LoopStat s = {.startCycle = vic_cycle_start_at,
                          .duration = chip_cycles(&chips[1]) - vic_cycle_start_at,
                          .vic_h = vic_h,
                          .vic_l = vic_l,
                          .cycle6510 = cycles_6510,
                          .idle = vic_idle_cycles,
                          .idle2 = render_idle_cycles,
                          .addr6510 = 0};
            push_stat(vic_loop_stats, VIC_LOOP_STATS_CAP, &vic_loop_stats_count, s);
            vic_idle_cycles = 0;
            render_idle_cycles = 0;
          }
        }
      }
    }

    if (recording.f && chip_there(SID))
      record_sound((double)main_cycles_now, (double)(main_cycles_now + cycles_consumed));

    if (chip_there(FLOPPY)) {
      // Nothing on the IEC lines needs its PIOs to be closer to the ones of the other chips.
      mcu_cycles_behind[FLOPPY] += (double)cycles_consumed * (floppy_clock / 400.0);
      while (mcu_cycles_behind[FLOPPY] > 0) {
        int32_t stepped = chip_stepCores(&chips[FLOPPY]);
        mcu_cycles_behind[FLOPPY] -= stepped;
        chip_stepThings(&chips[FLOPPY], stepped);
      }
    }

    for (int32_t pCycles = 0; pCycles < cycles_consumed; pCycles++) {
      int cur_clock_pin_state = chip_gpio_inputValue(&chips[2], pin_gpio[0]) != 0;
      if (cur_clock_pin_state != clock_pin_state) {
        if (cur_clock_pin_state == 1) {
          bus_state = (bus_state + 1) % 5;
          if (bus_state == 0) bus_cycle_start_at = main_cycles_now + pCycles;
        }
        clock_pin_state = cur_clock_pin_state;
      }

      for (int k = 0; k < num_bus_chips; k++) {
        int mcu_id = bus_chips[k];
        if (pio_cycles_behind[mcu_id] > 0) {
          pio_cycles_behind[mcu_id] -= 1;
          chip_stepThings(&chips[mcu_id], 1);
        }
      }
      exact_pin_tick();
    }
    if (lines_changed || lines_busy) tick_lines(cycles_consumed);

    for (int k = 0; k < num_bus_chips && stop_reason == STOP_NONE; k++) {
      int mcu_id = bus_chips[k];
      for (int pio = 0; pio <= 1; pio++) {
        if (mcu_id == 1 && pio == 0) continue; // ignore VIC gfx pio
        if (mcu_id == 2 && pio == 1) continue;
        int32_t pio_fdebug = chip_fdebug(&chips[mcu_id], pio);
        if (pio_fdebug & 0x0f0f0f00) {
          // MAIN may stall for now, and so may SID: its audio output can run dry
          if (mcu_id != MAIN && mcu_id != SID && (pio_fdebug & 0x0f000000)) {
            stop_reason = STOP_PIO_TX_STALL;
            snprintf(stop_message, sizeof stop_message, "%s PIO %d TX STALL: %d", chips[mcu_id].name,
                     pio, (pio_fdebug >> 24) & 15);
          } else if (pio_fdebug & 0x000f0000) {
            stop_reason = STOP_PIO_TX_OVERFLOW;
            snprintf(stop_message, sizeof stop_message, "%s PIO %d TX OVERFLOW: %d", chips[mcu_id].name,
                     pio, (pio_fdebug >> 16) & 15);
          } else if (pio_fdebug & 0x00000f00) {
            stop_reason = STOP_PIO_RX_UNDERFLOW;
            snprintf(stop_message, sizeof stop_message, "%s PIO %d RX UNDERFLOW: %d", chips[mcu_id].name,
                     pio, (pio_fdebug >> 8) & 15);
          }
        }
      }
    }
    if (stop_reason != STOP_NONE) dump_and_exit();

    int32_t main_pc = chip_riscv_core(&chips[0], 0)->pc;
    if (main_cycle_start_off == 0 && strcmp(chips[0].tag[0], "cycle start") == 0) {
      main_cycle_start_off = main_pc;
      main_cycle_start_at = chip_cycles(&chips[0]);
    } else if (main_pc == main_cycle_start_off) {
      int32_t addr6510 = (int32_t)RP2350_readUint16(chips[0].u.rp2350, (uint32_t)cpu_addr_off);
      LoopStat s = {.startCycle = main_cycle_start_at,
                    .duration = chip_cycles(&chips[0]) - main_cycle_start_at,
                    .idle = main_idle_cycles,
                    .idle2 = main_idle2_cycles,
                    .vic_h = vic_h,
                    .vic_l = vic_l,
                    .addr6510 = addr6510,
                    .cycle6510 = cycles_6510};
      push_stat(main_loop_stats, MAIN_LOOP_STATS_CAP, &main_loop_stats_count, s);
      cycles_6510++;
      main_idle_cycles = 0;
      main_idle2_cycles = 0;
      vic_h++;
      if (vic_h > 62) {
        vic_h = 0;
        vic_l++;
        if (vic_l >= 312) vic_l = 0;
      }
      main_cycle_start_at = chip_cycles(&chips[0]);
      type_keys(main_cycle_start_at);
    } else if (strcmp(chips[0].tag[0], "_quit") == 0) {
      stop_reason = STOP_QUIT_TAG;
      snprintf(stop_message, sizeof stop_message, "Debug encountered _quit");
      dump_and_exit();
    }

    int32_t addr6510_now = (int32_t)RP2350_readUint16(chips[0].u.rp2350, (uint32_t)cpu_addr_off);
    if (do_tracing) {
      log_state();
      if (debug_crash_cycle > 0 && chip_cycles(&chips[0]) > debug_crash_cycle) {
        stop_reason = STOP_DEBUG_CYCLE_LIMIT;
        snprintf(stop_message, sizeof stop_message, "Debug end tracing");
        dump_and_exit();
      }
    } else {
      if (debug_crash_cycle > 0 && chip_cycles(&chips[0]) > debug_crash_cycle - 10000) do_tracing = true;
      if (debug_trace_from_emu_cycle > 0 && cycles_6510 > debug_trace_from_emu_cycle) {
        do_tracing = true;
        debug_crash_cycle = chip_cycles(&chips[0]) + 4200;
      }
      if (debug_trace_from_emu_addr > 0 && addr6510_now == debug_trace_from_emu_addr) {
        do_tracing = true;
        debug_crash_cycle = chip_cycles(&chips[0]) + 4200;
      }
    }

    if (got_sigint) {
      stop_reason = STOP_SIGINT;
      snprintf(stop_message, sizeof stop_message, "Debug caught sigint");
      dump_and_exit();
    }
  }
}
