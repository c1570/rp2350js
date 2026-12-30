// Writes cnm recordings (FORMAT.md). Needs zlib (-lz).
#pragma once

#include <ctype.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

#define REC_PARTS 8
#define REC_SOUND_RATE 44100

typedef struct {
  char type[4];
  uint32_t mask;
  double cycles;
  double offset;
} RecIndexEntry;

typedef struct {
  FILE* f;
  double offset;
  RecIndexEntry* index;
  uint32_t indexCount, indexCap;
  uint8_t* prev; // parts of the previous snapshot, one after the other
  uint32_t prevSize[REC_PARTS];
  size_t prevCap;
  uint8_t* scratch;
  size_t scratchCap;
  uint8_t* packed;
  size_t packedCap;
} Recording;

static void rec_fail(const char* what) {
  fprintf(stderr, "Recording failed: ");
  perror(what);
  exit(1);
}

static void rec_reserve(uint8_t** buf, size_t* cap, size_t size) {
  if (*cap >= size) return;
  *buf = realloc(*buf, size);
  if (!*buf) rec_fail("out of memory");
  *cap = size;
}

static void rec_write(Recording* r, const void* data, size_t size) {
  if (size && fwrite(data, 1, size, r->f) != size) rec_fail("write");
  r->offset += size;
}

// One chunk: an uncompressed head, then an optional second part.
static void rec_chunk(Recording* r, const char* type, const void* head, size_t headSize,
                      const void* body, size_t bodySize) {
  uint32_t size = (uint32_t)(headSize + bodySize);
  rec_write(r, type, 4);
  rec_write(r, &size, 4);
  rec_write(r, head, headSize);
  rec_write(r, body, bodySize);
  rec_write(r, "\0\0\0", (4 - size % 4) % 4);
}

static void rec_chunk_zlib(Recording* r, const char* type, const void* head, size_t headSize,
                           const void* body, size_t bodySize, int level) {
  uLongf packedSize = compressBound(bodySize);
  rec_reserve(&r->packed, &r->packedCap, packedSize);
  if (compress2(r->packed, &packedSize, body, bodySize, level) != Z_OK) rec_fail("compress");
  rec_chunk(r, type, head, headSize, r->packed, packedSize);
}

static void rec_index_add(Recording* r, const char* type, uint32_t mask, double cycles) {
  if (r->indexCount == r->indexCap) {
    r->indexCap = r->indexCap ? r->indexCap * 2 : 1024;
    r->index = realloc(r->index, r->indexCap * sizeof *r->index);
    if (!r->index) rec_fail("out of memory");
  }
  RecIndexEntry* e = &r->index[r->indexCount++];
  memcpy(e->type, type, 4);
  e->mask = mask;
  e->cycles = cycles;
  e->offset = r->offset;
}

static void rec_open(Recording* r, const char* path) {
  memset(r, 0, sizeof *r);
  r->f = fopen(path, "wb");
  if (!r->f) rec_fail(path);
  uint32_t version[2] = {4, 0};
  rec_write(r, "CNMREC\0", 8);
  rec_write(r, version, sizeof version);
}

static void rec_snapshot(Recording* r, double cycles, const uint8_t* const parts[REC_PARTS],
                         const uint32_t sizes[REC_PARTS], bool full) {
  size_t total = 0;
  for (int i = 0; i < REC_PARTS; i++) total += sizes[i];
  rec_reserve(&r->scratch, &r->scratchCap, total);

  struct {
    double cycles;
    uint32_t mask, zero, sizes[REC_PARTS];
  } head = {.cycles = cycles};
  uint8_t* dst = r->scratch;
  const uint8_t* old = r->prev;
  for (int i = 0; i < REC_PARTS; i++) {
    head.sizes[i] = sizes[i];
    if (!full && sizes[i] == r->prevSize[i]) {
      head.mask |= 1u << i;
      for (uint32_t k = 0; k < sizes[i]; k++) dst[k] = parts[i][k] ^ old[k];
    } else {
      memcpy(dst, parts[i], sizes[i]);
    }
    dst += sizes[i];
    old += r->prevSize[i];
  }
  rec_index_add(r, "SNAP", head.mask, cycles);
  rec_chunk_zlib(r, "SNAP", &head, sizeof head, r->scratch, total, head.mask ? 4 : 6);

  rec_reserve(&r->prev, &r->prevCap, total);
  dst = r->prev;
  for (int i = 0; i < REC_PARTS; i++) {
    memcpy(dst, parts[i], sizes[i]);
    dst += sizes[i];
    r->prevSize[i] = sizes[i];
  }
}

static void rec_frame(Recording* r, double cycles, uint32_t width, uint32_t height,
                      const uint8_t* pixels) {
  struct {
    double cycles;
    uint32_t width, height;
  } head = {cycles, width, height};
  rec_index_add(r, "FRAM", 0, cycles);
  rec_chunk_zlib(r, "FRAM", &head, sizeof head, pixels, (size_t)width * height, 6);
}

// 16 bit samples; `cycles` is when number `first` starts.
static void rec_sound(Recording* r, double cycles, uint32_t first, const int16_t* samples,
                      uint32_t count) {
  struct {
    double cycles;
    uint32_t first, rate;
  } head = {cycles, first, REC_SOUND_RATE};
  rec_index_add(r, "AUDI", 0, cycles);
  rec_chunk_zlib(r, "AUDI", &head, sizeof head, samples, count * sizeof *samples, 6);
}

// `message` must not contain characters that JSON escapes.
static void rec_close(Recording* r, double cycles, const char* reason, const char* message) {
  char json[512];
  int n = snprintf(json, sizeof json, "{\"mainCycles\":%.0f,\"reason\":\"%s\",\"message\":\"%s\"}",
                   cycles, reason, message);
  rec_chunk(r, "ENDR", json, (size_t)n, NULL, 0);
  double indexOffset = r->offset;
  uint32_t count[2] = {r->indexCount, 0};
  rec_chunk(r, "INDX", count, sizeof count, r->index, r->indexCount * sizeof *r->index);
  rec_chunk(r, "TAIL", &indexOffset, sizeof indexOffset, NULL, 0);
  if (fclose(r->f)) rec_fail("close");
  r->f = NULL;
}

// ─── Text inputs ────────────────────────────────────────────────────────
// Returns NULL if the file doesn't exist.
static char* rec_read_file(const char* path, size_t* size) {
  FILE* f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  rewind(f);
  char* text = malloc((size_t)n + 1);
  if (!text || fread(text, 1, (size_t)n, f) != (size_t)n) rec_fail(path);
  text[n] = '\0';
  fclose(f);
  *size = (size_t)n;
  return text;
}

// Cuts absolute paths below a home directory down to the file name, in place: they name the
// person who built the firmware.
static size_t rec_strip_home_paths(char* text) {
  static const char* roots[] = {"/home/", "/Users/", "/root/"};
  char* out = text;
  for (char* in = text; *in;) {
    bool isPath = false;
    for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++)
      isPath |= *in == '/' && strncmp(in, roots[i], strlen(roots[i])) == 0;
    if (isPath) {
      char* end = in + strcspn(in, " \t\r\n:\"'()<>,;");
      while (end[-1] != '/') end--;
      in = end;
    } else {
      *out++ = *in++;
    }
  }
  *out = '\0';
  return (size_t)(out - text);
}

static bool rec_is_symbol_address(unsigned long a) { return a >= 0x10000000ul && a < 0x30000000ul; }

// GNU ld map -> "<address> <size> <name>\n" lines. Global symbols have a line of their own; static
// functions and variables only show up through the name of their section (-ffunction-sections).
static char* rec_symbols_from_map(const char* map, size_t* size) {
  size_t cap = strlen(map) + 1, n = 0;
  char* out = malloc(cap);
  if (!out) rec_fail("out of memory");
  char section[256] = "";
  // The memory map follows the list of discarded sections.
  const char* p = strstr(map, "Linker script and memory map");
  for (p = p ? p : map; *p;) {
    size_t len = strcspn(p, "\n");
    char line[1024];
    size_t copy = len < sizeof line - 1 ? len : sizeof line - 1;
    memcpy(line, p, copy);
    line[copy] = '\0';
    p += len + (p[len] == '\n');

    char name[256] = "", extra[8] = "";
    unsigned long addr = 0, bytes = 0;
    const char* rest = line;
    if (line[0] == ' ' && line[1] == '.') { // " .text.name [0xaddr 0xsize file]"
      sscanf(line, " %255s", section);
      rest = line + 1 + strlen(section);
    } else if (sscanf(line, " 0x%lx %255s %7s", &addr, name, extra) == 2 &&
               (isalpha((unsigned char)name[0]) || name[0] == '_')) {
      if (rec_is_symbol_address(addr) && n + 300 < cap)
        n += (size_t)sprintf(out + n, "%08lx 0 %s\n", addr, name);
      continue;
    }
    if (section[0] && sscanf(rest, " 0x%lx 0x%lx", &addr, &bytes) == 2) {
      const char* s = strchr(section + 1, '.');
      if (s && strncmp(s, ".startup.", 9) == 0) s += 8;
      if (s && s[1] && bytes && rec_is_symbol_address(addr) && n + 300 < cap)
        n += (size_t)sprintf(out + n, "%08lx %lx %s\n", addr, bytes, s + 1);
      section[0] = '\0';
    }
  }
  *size = n;
  return out;
}
