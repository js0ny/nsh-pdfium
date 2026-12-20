"""Regenerates sample.pdf:

nix shell --impure --expr 'with import (builtins.getFlake "nixpkgs") {}; python3.withPackages (p: [ p.reportlab ])' \
  --command env CJK_FONT=/path/to/a/TrueType/CJK.ttf python3 make_sample.py
"""

import os
from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas

WIDTH, HEIGHT = A4
MARGIN = 64
INK = HexColor("#18181b")
ACCENT = HexColor("#0f766e")

pdfmetrics.registerFont(TTFont("CJK", os.environ["CJK_FONT"]))
pdf = Canvas(str(Path(__file__).with_name("sample.pdf")), pagesize=A4, invariant=1)
pdf.setTitle("Structured Documents, Native Views")
pdf.setAuthor("nsh-pdf")


def heading(text, y, size=20):
    pdf.setFillColor(INK)
    pdf.setFont("Helvetica-Bold", size)
    pdf.drawString(MARGIN, y, text)


def paragraph(lines, y, font="Times-Roman", size=12, leading=18):
    pdf.setFillColor(INK)
    pdf.setFont(font, size)
    for line in lines:
        pdf.drawString(MARGIN, y, line)
        y -= leading
    return y


def outline(title, key, level):
    pdf.bookmarkPage(key)
    pdf.addOutlineEntry(title, key, level)


def link_text(text, y):
    pdf.setFont("Helvetica", 12)
    pdf.setFillColor(ACCENT)
    pdf.drawString(MARGIN, y, text)
    return (MARGIN, y - 4, MARGIN + pdf.stringWidth(text), y + 12)


def box(x, y, label, width=120, height=48):
    pdf.setStrokeColor(ACCENT)
    pdf.setFillColor(HexColor("#ccfbf1"))
    pdf.roundRect(x, y, width, height, 8, stroke=1, fill=1)
    pdf.setFillColor(INK)
    pdf.setFont("Helvetica", 12)
    pdf.drawCentredString(x + width / 2, y + height / 2 - 4, label)


outline("Introduction", "intro", 0)
heading("Structured Documents, Native Views", HEIGHT - 96, 24)
paragraph(
    [
        "A page is more than a picture. Every word on it has a position, every",
        "heading can be reached from the outline, and every link has a target.",
        "Selecting text should therefore yield text, and quoting it should yield a",
        "citation that leads back to the page it came from.",
    ],
    HEIGHT - 140,
)
outline("Reading geometry", "geometry", 1)
heading("Reading geometry", HEIGHT - 250, 16)
paragraph(
    [
        "Each span carries a bounding box in logical points, so a highlight stays",
        "aligned with its words at any zoom level.",
    ],
    HEIGHT - 276,
)
pdf.linkRect("", "pipeline", link_text("Jump to the pipeline figure", HEIGHT - 350), thickness=0)
pdf.linkURL(
    "https://pdfium.googlesource.com/pdfium/",
    link_text("PDFium source repository", HEIGHT - 380),
    thickness=0,
)
pdf.showPage()

outline("Pipeline", "pipeline", 0)
heading("Pipeline", HEIGHT - 96)
paragraph(
    [
        "The figure below is drawn with vector paths. Cropping it returns a sharp",
        "image together with the labels inside the selected region.",
    ],
    HEIGHT - 130,
)
outline("Figure 1", "figure", 1)
pdf.setStrokeColor(INK)
pdf.line(184, 566, 238, 566)
pdf.line(358, 566, 411, 566)
box(64, 542, "Parse")
box(238, 542, "Extract")
box(411, 542, "Render")
paragraph(["Figure 1. Three stages share one parsed document."], 510, "Times-Italic", 11)
pdf.showPage()

outline("Search and citation", "search", 0)
heading("Search and citation", HEIGHT - 96)
paragraph(
    [
        "Search covers the whole document. A phrase that wraps over a line, like this bounding",
        "box, still produces one match with a rectangle on each line.",
    ],
    HEIGHT - 130,
)
outline("CJK text", "cjk", 1)
heading("CJK text", HEIGHT - 210, 16)
paragraph(["注意力机制让模型在处理每个词时，", "都能参考整个句子的上下文。"], HEIGHT - 240, "CJK", 14, 24)
pdf.linkRect("", "intro", link_text("Back to the introduction", HEIGHT - 330), thickness=0)
pdf.save()
