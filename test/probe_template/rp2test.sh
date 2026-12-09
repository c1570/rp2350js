#!/bin/bash
# Flashes a UF2 onto an RP2040/RP2350 board that runs probe firmware and captures its serial
# output until END_OF_TEST (at most 20 s).
#
# Run it through sudo: the bootloader drive is mounted for whoever is logged in at the desktop
# (/run/media/<user>/RP2350, or RPI-RP2 for an RP2040), which the calling user cannot write
# to. The log is handed back to the calling user ($SUDO_USER).
#
#   sudo test/probe_template/rp2test.sh probe.uf2
#
# The UF2 must belong to the calling user. The output goes to /tmp/rp2_serialout_*.txt.
# The board has to run firmware with USB stdio (see probe.c), so a 1200 baud touch on the
# serial port reboots it into the bootloader.
#
# Adjust TTYACM below to your setup.

if [[ -z $SUDO_USER ]]; then
  echo "Run through sudo" >&2
  exit 1
fi

TTYACM=/dev/ttyACM0  # the board's serial device
LOGTMPNAME=/tmp/rp2_serialout_XXXXXX.txt

FILE="$1"
owner=$(stat -c %U -- "$FILE") || exit 1
if [[ $owner != "$SUDO_USER" ]]; then
  echo "Incorrect file owner"
  exit 1
fi

# Sets RPPATH to the mounted bootloader drive, whichever user it is mounted for
find_rp() {
  local dir
  for dir in /run/media/*/RP2350 /run/media/*/RPI-RP2; do
    if mountpoint -q "$dir"; then
      RPPATH=$dir/
      return 0
    fi
  done
  return 1
}

echo "Booting RP2 to bootloader..."
stty -F $TTYACM 1200
sleep 0.3
echo "Waiting for RP mass storage to come up..."
for ((i=0; i<300; i++)); do   # max 30 s
  find_rp && break
  sleep 0.1
done
find_rp || { echo "FATAL: timeout" >&2; exit 1; }
while [ -e $TTYACM ]; do sleep 0.1; done

echo "Flashing new firmware..."
LOGFILE=$(mktemp $LOGTMPNAME)
ls -lha "$FILE"
if [[ ! -e $RPPATH ]]; then echo "RP2 not connected" ; exit 1 ; fi
cp "$FILE" "$RPPATH"
sync
echo "Waiting for serial to come up..."
udevadm wait --timeout=10 $TTYACM

echo "Flashing complete, capturing output until END_OF_TEST, max 20secs..."
timeout 20s sed -u -n '/^END_OF_TEST\r\?$/q;p' $TTYACM > $LOGFILE

chown "$SUDO_USER" $LOGFILE
echo "Output is in $LOGFILE"
