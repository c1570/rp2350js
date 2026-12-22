#!/usr/bin/env python3
"""Generates the 20x20 cm rp2350js poster (SVG, then PDF via Inkscape).

    python3 build-scripts/poster.py [output.pdf]

Default output is build/poster/rp2350js.pdf; the SVG is written next to it.
Needs Inkscape and the Ubuntu Sans / Ubuntu Sans Mono fonts. Text is converted
to outlines, so the PDF itself embeds no fonts.
"""
import os
import subprocess
import sys

RED = "#c51a4a"
DARK = "#1d1d1f"
GREY = "#9a9a9a"

KEYWORD_ROWS = [
    "RP2040 · RP2350 · Raspberry Pi Pico / Pico 2",
    "RISC-V Hazard3 · ARM Cortex-M33 · bootrom · dual core",
    "PIO · DMA · GPIO · flash / XIP · PSRAM · USB · UART · SPI · I2C",
    "GDB · MCP server · agent skill · cycle profiler",
    "near accurate timing · save states · time rewind",
    "MicroPython · Linux · CI testing · hardware-checked",
]


def chip_pins():
    # Six pins per side around the chip body (x 76..124, y 17..65).
    count, pitch = 6, 7
    pins = []
    for i in range(count):
        x = 100 - pitch * (count - 1) / 2 + i * pitch
        y = 41 - pitch * (count - 1) / 2 + i * pitch
        pins += [
            f'<rect x="{x - 1.6:.2f}" y="11" width="3.2" height="6" rx="0.6"/>',
            f'<rect x="{x - 1.6:.2f}" y="65" width="3.2" height="6" rx="0.6"/>',
            f'<rect x="70" y="{y - 1.6:.2f}" width="6" height="3.2" rx="0.6"/>',
            f'<rect x="124" y="{y - 1.6:.2f}" width="6" height="3.2" rx="0.6"/>',
        ]
    return "".join(pins)


def keywords():
    dot = f'<tspan fill="{RED}">·</tspan>'
    return "\n".join(
        f'<text x="100" y="{140 + i * 7.6:.1f}" text-anchor="middle">{row.replace("·", dot)}</text>'
        for i, row in enumerate(KEYWORD_ROWS)
    )


def svg():
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="200mm" viewBox="0 0 200 200">
<rect width="200" height="200" fill="#ffffff"/>
<g fill="{GREY}">{chip_pins()}</g>
<rect x="76" y="17" width="48" height="48" rx="4" fill="{DARK}"/>
<circle cx="82" cy="23" r="1.6" fill="#555"/>
<text x="100" y="44.6" text-anchor="middle" font-family="Ubuntu Sans" font-weight="700" font-size="10" fill="{GREY}">rp2350</text>
<text x="100" y="106" text-anchor="middle" font-family="Ubuntu Sans" font-weight="800" font-size="36" fill="{DARK}" letter-spacing="-0.8">rp2350<tspan fill="{RED}">js</tspan></text>
<text x="100" y="119" text-anchor="middle" font-family="Ubuntu Sans" font-size="7" fill="#444">Raspberry Pi Pico (2) emulator</text>
<rect x="70" y="126" width="60" height="0.5" fill="{RED}"/>
<g font-family="Ubuntu Sans" font-size="5" fill="{DARK}">
{keywords()}
</g>
<text x="100" y="188" text-anchor="middle" font-family="Ubuntu Sans Mono" font-size="5.6" fill="{DARK}">https://github.com/c1570/rp2350js</text>
<g transform="translate(164,36) rotate(14)">
<circle r="23" fill="{RED}"/>
<circle r="20.5" fill="none" stroke="#ffffff" stroke-width="0.5" stroke-dasharray="1.2 1"/>
<g font-family="Ubuntu Sans" font-weight="800" fill="#ffffff" text-anchor="middle">
<text y="-6" font-size="6.2">available</text>
<text y="5.5" font-size="11">in C</text>
<text y="13" font-size="6.2">as well</text>
</g></g>
</svg>
'''


def main():
    pdf_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join("build", "poster", "rp2350js.pdf")
    svg_path = os.path.splitext(pdf_path)[0] + ".svg"
    os.makedirs(os.path.dirname(pdf_path) or ".", exist_ok=True)
    with open(svg_path, "w", encoding="utf-8") as f:
        f.write(svg())
    subprocess.run(
        ["inkscape", svg_path, "--export-type=pdf", "--export-text-to-path", f"--export-filename={pdf_path}"],
        check=True,
        stderr=subprocess.DEVNULL,
    )
    print(pdf_path)


if __name__ == "__main__":
    main()
