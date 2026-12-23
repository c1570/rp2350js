// Register-level DMA helpers shared by the probes.
#ifndef DMA_H_
#define DMA_H_

#include "hardware/resets.h"
#include "hardware/structs/dma.h"
#include "hardware/structs/dma_debug.h"
#include "hardware/sync.h"
#include "probe.h"

#define CTRL(ch, treq, chain)                                                          \
  (DMA_CH0_CTRL_TRIG_EN_BITS | 2u << DMA_CH0_CTRL_TRIG_DATA_SIZE_LSB |                 \
   (uint32_t)(chain) << DMA_CH0_CTRL_TRIG_CHAIN_TO_LSB |                               \
   (uint32_t)(treq) << DMA_CH0_CTRL_TRIG_TREQ_SEL_LSB | DMA_CH0_CTRL_TRIG_INCR_WRITE_BITS)
#define PERMANENT DMA_CH0_CTRL_TRIG_TREQ_SEL_VALUE_PERMANENT
#define BUSY(n) ((dma_hw->ch[n].ctrl_trig & DMA_CH0_CTRL_TRIG_BUSY_BITS) != 0)

static inline void dma_reset(void) { reset_unreset_block_num_wait_blocking(RESET_DMA); }

// Sets a channel up without triggering it.
static inline void prepare(int ch, volatile const void *from, volatile void *to, uint32_t count,
                           uint32_t ctrl) {
  dma_hw->ch[ch].al1_ctrl = ctrl;
  dma_hw->ch[ch].read_addr = (uintptr_t)from;
  dma_hw->ch[ch].write_addr = (uintptr_t)to;
  dma_hw->ch[ch].transfer_count = count;
}

#endif
