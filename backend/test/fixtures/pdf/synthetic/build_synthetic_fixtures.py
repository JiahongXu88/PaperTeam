#!/usr/bin/env python3
"""Rebuild the synthetic PDF fixtures next to this script from their LaTeX sources.

The built PDFs are committed, so tests never need a TeX installation. Run this only
after editing a .tex source:

    python backend/test/fixtures/pdf/synthetic/build_synthetic_fixtures.py

Requires `xelatex` on PATH (MiKTeX / TeX Live) plus ctex, fancyhdr, booktabs and the
open Fandol fonts (ctex `fontset=fandol`). Each source is compiled twice so TOC
anchors and page references are resolved.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

SOURCES = [
    "synthetic_zh_bilingual.tex",
    "synthetic_en_twocolumn.tex",
    "synthetic_zh_noheader.tex",
    "synthetic_zh_floatbreak.tex",
]


def main() -> int:
    here = Path(__file__).resolve().parent
    xelatex = shutil.which("xelatex")
    if xelatex is None:
        print("xelatex not found on PATH", file=sys.stderr)
        return 2
    for name in SOURCES:
        for _ in range(2):
            completed = subprocess.run(
                [xelatex, "-interaction=nonstopmode", "-halt-on-error", name],
                cwd=here,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            if completed.returncode != 0:
                print(f"FAILED: {name} (see {here / (name + '.log')})", file=sys.stderr)
                return 1
        pdf = here / (Path(name).stem + ".pdf")
        print(f"built {pdf.name} ({pdf.stat().st_size} bytes)")
        for suffix in (".aux", ".log", ".out"):
            (here / (Path(name).stem + suffix)).unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
