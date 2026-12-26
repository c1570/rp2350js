# Notes for coding agents

## Transpiling to C: numbers are doubles in TypeScript only

`cts2c` transpiles `src/` to C ([cts2c/README.md](cts2c/README.md)). Every `number` without a marker
type becomes an **`int32_t`** there. The TypeScript tests can't see what that breaks, and it often
breaks late: 2^31 ns are over after 2.1 s of emulated time, 2^31 cycles after some seconds.
Timers, clocks, cycle counters and DMA pacing are the usual victims.

Marker types are in `src/utils/types.ts`. Use them for fields, locals, parameters **and** return
types, including getters:

| Value                                                                  | Type      | C          |
| ---------------------------------------------------------------------- | --------- | ---------- |
| nanoseconds, ticks, anything with a fraction (dividers!) or from a `/` | `Float64` | `double`   |
| cycle counts and other whole numbers beyond 32 bits                    | `Int53`   | `int64_t`  |
| addresses, register values that are compared, divided or shown         | `Uint32`  | `uint32_t` |

Further traps:

- A plain copy (`const now = clock.getNanos()`) takes over the type, but any arithmetic without an
  annotation is `int32_t`: `const delta = now - start` truncates although both sides are `Float64`.
  The same goes for `let x = 0` and for getters without a return type.
- Differences that can be negative must not be `Uint32`: they wrap, and `%` then gives another result
  unless the divisor is a power of two.
- `top + 1` for `top = 0xffffffff` is 0 in C. Do the arithmetic in `Float64`.
- `%` on `Float64` only becomes `fmod()` in some shapes; otherwise it doesn't compile. For whole
  numbers, `a - Math.floor(a / b) * b` works everywhere and is never negative.
- `Math.round` becomes `round()`, which rounds negative halves the other way. Use
  `Math.floor(x + 0.5)`.
- C has one namespace: functions of the same name in two modules must have the same code. cts2c
  refuses anything else.
- Save states: `s.i32()` drops fractions and high bits in TypeScript too; use `s.f64()`. A changed
  layout or meaning needs a new `SAVE_STATE_VERSION`.

After changing such code, look at the generated function in `build/transpile/rp2350js-c.h`, let gcc
list the values that lose their fraction or high bits, and run the checks (one after the other, they
share `build/transpile`):

```sh
npm run cts2c:full      # must compile without errors
gcc -xc -c -Wfloat-conversion -o /dev/null build/transpile/rp2350js-c.h
npm run cts2c:checks
CTS2C_PARITY=1 npx vitest run cts2c
```

The parity check includes a run past 2^31 and 2^32 ns and cycles. Add new peripherals to its script,
`cts2c/peripheral-script.ts`.
