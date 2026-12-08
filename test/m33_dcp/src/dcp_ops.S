// Callable wrappers around the pico-sdk canned DCP sequences (hardware/dcp_canned.inc.S)
// for dcp_check.c. Doubles and floats are passed and returned as raw bit patterns in
// core registers. None of these save the DCP state, so they must not be called from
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

// ---- double binary operations: (a in r0:r1, b in r2:r3) -> r0:r1

func t_dadd
  dcp_dadd_m r0,r1,r0,r1,r2,r3
  bx lr

func t_dsub
  dcp_dsub_m r0,r1,r0,r1,r2,r3
  bx lr

func t_dmul
  push {r4-r6,lr}
  dcp_dmul_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r4,r5,r6
  pop {r4-r6,pc}

func t_ddiv
  dcp_ddiv_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r12
  bx lr

func t_ddiv_fast
  dcp_ddiv_fast_m r0,r1,r0,r1,r2,r3,r0,r1,r2,r3,r12
  bx lr

// ---- double unary operations: (a in r0:r1) -> r0:r1 or r0

func t_dsqrt
  dcp_dsqrt_m r0,r1,r0,r1,r0,r1,r2,r3,r12
  bx lr

func t_dsqrt_fast
  dcp_dsqrt_fast_m r0,r1,r0,r1,r0,r1,r2,r3,r12
  bx lr

func t_dclassify
  dcp_dclassify_m r0,r0,r1
  bx lr

func t_dcmp
  dcp_dcmp_m r0,r0,r1,r2,r3
  bx lr

func t_d2f
  dcp_double2float_m r0,r0,r1
  bx lr

func t_d2i
  dcp_double2int_m r0,r0,r1
  bx lr

func t_d2ui
  dcp_double2uint_m r0,r0,r1
  bx lr

func t_d2i_r
  dcp_double2int_r_m r0,r0,r1
  bx lr

func t_d2ui_r
  dcp_double2uint_r_m r0,r0,r1
  bx lr

// ---- integer to double / float

func t_i2d
  dcp_int2double_m r0,r1,r0
  bx lr

func t_ui2d
  dcp_uint2double_m r0,r1,r0
  bx lr

func t_i2f
  dcp_int2float_m r0,r0
  bx lr

func t_ui2f
  dcp_uint2float_m r0,r0
  bx lr

// ---- float operations: (a in r0, b in r1) -> r0

func t_fadd
  dcp_fadd_m r0,r0,r1
  bx lr

func t_fsub
  dcp_fsub_m r0,r0,r1
  bx lr

func t_fmul
  dcp_fmul_m r0,r0,r1,r0,r1
  bx lr

func t_fdiv
  dcp_fdiv_m r0,r0,r1,r0,r1,r2,r3
  bx lr

func t_fdiv_fast
  dcp_fdiv_fast_m r0,r0,r1,r0,r1,r2
  bx lr

func t_fsqrt
  dcp_fsqrt_m r0,r0,r0,r1,r2,r3
  bx lr

func t_fsqrt_fast
  dcp_fsqrt_fast_m r0,r0,r0,r1,r2,r3
  bx lr

func t_fclassify
  dcp_fclassify_m r0,r0
  bx lr

func t_fcmp
  dcp_fcmp_m r0,r0,r1
  bx lr

// (a in r0, b in r1) -> exact double product in r0:r1
func t_fxprod
  dcp_fxprod_m r0,r1,r0,r1,r2,r3
  bx lr

func t_f2d
  dcp_float2double_m r0,r1,r0
  bx lr

func t_f2i
  dcp_float2int_m r0,r0
  bx lr

func t_f2ui
  dcp_float2uint_m r0,r0
  bx lr

func t_f2i_r
  dcp_float2int_r_m r0,r0
  bx lr

func t_f2ui_r
  dcp_float2uint_r_m r0,r0
  bx lr

// ---- raw probes of intermediate values, each ending with a read that clears 'engaged'

// (y in r0:r1, uint32_t out[2]): RYMR = { 1/y seed Q31, y Q31 }
func t_probe_rymr
  WYUP r0,r1
  RYMR r0,r1
  strd r0,r1,[r2]
  RDDA r0,r1
  bx lr

// (x in r0:r1, uint32_t out[2]): RXMQ after SQR0 = { 1/sqrt(x) seed Q31, x Q30 }
func t_probe_rxmq
  WXUP r0,r1
  SQR0
  RXMQ r0,r1
  strd r0,r1,[r2]
  RDDQ r0,r1
  bx lr

// (x in r0:r1, y in r2:r3, uint32_t out[7] on the stack):
// { xm lo, xm hi, ym lo, ym hi, REFD lo, REFD hi } after WXUP, WYUP, ADD0, then RCMP
func t_probe_state
  ldr r12,[sp]
  WXUP r0,r1
  WYUP r2,r3
  ADD0
  PXMD r0,r1
  strd r0,r1,[r12,#0]
  PYMD r0,r1
  strd r0,r1,[r12,#8]
  PEFD r0,r1
  strd r0,r1,[r12,#16]
  RCMP r0
  str r0,[r12,#24]
  bx lr

// () -> PCMP words { idle, after WXUP, after RDDA } packed into one word by nibble
func t_probe_engaged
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
