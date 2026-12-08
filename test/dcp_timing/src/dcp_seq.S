// Callable wrappers around whole pico-sdk canned DCP sequences (hardware/dcp_canned.inc.S)
// for dcp_timing.c, to compare the cost of a full sequence as firmware calls it with the
// cost of the same instructions inline. Doubles are passed and returned as raw bit patterns
// in core registers. None of these save the DCP state, so they must not be called from
// interrupt handlers.

#include "hardware/dcp_instr.inc.S"
#include "hardware/dcp_canned.inc.S"

.syntax unified
.cpu cortex-m33
.thumb
.text

.macro func name
.global \name
.type \name,%function
.thumb_func
.p2align 2
\name:
.endm

// Empty callee: the baseline the sequence measurements are taken against
func t_call_dummy
  bx lr

// ---- double operations: (a in r0:r1, b in r2:r3) -> r0:r1

func t_dadd
  dcp_dadd_m r0,r1,r0,r1,r2,r3
  bx lr

func t_dmul
  push {r4-r6,lr}
  dcp_dmul_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r4,r5,r6
  pop {r4-r6,pc}

func t_ddiv
  dcp_ddiv_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r12
  bx lr

// (a in r0:r1) -> r0:r1
func t_dsqrt
  dcp_dsqrt_m r0,r1,r0,r1,r0,r1,r2,r3,r12
  bx lr

// The add sequence twice, to separate a fixed per-call cost from a per-sequence one
func f_dadd2
  dcp_dadd_m r0,r1,r0,r1,r2,r3
  dcp_dadd_m r0,r1,r0,r1,r2,r3
  bx lr
