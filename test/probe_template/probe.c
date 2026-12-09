/* Probe firmware template.
 *
 * Boot sequence: wait for a USB serial connection, print TEST, run probe_run(), wait 1 s,
 * print END_OF_TEST, flush, then keep the watchdog fed in a loop.
 *
 * A hang or a fault reboots through the watchdog; any watchdog-caused reboot goes straight to
 * the USB bootloader, so a crashed probe can be reflashed without a button press.
 */
#include <stdio.h>
#include "pico/stdlib.h"
#include "pico/bootrom.h"
#include "hardware/watchdog.h"
#include "hardware/uart.h"

#define WATCHDOG_MS 8000

/* Fault report over the raw UART: the USB stack cannot run inside a fault. */
static void fault_str(const char *s) {
  while (*s) uart_putc_raw(uart0, *s++);
}

void __attribute__((used, noreturn)) hardfault_c(uint32_t *frame) {
  (void)frame;
  fault_str("\nHARDFAULT\n");
  watchdog_reboot(0, 0, 0);
  while (1) {}
}

void __attribute__((naked)) isr_hardfault(void) {
  __asm volatile("tst lr, #4\n ite eq\n mrseq r0, msp\n mrsne r0, psp\n b hardfault_c\n");
}

/* Test body: printed between TEST and END_OF_TEST. */
static void probe_run(void) {
}

int main(void) {
  /* A watchdog-caused reboot (hang or crash) goes straight to the bootloader. */
  if (watchdog_caused_reboot()) reset_usb_boot(0, 0);

  stdio_init_all();
  watchdog_enable(WATCHDOG_MS, 1);

  while (!stdio_usb_connected()) {
    sleep_ms(10);
    watchdog_update();
  }
  sleep_ms(200); /* give the host time to open the port */

  printf("TEST\n");
  probe_run();
  for (int i = 0; i < 10; i++) {
    sleep_ms(100);
    watchdog_update();
  }
  printf("END_OF_TEST\n");
  stdio_flush();

  while (1) {
    watchdog_update();
    sleep_ms(100);
  }
}
