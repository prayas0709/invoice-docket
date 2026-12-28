#!/usr/bin/env python3
"""
Generates Docket's synthetic fixture set: the procurement master data
(vendors, purchase orders, already-posted invoices) and eleven invoice PDFs.

Every number in the app is either read from these files or computed from them.
Nothing here is random at run time: the script is deterministic, so the fixture
PDFs and the expected decisions in fixtures/manifest.json always agree.

Run from the repo root:  python3 tools/gen_fixtures.py

All companies, GSTINs, bank details and amounts are invented for the case study.
"""

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from decimal import Decimal

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as rl_canvas

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
FIX = os.path.join(ROOT, "fixtures")

PAGE_W, PAGE_H = A4

# --------------------------------------------------------------------------
# GSTIN: 2-digit state + 10-char PAN + entity code + 'Z' + check character
# --------------------------------------------------------------------------

ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"


def gstin_check(base14):
    total = 0
    for i, ch in enumerate(base14):
        v = ALPHABET.index(ch)
        factor = 1 if i % 2 == 0 else 2
        product = v * factor
        total += product // 36 + product % 36
    return ALPHABET[(36 - total % 36) % 36]


def gstin(base14):
    assert len(base14) == 14, base14
    return base14 + gstin_check(base14)


# --------------------------------------------------------------------------
# money formatting: Indian digit grouping, always two decimals
# --------------------------------------------------------------------------


def inr(amount):
    n = Decimal(str(amount)).quantize(Decimal("0.01"))
    neg = n < 0
    s = f"{abs(n):.2f}"
    whole, frac = s.split(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        whole = ",".join(parts) + "," + tail
    return ("-" if neg else "") + whole + "." + frac


_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
         "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"]
_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]


def _two(n):
    if n < 20:
        return _ONES[n]
    return (_TENS[n // 10] + (" " + _ONES[n % 10] if n % 10 else "")).strip()


def amount_in_words(amount):
    """Indian numbering: crore / lakh / thousand / hundred."""
    n = Decimal(str(amount)).quantize(Decimal("0.01"))
    rupees = int(n)
    paise = int((n - rupees) * 100)
    if rupees == 0:
        words = "Zero"
    else:
        parts = []
        for divisor, label in ((10_000_000, "Crore"), (100_000, "Lakh"), (1_000, "Thousand"), (100, "Hundred")):
            if rupees >= divisor:
                chunk, rupees = divmod(rupees, divisor)
                parts.append(f"{_two(chunk) if chunk < 100 else amount_in_words(chunk).split(' Rupees')[0]} {label}")
        if rupees:
            parts.append(_two(rupees))
        words = " ".join(parts)
    out = f"Rupees {words}"
    if paise:
        out += f" and {_two(paise)} Paise"
    return out + " Only"


def parse_amount(text):
    return float(str(text).replace(",", "").replace("₹", "").strip())


def initials(name):
    skip = {"pvt", "ltd", "llp", "india", "and", "&", "private", "limited"}
    words = [w for w in name.replace(".", " ").split() if w.lower().strip(",") not in skip]
    return "".join(w[0].upper() for w in words[:2]) or "V"


# --------------------------------------------------------------------------
# master data
# --------------------------------------------------------------------------

BUYER = {
    "name": "Northline Retail Pvt Ltd",
    "address": ["Unit 200, Prestige Tech Park", "Kadubeesanahalli, Bengaluru 560103", "Karnataka, India"],
    "gstin": gstin("29AABCN1234R1Z"),
}

VENDORS = [
    {
        "id": "V-1042",
        "name": "Brightline Office Supplies Pvt Ltd",
        "short": "Brightline",
        "address": ["14/3 Hosur Road", "Bengaluru 560068", "Karnataka, India"],
        "gstin": gstin("29AAACB4412F1Z"),
        "approved": True,
        "approvedOn": "2024-08-19",
        "category": "Office supplies",
        "bank": "HDFC Bank, Koramangala | A/C 5010 0221 8834 | IFSC HDFC0000512",
        "paymentTerms": "Net 30",
    },
    {
        "id": "V-1073",
        "name": "Kaveri Logistics LLP",
        "short": "Kaveri",
        "address": ["Plot 42, Peenya Industrial Area, Phase II", "Bengaluru 560058", "Karnataka, India"],
        "gstin": gstin("29AACCK7788L1Z"),
        "approved": True,
        "approvedOn": "2023-11-02",
        "category": "Freight & logistics",
        "bank": "ICICI Bank, Peenya | A/C 0042 0117 9902 | IFSC ICIC0000042",
        "paymentTerms": "Net 15",
    },
    {
        "id": "V-1108",
        "name": "Nimbus Cloud Services India Pvt Ltd",
        "short": "Nimbus",
        "address": ["Level 6, Embassy Tech Village", "Devarabeesanahalli, Bengaluru 560103", "Karnataka, India"],
        "gstin": gstin("29AADCN2244M1Z"),
        "approved": True,
        "approvedOn": "2025-02-11",
        "category": "Software & cloud",
        "bank": "Axis Bank, Bellandur | A/C 9180 2044 7712 | IFSC UTIB0000918",
        "paymentTerms": "Net 30",
    },
    {
        "id": "V-1129",
        "name": "Sundar Packaging Works",
        "short": "Sundar",
        "address": ["8, Bommasandra Industrial Area", "Bengaluru 560099", "Karnataka, India"],
        "gstin": gstin("29AAECS9911N1Z"),
        "approved": True,
        "approvedOn": "2024-01-30",
        "category": "Packaging",
        "bank": "Canara Bank, Bommasandra | A/C 1100 4477 2210 | IFSC CNRB0001100",
        "paymentTerms": "Net 45",
    },
    {
        "id": "V-1150",
        "name": "Vantage Print & Media",
        "short": "Vantage",
        "address": ["31, 4th Block, Rajajinagar", "Bengaluru 560010", "Karnataka, India"],
        "gstin": gstin("29AAFVV5566P1Z"),
        "approved": True,
        "approvedOn": "2025-06-04",
        "category": "Print & marketing",
        "bank": "Kotak Mahindra Bank, Rajajinagar | A/C 7712 3300 4415 | IFSC KKBK0000771",
        "paymentTerms": "Net 30",
    },
]

# Known to exist as a company, never onboarded: appears on an invoice as a
# plausible vendor with a well-formed GSTIN, but has no approved vendor record.
UNKNOWN_VENDOR = {
    "id": None,
    "name": "Aurora Facility Services Pvt Ltd",
    "short": "Aurora",
    "address": ["No. 9, Indiranagar 2nd Stage", "Bengaluru 560038", "Karnataka, India"],
    "gstin": gstin("29AAGCA3344Q1Z"),
    "approved": False,
    "bank": "Yes Bank, Indiranagar | A/C 0033 1199 8842 | IFSC YESB0000033",
    "paymentTerms": "Net 15",
}

V = {v["id"]: v for v in VENDORS}

PURCHASE_ORDERS = [
    {
        "poNumber": "PO-2026-0139",
        "vendorId": "V-1042",
        "issuedOn": "2026-11-14",
        "requestedBy": "Facilities",
        "net": 124000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "A4 copier paper, 75 gsm", "hsn": "4802", "qty": 40, "uom": "reams", "rate": 2400.00},
            {"description": "Thermal label rolls, 100x150 mm", "hsn": "4821", "qty": 20, "uom": "boxes", "rate": 1400.00},
        ],
    },
    {
        "poNumber": "PO-2026-0148",
        "vendorId": "V-1042",
        "issuedOn": "2026-11-18",
        "requestedBy": "Facilities",
        "net": 124000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "A4 copier paper, 75 gsm", "hsn": "4802", "qty": 40, "uom": "reams", "rate": 2400.00},
            {"description": "Thermal label rolls, 100x150 mm", "hsn": "4821", "qty": 20, "uom": "boxes", "rate": 1400.00},
        ],
    },
    {
        "poNumber": "PO-2026-0151",
        "vendorId": "V-1073",
        "issuedOn": "2026-11-24",
        "requestedBy": "Supply chain",
        "net": 68500.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Freight & handling, Q4 outbound lanes", "hsn": "9965", "qty": 1, "uom": "lot", "rate": 68500.00},
        ],
    },
    {
        "poNumber": "PO-2026-0163",
        "vendorId": "V-1108",
        "issuedOn": "2026-12-01",
        "requestedBy": "Engineering",
        "net": 240000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Cloud platform, Enterprise tier, annual", "hsn": "9983", "qty": 1, "uom": "year", "rate": 240000.00},
        ],
    },
    {
        "poNumber": "PO-2026-0170",
        "vendorId": "V-1129",
        "issuedOn": "2026-11-28",
        "requestedBy": "Warehouse",
        "net": 42000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Corrugated cartons, 5-ply, 12x12x10 in", "hsn": "4819", "qty": 7000, "uom": "units", "rate": 6.00},
        ],
    },
    {
        "poNumber": "PO-2026-0177",
        "vendorId": "V-1150",
        "issuedOn": "2026-12-02",
        "requestedBy": "Marketing",
        "net": 96000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Festive catalogue print run, 24 pp, 4-colour", "hsn": "4911", "qty": 8000, "uom": "copies", "rate": 12.00},
        ],
    },
    {
        "poNumber": "PO-2026-0181",
        "vendorId": "V-1042",
        "issuedOn": "2026-12-05",
        "requestedBy": "People ops",
        "net": 57500.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Ergonomic task chair, mesh back", "hsn": "9401", "qty": 5, "uom": "units", "rate": 11500.00},
        ],
    },
    {
        "poNumber": "PO-2026-0185",
        "vendorId": "V-1073",
        "issuedOn": "2026-12-06",
        "requestedBy": "Supply chain",
        "net": 31200.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Road freight, intra-city store replenishment", "hsn": "9965", "qty": 12, "uom": "consignments", "rate": 2600.00},
        ],
    },
    {
        "poNumber": "PO-2026-0191",
        "vendorId": "V-1042",
        "issuedOn": "2026-12-09",
        "requestedBy": "Facilities",
        "net": 31000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Toner cartridge, high yield", "hsn": "8443", "qty": 10, "uom": "units", "rate": 3100.00},
        ],
    },
    {
        "poNumber": "PO-2026-0208",
        "vendorId": "V-1108",
        "issuedOn": "2026-11-20",
        "requestedBy": "Engineering",
        "net": 48000.00,
        "taxRate": 0.18,
        "lines": [
            {"description": "Observability add-on, 40 hosts", "hsn": "9983", "qty": 1, "uom": "year", "rate": 48000.00},
        ],
    },
]

for po in PURCHASE_ORDERS:
    po["gross"] = round(po["net"] * (1 + po["taxRate"]), 2)

# The AP ledger already carries these. Duplicate detection and PO balance both
# read it, so a fixture decides the same way whether it is run first or last.
POSTED_INVOICES = [
    {
        "invoiceNumber": "BL/2026/1187",
        "vendorId": "V-1042",
        "vendorName": "Brightline Office Supplies Pvt Ltd",
        "poNumber": "PO-2026-0139",
        "invoiceDate": "2026-12-14",
        "net": 124000.00,
        "total": 146320.00,
        "postedOn": "2026-12-15",
        "journal": "AP-2026-12-0114",
        "lines": [{"hsn": "4802", "qty": 40}, {"hsn": "4821", "qty": 20}],
        "note": "Matched exactly to PO-2026-0148 and posted.",
    },
    {
        "invoiceNumber": "SUNDAR/2026/0311",
        "vendorId": "V-1129",
        "vendorName": "Sundar Packaging Works",
        "poNumber": "PO-2026-0170",
        "invoiceDate": "2026-12-08",
        "net": 18000.00,
        "total": 21240.00,
        "postedOn": "2026-12-08",
        "journal": "AP-2026-12-0087",
        "lines": [{"hsn": "4819", "qty": 3000}],
        "note": "Part billing: 3,000 of 7,000 cartons.",
    },
    {
        "invoiceNumber": "KAV/2026/2190",
        "vendorId": "V-1073",
        "vendorName": "Kaveri Logistics LLP",
        "poNumber": "PO-2026-0185",
        "invoiceDate": "2026-12-11",
        "net": 15600.00,
        "total": 18408.00,
        "postedOn": "2026-12-11",
        "journal": "AP-2026-12-0096",
        "lines": [{"hsn": "9965", "qty": 6}],
        "note": "Part billing: 6 of 12 consignments.",
    },
    {
        "invoiceNumber": "NIMBUS/2026/4402",
        "vendorId": "V-1108",
        "vendorName": "Nimbus Cloud Services India Pvt Ltd",
        "poNumber": "PO-2026-0208",
        "invoiceDate": "2026-12-04",
        "net": 48000.00,
        "total": 56640.00,
        "postedOn": "2026-12-05",
        "journal": "AP-2026-12-0091",
        "lines": [{"hsn": "9983", "qty": 1}],
        "note": "Matched exactly to PO-2026-0208 and posted.",
    },
]

POLICY = {
    "name": "AP invoice policy",
    "version": "2026.12",
    "owner": "Finance shared services",
    "priceTolerancePct": 0.02,
    "priceToleranceFloor": 500,
    "arithmeticTolerance": 1.00,
    "minOcrConfidence": 60,
    "duplicateWindowDays": 120,
    "taxRateStandard": 0.18,
    "notes": [
        "Price variance is tolerated up to the greater of 2% of the PO line value or ₹500.",
        "An invoice may never bill more than the quantity or value a purchase order allows.",
        "A tax invoice must carry an invoice number, a date, a vendor GSTIN and a payable total.",
        "Payment is refused to vendors without an approved vendor record, whatever the paperwork says.",
    ],
}

# --------------------------------------------------------------------------
# drawing
# --------------------------------------------------------------------------


def taxable_of(spec):
    for label, value, strong in spec["totals"]:
        if label.startswith("Taxable") or label.startswith("Sub Total"):
            return parse_amount(value)
    for label, value, strong in spec["totals"]:
        if "incl" in label.lower():
            return round(parse_amount(value) / 1.18, 2)
    return None


def draw_doc(c, spec):
    """Draws one invoice page from a layout spec."""
    font = spec.get("font", "Helvetica")
    bold = spec.get("bold", "Helvetica-Bold")
    size = spec.get("size", 9)
    small = size - 1.2
    tiny = size - 2.2
    margin = spec.get("margin", 46)
    right = PAGE_W - margin
    y = PAGE_H - margin
    ink = (0.09, 0.10, 0.12)
    grey = (0.42, 0.43, 0.45)
    hair = (0.78, 0.78, 0.76)

    vendor = spec["vendor"]
    meta = spec["meta"]
    lines = spec["lines"]
    totals = spec["totals"]
    is_tax = spec.get("title", "TAX INVOICE").upper() != "DELIVERY CHALLAN"

    # --- letterhead -----------------------------------------------------
    c.setFillColorRGB(*ink)
    c.rect(margin, y - 20, 26, 26, fill=1, stroke=0)
    c.setFillColorRGB(1, 1, 1)
    c.setFont(bold, 11)
    c.drawCentredString(margin + 13, y - 4, initials(vendor["name"]))
    c.setFillColorRGB(*ink)
    c.setFont(bold, size + 4)
    c.drawString(margin + 34, y - 12, vendor["name"])
    c.setFont(font, small)
    yy = y - 26
    for a in vendor["address"]:
        c.drawString(margin + 34, yy, a)
        yy -= size + 2.2
    if spec.get("showGstin", True):
        c.drawString(margin + 34, yy, f"GSTIN: {vendor['gstin']}")
        yy -= size + 2.2

    c.setFont(bold, size + 6)
    c.drawRightString(right, y - 10, spec.get("title", "TAX INVOICE"))
    c.setFont(font, tiny)
    c.setFillColorRGB(*grey)
    if is_tax:
        c.drawRightString(right, y - 24, "Original for Recipient")
        digest = hashlib.sha256((vendor["gstin"] + spec["meta"][0][1]).encode()).hexdigest()
        c.drawRightString(right, y - 24 - (tiny + 2), f"IRN: {digest[:40]}")
    else:
        c.drawRightString(right, y - 24, "Not a tax document")
    c.setFillColorRGB(*ink)

    top = min(yy, y - 44) - 8
    c.setLineWidth(0.7)
    c.setStrokeColorRGB(*ink)
    c.line(margin, top, right, top)
    c.setStrokeColorRGB(*hair)
    y = top - (size + 8)

    # --- meta block, in a light box -------------------------------------
    rows = list(meta)
    if is_tax:
        rows.append(("Place of Supply", "Karnataka (29)"))
        rows.append(("Reverse Charge", "No"))
    box_h = len(rows) * (size + 3.6) + 8
    c.setFillColorRGB(0.968, 0.967, 0.958)
    c.rect(margin, y - box_h + (size + 2), 268, box_h, fill=1, stroke=0)
    c.setFillColorRGB(*ink)
    for label, value in rows:
        c.setFont(font, small)
        c.drawString(margin + 6, y, label)
        c.setFont(bold, small)
        c.drawString(margin + 104, y, value)
        y -= size + 3.6

    # --- bill to --------------------------------------------------------
    y -= 4
    c.setFont(font, tiny)
    c.setFillColorRGB(*grey)
    c.drawString(margin, y, "BILL TO")
    c.setFillColorRGB(*ink)
    y -= size + 2
    c.setFont(bold, small)
    c.drawString(margin, y, BUYER["name"])
    y -= size + 2.2
    c.setFont(font, small)
    for a in BUYER["address"]:
        c.drawString(margin, y, a)
        y -= size + 2.2
    c.drawString(margin, y, f"GSTIN: {BUYER['gstin']}")
    y -= size + 10

    # --- line items -----------------------------------------------------
    cols = spec.get("columns")
    if cols:
        c.setFont(bold, tiny + 0.4)
        for label, x, align in cols:
            if align == "r":
                c.drawRightString(x, y, label)
            else:
                c.drawString(x, y, label)
        y -= 4
        c.setLineWidth(0.5)
        c.setStrokeColorRGB(*ink)
        c.line(margin, y, right, y)
        c.setStrokeColorRGB(*hair)
        y -= size + 2

        c.setFont(font, small)
        for row in lines:
            for (label, x, align), value in zip(cols, row):
                if align == "r":
                    c.drawRightString(x, y, value)
                else:
                    c.drawString(x, y, value)
            y -= size + 4.6
        y += 2
        c.setLineWidth(0.5)
        c.setStrokeColorRGB(*ink)
        c.line(margin, y, right, y)
        c.setStrokeColorRGB(*hair)
        y -= size + 6

    # --- totals ---------------------------------------------------------
    tx = right - 190
    for label, value, strong in totals:
        c.setFont(bold if strong else font, small if not strong else small + 0.6)
        c.drawString(tx, y, label)
        c.drawRightString(right, y, value)
        y -= size + (4.4 if strong else 3)
    if spec.get("totalsNote"):
        c.setFont(font, tiny)
        c.setFillColorRGB(*grey)
        c.drawString(tx, y - 1, spec["totalsNote"])
        c.setFillColorRGB(*ink)
        y -= size + 3

    # --- amount in words ------------------------------------------------
    if totals:
        total_value = parse_amount(totals[-1][1])
        c.setFont(font, tiny)
        c.setFillColorRGB(*grey)
        c.drawString(margin, y + 2, "Amount in words")
        c.setFillColorRGB(*ink)
        c.setFont(bold, small - 0.4)
        c.drawString(margin, y - size - 1, amount_in_words(total_value))
        y -= (size * 2) + 10

    # --- HSN-wise tax summary -------------------------------------------
    if is_tax and spec.get("showHsnSummary", True) and spec.get("lines") and taxable_of(spec):
        net = taxable_of(spec)
        hsn = spec["lines"][0][1]
        rows = [("HSN/SAC", "Taxable value", "CGST", "SGST")]
        if "incl" in " ".join(t[0] for t in totals).lower():
            rows.append((hsn, inr(net), inr(round(net * 0.09, 2)), inr(round(net * 0.09, 2))))
        else:
            rows.append((hsn, inr(net), inr(round(net * 0.09, 2)), inr(round(net * 0.09, 2))))
        x = [margin, margin + 60, margin + 150, margin + 220]
        c.setFont(bold, tiny)
        for i, cell in enumerate(rows[0]):
            c.drawString(x[i], y, cell)
        y -= 3
        c.setLineWidth(0.4)
        c.setStrokeColorRGB(*hair)
        c.line(margin, y, margin + 268, y)
        y -= size + 1.6
        c.setFont(font, tiny)
        for row in rows[1:]:
            for i, cell in enumerate(row):
                c.drawString(x[i], y, cell)
            y -= size + 2

    # --- footer ---------------------------------------------------------
    if spec.get("footer"):
        c.setFont(font, tiny)
        c.setFillColorRGB(*grey)
        fy = margin + 58
        c.setLineWidth(0.4)
        c.setStrokeColorRGB(*hair)
        c.line(margin, fy + size + 6, right, fy + size + 6)
        for line in spec["footer"]:
            c.drawString(margin, fy, line)
            fy -= size + 1.2
        c.setFillColorRGB(*ink)

    c.showPage()


def new_canvas(path):
    c = rl_canvas.Canvas(path, pagesize=A4)
    c.setTitle("Invoice")
    c.setAuthor("Docket fixture set")
    return c


def totals_block(net, cgst_rate, sgst_rate, net_label="Taxable Value", total_label="Total", show_tax=True):
    rows = []
    if show_tax:
        cgst = round(net * cgst_rate, 2)
        sgst = round(net * sgst_rate, 2)
        rows.append((net_label, inr(net), False))
        rows.append((f"CGST @ {cgst_rate*100:.0f}%", inr(cgst), False))
        rows.append((f"SGST @ {sgst_rate*100:.0f}%", inr(sgst), False))
        rows.append((total_label, inr(net + cgst + sgst), True))
    else:
        rows.append((total_label, inr(net), True))
    return rows


def line_rows(po_lines, bundled=False):
    rows = []
    for li in po_lines:
        amount = round(li["qty"] * li["rate"], 2)
        qty = f"{li['qty']:,}" if isinstance(li["qty"], int) else f"{li['qty']}"
        rate = inr(li["rate"])
        if bundled:
            rate = inr(round(li["rate"] * 1.18, 2))
            amount = inr(round(amount * 1.18, 2))
        else:
            amount = inr(amount)
        rows.append([li["description"], li["hsn"], qty, rate, amount])
    return rows


COLUMNS_5 = [
    ("Description", 46, "l"),
    ("HSN/SAC", 300, "l"),
    ("Qty", 360, "r"),
    ("Rate", 440, "r"),
    ("Amount", 549, "r"),
]

FOOTER_STD = [
    "Payment terms: as per the purchase order. Interest at 1.5% per month on overdue amounts.",
    "Bank: see vendor master. Quote the invoice number on every remittance.",
    "This is a computer-generated tax invoice.",
]


def build_fixtures():
    os.makedirs(FIX, exist_ok=True)
    manifest = []

    def add(entry):
        manifest.append(entry)

    # ---- 01 clean, explicit PO -----------------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0148")
    spec = {
        "vendor": V["V-1042"],
        "title": "TAX INVOICE",
        "meta": [
            ("Invoice No", "BL/2026/1214"),
            ("Invoice Date", "18 Dec 2026"),
            ("PO No", "PO-2026-0148"),
            ("Due Date", "17 Jan 2027"),
        ],
        "columns": COLUMNS_5,
        "lines": line_rows(po["lines"]),
        "totals": totals_block(124000.00, 0.09, 0.09),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "01-clean-explicit-po.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "01-clean-explicit-po.pdf",
        "slug": "clean",
        "title": "Clean invoice, explicit PO",
        "tests": "The happy path: text layer, itemised lines, separated CGST/SGST, PO printed on the invoice.",
        "expect": {"verdict": "APPROVE", "rule": "MATCH_EXACT"},
    })

    # ---- 02 image-only scan (needs OCR) --------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0163")
    spec = {
        "vendor": V["V-1108"],
        "title": "INVOICE",
        "size": 10.5,
        "font": "Helvetica",
        "meta": [
            ("Invoice Number", "NIMBUS/2026/4471"),
            ("Dated", "16 Dec 2026"),
            ("Purchase Order", "PO-2026-0163"),
        ],
        "columns": COLUMNS_5,
        "lines": line_rows(po["lines"]),
        "totals": totals_block(240000.00, 0.09, 0.09, net_label="Sub Total", total_label="Amount Payable"),
        "footer": [
            "Nimbus Cloud Services India Pvt Ltd. Registered office as above.",
            "This is a computer-generated tax invoice.",
        ],
    }
    tmp = tempfile.mkdtemp()
    src = os.path.join(tmp, "scan.pdf")
    c = new_canvas(src)
    draw_doc(c, spec)
    c.save()
    # render to an image and wrap it back into a PDF: no text layer at all
    subprocess.run(["pdftoppm", "-r", "200", "-jpeg", "-singlefile", src, os.path.join(tmp, "page")], check=True)
    from PIL import Image, ImageFilter
    img = Image.open(os.path.join(tmp, "page.jpg")).convert("RGB")
    img = img.rotate(-0.3, resample=Image.BICUBIC, fillcolor=(252, 251, 248))
    # a light, even grey cast so it reads as a scan rather than a render
    overlay = Image.new("RGB", img.size, (246, 244, 238))
    img = Image.blend(img, overlay, 0.10).filter(ImageFilter.GaussianBlur(0.4))
    p = os.path.join(FIX, "02-scanned-image.pdf")
    img.save(p, "PDF", resolution=200.0)
    shutil.rmtree(tmp)
    add({
        "file": "02-scanned-image.pdf",
        "slug": "scan",
        "title": "Scanned image, no text layer",
        "tests": "A phone scan with no embedded text: the process has to fall back to OCR and still read the totals.",
        "expect": {"verdict": "APPROVE", "rule": "MATCH_EXACT"},
    })

    # ---- 03 tax bundled into prices ------------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0151")
    spec = {
        "vendor": V["V-1073"],
        "title": "TAX INVOICE",
        "meta": [
            ("Bill No.", "KAV/2026/2212"),
            ("Bill Date", "17 Dec 2026"),
            ("PO Reference", "PO-2026-0151"),
        ],
        "columns": [
            ("Description", 46, "l"),
            ("HSN/SAC", 300, "l"),
            ("Qty", 360, "r"),
            ("Rate (incl. GST)", 452, "r"),
            ("Amount (incl. GST)", 549, "r"),
        ],
        "lines": [
            ["Freight & handling, Q4 outbound lanes", "9965", "1", inr(80830.00), inr(80830.00)],
        ],
        "totals": [("Total (incl. GST)", inr(80830.00), True)],
        "showHsnSummary": False,
        "totalsNote": "All rates and amounts include GST @ 18%.",
        "footer": [
            "GST is included in the rates above; no separate tax line is raised.",
            "This is a computer-generated tax invoice.",
        ],
    }
    p = os.path.join(FIX, "03-tax-bundled.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "03-tax-bundled.pdf",
        "slug": "bundled",
        "title": "Tax bundled into line prices",
        "tests": "No CGST/SGST lines at all: the tax sits inside the line rate. The process must not read the gross as the taxable value.",
        "expect": {"verdict": "APPROVE", "rule": "TAX_BUNDLED"},
    })

    # ---- 04 missing invoice number -------------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0177")
    spec = {
        "vendor": V["V-1150"],
        "title": "TAX INVOICE",
        "meta": [
            ("Dated", "15 Dec 2026"),
            ("Purchase Order", "PO-2026-0177"),
        ],
        "columns": COLUMNS_5,
        "lines": line_rows(po["lines"]),
        "totals": totals_block(96000.00, 0.09, 0.09, net_label="Sub Total", total_label="Grand Total"),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "04-missing-invoice-number.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "04-missing-invoice-number.pdf",
        "slug": "no-number",
        "title": "No invoice number",
        "tests": "Everything else reconciles, but there is no invoice number: it cannot be posted, and it cannot be checked for duplicates.",
        "expect": {"verdict": "REVIEW", "rule": "MISSING_REQUIRED_FIELD"},
    })

    # ---- 05 no PO reference, inferred ----------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0181")
    spec = {
        "vendor": V["V-1042"],
        "title": "TAX INVOICE",
        "meta": [
            ("Invoice #", "BL/2026/1194"),
            ("Date", "19 Dec 2026"),
        ],
        "columns": COLUMNS_5,
        "lines": line_rows(po["lines"]),
        "totals": totals_block(57500.00, 0.09, 0.09, net_label="Sub Total", total_label="Invoice Total"),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "05-no-po-reference.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "05-no-po-reference.pdf",
        "slug": "no-po",
        "title": "No PO on the invoice",
        "tests": "No PO reference anywhere. Two POs are open for this vendor; only one matches on value, so the match can be inferred, not guessed.",
        "expect": {"verdict": "APPROVE", "rule": "MATCH_INFERRED"},
    })

    # ---- 06 vendor not approved ----------------------------------------
    spec = {
        "vendor": UNKNOWN_VENDOR,
        "title": "TAX INVOICE",
        "meta": [
            ("Invoice No", "AF/2627/0093"),
            ("Invoice Date", "12 Dec 2026"),
            ("Order Ref", "PO-2026-0202"),
        ],
        "columns": COLUMNS_5,
        "lines": [["Housekeeping services, December 2026", "9997", "1", inr(24000.00), inr(24000.00)]],
        "totals": totals_block(24000.00, 0.09, 0.09),
        "footer": [
            "Aurora Facility Services Pvt Ltd. GSTIN as above.",
            "This is a computer-generated tax invoice.",
        ],
    }
    p = os.path.join(FIX, "06-unapproved-vendor.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "06-unapproved-vendor.pdf",
        "slug": "unapproved",
        "title": "Vendor not on the approved list",
        "tests": "A well-formed invoice from a company that was never onboarded. Its GSTIN is valid, so only the vendor master stops it.",
        "expect": {"verdict": "REJECT", "rule": "VENDOR_NOT_APPROVED"},
    })

    # ---- 07 duplicate of a posted invoice ------------------------------
    po = next(p for p in PURCHASE_ORDERS if p["poNumber"] == "PO-2026-0148")
    spec = {
        "vendor": V["V-1042"],
        "title": "TAX INVOICE",
        "size": 8.4,
        "meta": [
            ("Invoice No", "BL/2026/1187"),
            ("Invoice Date", "14 Dec 2026"),
            ("PO No", "PO-2026-0139"),
        ],
        "columns": [
            ("Description", 46, "l"),
            ("HSN", 290, "l"),
            ("Qty", 350, "r"),
            ("Rate", 430, "r"),
            ("Amount", 549, "r"),
        ],
        "lines": line_rows(po["lines"]),
        "totals": totals_block(124000.00, 0.09, 0.09),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "07-duplicate-invoice.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "07-duplicate-invoice.pdf",
        "slug": "duplicate",
        "title": "Duplicate under a different filename",
        "tests": "A second copy of an invoice already posted in December, saved as scan_2026-12-14_001.pdf. Only the content fingerprint catches it.",
        "expect": {"verdict": "REJECT", "rule": "DUPLICATE_INVOICE"},
    })

    # ---- 08 partial billing against a PO -------------------------------
    spec = {
        "vendor": V["V-1129"],
        "title": "TAX INVOICE",
        "meta": [
            ("Invoice No.", "SUNDAR/2026/0348"),
            ("Date", "18 Dec 2026"),
            ("PO No.", "PO-2026-0170"),
        ],
        "columns": COLUMNS_5,
        "lines": [["Corrugated cartons, 5-ply, 12x12x10 in", "4819", "4,000", inr(6.00), inr(24000.00)]],
        "totals": totals_block(24000.00, 0.09, 0.09, net_label="Taxable Amount", total_label="Total"),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "08-partial-po-billing.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "08-partial-po-billing.pdf",
        "slug": "partial",
        "title": "Second invoice against a part-billed PO",
        "tests": "One PO, billed in two goes. This is the balance, so it is approvable, but only if the process tracks what was already billed.",
        "expect": {"verdict": "APPROVE", "rule": "PO_PARTIALLY_BILLED"},
    })

    # ---- 09 price variance over tolerance ------------------------------
    spec = {
        "vendor": V["V-1150"],
        "title": "INVOICE",
        "meta": [
            ("Invoice No", "VPM/2026/0864"),
            ("Date", "17 Dec 2026"),
            ("PO No", "PO-2026-0177"),
        ],
        "columns": COLUMNS_5,
        "lines": [["Festive catalogue print run, 24 pp, 4-colour", "4911", "8,000", inr(12.36), inr(98880.00)]],
        "totals": totals_block(98880.00, 0.09, 0.09),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "09-price-variance.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "09-price-variance.pdf",
        "slug": "variance",
        "title": "Unit price 3% above the PO",
        "tests": "Same quantity, higher rate. 3% is past the 2% tolerance, so it needs a human, and the variance has to be named in rupees.",
        "expect": {"verdict": "REVIEW", "rule": "PRICE_VARIANCE"},
    })

    # ---- 10 delivery challan, not an invoice ---------------------------
    spec = {
        "vendor": V["V-1042"],
        "title": "DELIVERY CHALLAN",
        "meta": [
            ("Challan No", "DC/2026/0771"),
            ("Date", "18 Dec 2026"),
            ("Against PO", "PO-2026-0148"),
        ],
        "columns": [
            ("Description", 46, "l"),
            ("HSN", 300, "l"),
            ("Qty", 360, "r"),
            ("UOM", 470, "l"),
            ("", 549, "r"),
        ],
        "lines": [
            ["A4 copier paper, 75 gsm", "4802", "40", "reams", ""],
            ["Thermal label rolls, 100x150 mm", "4821", "20", "boxes", ""],
        ],
        "totals": [],
        "footer": [
            "This is a delivery challan, not a tax invoice. No payment is due against this document.",
            "Goods remain the property of Brightline Office Supplies Pvt Ltd until invoiced and paid.",
            "Value declared for transit insurance only.",
        ],
    }
    p = os.path.join(FIX, "10-not-an-invoice.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "10-not-an-invoice.pdf",
        "slug": "challan",
        "title": "Delivery challan in the invoice queue",
        "tests": "A document that arrives as a PDF and looks like an invoice, but is not one. Nothing should be paid on it.",
        "expect": {"verdict": "REJECT", "rule": "NOT_AN_INVOICE"},
    })

    # ---- 11 quantity over the PO ---------------------------------------
    spec = {
        "vendor": V["V-1073"],
        "title": "TAX INVOICE",
        "meta": [
            ("Invoice No", "KAV/2026/2226"),
            ("Date", "19 Dec 2026"),
            ("PO No", "PO-2026-0185"),
        ],
        "columns": COLUMNS_5,
        "lines": [["Road freight, intra-city store replenishment", "9965", "8", inr(2600.00), inr(20800.00)]],
        "totals": totals_block(20800.00, 0.09, 0.09),
        "footer": FOOTER_STD,
    }
    p = os.path.join(FIX, "11-po-quantity-exceeded.pdf")
    c = new_canvas(p)
    draw_doc(c, spec)
    c.save()
    add({
        "file": "11-po-quantity-exceeded.pdf",
        "slug": "over-quantity",
        "title": "More units than the PO allows",
        "tests": "Unit price is exactly right, but this invoice plus the one already posted bills 14 consignments against a 12-consignment PO.",
        "expect": {"verdict": "REVIEW", "rule": "PO_QUANTITY_EXCEEDED"},
    })

    return manifest


def main():
    os.makedirs(DATA, exist_ok=True)
    manifest = build_fixtures()
    with open(os.path.join(DATA, "vendors.json"), "w") as f:
        json.dump({"buyer": BUYER, "vendors": VENDORS, "unapprovedExample": UNKNOWN_VENDOR}, f, indent=2)
        f.write("\n")
    with open(os.path.join(DATA, "purchase-orders.json"), "w") as f:
        json.dump({"purchaseOrders": PURCHASE_ORDERS}, f, indent=2)
        f.write("\n")
    with open(os.path.join(DATA, "posted-invoices.json"), "w") as f:
        json.dump({"postedInvoices": POSTED_INVOICES}, f, indent=2)
        f.write("\n")
    with open(os.path.join(DATA, "policy.json"), "w") as f:
        json.dump(POLICY, f, indent=2)
        f.write("\n")
    with open(os.path.join(FIX, "manifest.json"), "w") as f:
        json.dump({"fixtures": manifest}, f, indent=2)
        f.write("\n")
    print(f"wrote {len(manifest)} fixtures and 4 data files")
    for v in VENDORS + [UNKNOWN_VENDOR]:
        print(f"  {v['short']:<12} {v['gstin']}")


if __name__ == "__main__":
    main()
