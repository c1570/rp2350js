// Probe wrappers for probe.c. The DCP instruction macros come from a generated copy of
// the SDK's dcp_instr.inc.S (probe_dcp_instr.inc.S) that ends each of them in SNAP_HOOK. While snap_on is set,
// the hook stores the non-engaging peek of the whole DCP state (xm, ym, efd, xvd,
// cmp: eight words) at the next slot of the buffer that r8 points to, so a canned
// sequence run through a t_trace_* wrapper leaves one snapshot per DCP instruction.
// The wrappers return the number of snapshots taken.

.syntax unified
.cpu cortex-m33
.thumb
.text

.set snap_on, 0
.set snap_index, 0

.macro SNAP
  PXMD r9,r10
  strd r9,r10,[r8,#(snap_index*32+0)]
  PYMD r9,r10
  strd r9,r10,[r8,#(snap_index*32+8)]
  PEFD r9,r10
  strd r9,r10,[r8,#(snap_index*32+16)]
  PXVD r9
  str r9,[r8,#(snap_index*32+24)]
  PCMP r9
  str r9,[r8,#(snap_index*32+28)]
  .set snap_index, snap_index+1
.endm

.macro SNAP_HOOK
  .if snap_on
    .set snap_on, 0
    SNAP
    .set snap_on, 1
  .endif
.endm

#include "probe_dcp_instr.inc.S"
#include "hardware/dcp_canned.inc.S"

.macro func name
.global \name
.type \name,%function
.thumb_func
.p2align 2
\name:
.endm

// Plain probes (no hook): out[0], out[1] = the two words read mid-sequence.

// (y in r0:r1, out in r2): RYMR = { 1/y seed Q31, y Q31 }
func t_rymr
  WYUP r0,r1
  RYMR r0,r1
  strd r0,r1,[r2]
  RDDA r0,r1
  bx lr

// (x in r0:r1, out in r2): RXMQ after SQR0 = { 1/sqrt(x) seed Q31, x Q30 }
func t_rxmq
  WXUP r0,r1
  SQR0
  RXMQ r0,r1
  strd r0,r1,[r2]
  RDDQ r0,r1
  bx lr

// () -> PCMP bits 31:28 { idle, after WXUP, after RDDA } packed by nibble
func t_engaged
  push {r4,lr}
  PCMP r4
  lsrs r4,r4,#28
  movs r0,#0
  movs r1,#0
  WXUP r0,r1
  PCMP r2
  lsrs r2,r2,#28
  orr r4,r4,r2,lsl#4
  RDDA r0,r1
  PCMP r2
  lsrs r2,r2,#28
  orr r0,r4,r2,lsl#8
  pop {r4,pc}

// (x in r0:r1) -> RXVD
func t_rxvd
  WXUP r0,r1
  RXVD r0
  bx lr

// Traced canned sequences.

.macro tracefunc name
func \name
  push {r4-r10,lr}
  .set snap_index, 0
  .set snap_on, 1
.endm

.macro traceend
  .set snap_on, 0
  movs r0,#snap_index
  pop {r4-r10,pc}
.endm

// (x in r0:r1, y in r2:r3, out on the stack)
tracefunc t_trace_dadd
  ldr r8,[sp,#32]
  dcp_dadd_m r0,r1,r0,r1,r2,r3
traceend

tracefunc t_trace_dmul
  ldr r8,[sp,#32]
  dcp_dmul_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r4,r5,r6
traceend

tracefunc t_trace_ddiv
  ldr r8,[sp,#32]
  dcp_ddiv_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r12
traceend

// (x in r0:r1, out in r2)
tracefunc t_trace_dsqrt
  mov r8,r2
  dcp_dsqrt_m r0,r1,r0,r1,r0,r1,r2,r3,r12
traceend

// (x in r0, out in r1)
tracefunc t_trace_i2d
  mov r8,r1
  dcp_int2double_m r0,r1,r0
traceend

// (x in r0:r1, out in r2)
tracefunc t_trace_d2i
  mov r8,r2
  dcp_double2int_m r0,r0,r1
traceend

tracefunc t_trace_d2i_r
  mov r8,r2
  dcp_double2int_r_m r0,r0,r1
traceend

// Canned sequences without tracing, for p_* results on special operands.

func p_dadd
  dcp_dadd_m r0,r1,r0,r1,r2,r3
  bx lr

func p_dsub
  dcp_dsub_m r0,r1,r0,r1,r2,r3
  bx lr

func p_dmul
  push {r4-r6,lr}
  dcp_dmul_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r4,r5,r6
  pop {r4-r6,pc}

func p_ddiv
  dcp_ddiv_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r12
  bx lr

func p_dsqrt
  dcp_dsqrt_m r0,r1,r0,r1,r0,r1,r2,r3,r12
  bx lr

func p_d2f
  dcp_double2float_m r0,r0,r1
  bx lr

func p_f2d
  dcp_float2double_m r0,r1,r0
  bx lr

func p_fadd
  dcp_fadd_m r0,r0,r1
  bx lr

func p_fsub
  dcp_fsub_m r0,r0,r1
  bx lr

func p_fmul
  dcp_fmul_m r0,r0,r1,r0,r1
  bx lr

func p_fdiv
  dcp_fdiv_m r0,r0,r1,r0,r1,r2,r3
  bx lr

func p_fsqrt
  dcp_fsqrt_m r0,r0,r0,r1,r2,r3
  bx lr
