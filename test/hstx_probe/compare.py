#!/usr/bin/env python3
"""Compares two outputs of p_hstx, e.g. of the board and the emulator.

Pins change one sample apart at times, and the CPU isn't equally fast in both: so short runs of samples
may differ by one, longer ones by four, and idle pins by any number.
"""
import sys


def runs(line):
    name, _, rest = line.partition(": " if ": " in line else ":")
    result = []
    for part in rest.split():
        value, _, count = part.partition("*")
        result.append([value, int(count)])
    i = 0
    while i < len(result):
        if result[i][1] == 1 and "level" not in name and i + 1 < len(result):  # one pin was earlier than another
            result[i + 1][1] += 1
            del result[i]
        elif i and result[i][0] == result[i - 1][0]:
            result[i - 1][1] += result[i][1]
            del result[i]
        else:
            i += 1
    # Pins that alternate in both halves of the cycles are idle, too
    i = 0
    while i < len(result):
        k = i
        while k + 2 < len(result) and result[k + 2] == result[k]:
            k += 1
        if k - i > 16:
            result[i:k + 2] = [[min(result[i][0], result[i + 1][0]), 1000]]
        i += 1
    # A capture may start with pins from before the test
    while len(result) > 1 and result[0][1] < 40 and any(n > 40 for _, n in result[1:4]):
        del result[0]
    return name, result


def same(a, b):
    if a and b and a[0][0] == "8" != b[0][0]:  # levels: how soon EN takes effect
        a = a[1:]
    n = min(len(a), len(b)) - 1  # the last one is cut off by the end of the capture
    return abs(len(a) - len(b)) < 60 and all(
        x[0] == y[0] and (abs(x[1] - y[1]) <= (1 if x[1] < 12 else 4) or min(x[1], y[1]) > 30)
        for x, y in zip(a[:n], b[:n]))


def main():
    files = [[l.rstrip("\n") for l in open(p)] for p in sys.argv[1:3]]
    if len(files[0]) != len(files[1]):
        print("different number of lines: %d, %d" % (len(files[0]), len(files[1])))
    different = 0
    for a, b in zip(*files):
        if a == b or ("*" in a and "*" in b and same(runs(a)[1], runs(b)[1])):
            continue
        different += 1
        print("- %s\n+ %s" % (a[:600], b[:600]))
    print("%d of %d lines differ" % (different, len(files[0])))
    return different != 0


sys.exit(main())
