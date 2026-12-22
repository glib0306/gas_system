"""Builds userguide.pdf for IGPMS. Run: python userguide.py <output.pdf>

Screenshots come from img/ next to this script (a walkthrough of the web client on test data)."""
import os
import sys

from reportlab.graphics.shapes import Circle, Drawing, Polygon
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (
    BaseDocTemplate, Frame, Image, KeepTogether, NextPageTemplate, PageBreak, PageTemplate,
    Paragraph, Spacer, Table, TableStyle,
)
from reportlab.platypus.flowables import PageBreakIfNotEmpty
from reportlab.platypus.tableofcontents import TableOfContents

OUT = sys.argv[1] if len(sys.argv) > 1 else "userguide.pdf"
IMG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "img")

NAVY = colors.HexColor("#0d2b45")
ACCENT = colors.HexColor("#1565c0")
LIGHT = colors.HexColor("#eef3f8")
RULE = colors.HexColor("#c5d3e0")
WARN_BG = colors.HexColor("#fff4e5")
WARN_EDGE = colors.HexColor("#e65100")
NOTE_BG = colors.HexColor("#e8f1fb")

ss = getSampleStyleSheet()
BODY = ParagraphStyle("body", parent=ss["Normal"], fontName="Helvetica", fontSize=10, leading=14.2, spaceAfter=6)
SMALL = ParagraphStyle("small", parent=BODY, fontSize=8.8, leading=11.5, spaceAfter=0)
CELL = ParagraphStyle("cell", parent=BODY, fontSize=9, leading=12, spaceAfter=0)
CELLB = ParagraphStyle("cellb", parent=CELL, fontName="Helvetica-Bold", textColor=colors.white)
H1 = ParagraphStyle("h1", parent=ss["Heading1"], fontName="Helvetica-Bold", fontSize=19, leading=24, textColor=NAVY, spaceBefore=0, spaceAfter=10)
H2 = ParagraphStyle("h2", parent=ss["Heading2"], fontName="Helvetica-Bold", fontSize=13, leading=17, textColor=ACCENT, spaceBefore=12, spaceAfter=5)
H3 = ParagraphStyle("h3", parent=ss["Heading3"], fontName="Helvetica-Bold", fontSize=10.5, leading=14, textColor=NAVY, spaceBefore=8, spaceAfter=3)
BULLET = ParagraphStyle("bullet", parent=BODY, leftIndent=14, bulletIndent=3, spaceAfter=3)
STEP = ParagraphStyle("step", parent=BODY, leftIndent=18, bulletIndent=2, spaceAfter=3)
CAPTION = ParagraphStyle("caption", parent=BODY, fontSize=8.8, leading=11.5, textColor=colors.HexColor("#444444"), spaceBefore=3, spaceAfter=10)

story = []
chapter_no = [0]
section_no = [0]
figure_no = [0]


class GuideDoc(BaseDocTemplate):
    def afterFlowable(self, flowable):
        if isinstance(flowable, Paragraph):
            name = flowable.style.name
            text = flowable.getPlainText()
            if name == "h1":
                key = "c%s" % self.seq.nextf("toc")
                self.canv.bookmarkPage(key)
                self.canv.addOutlineEntry(text, key, level=0)
                self.notify("TOCEntry", (0, text, self.page, key))
            elif name == "h2":
                key = "s%s" % self.seq.nextf("toc")
                self.canv.bookmarkPage(key)
                self.canv.addOutlineEntry(text, key, level=1)
                self.notify("TOCEntry", (1, text, self.page, key))


def chapter(title):
    chapter_no[0] += 1
    section_no[0] = 0
    if chapter_no[0] > 1:
        # A trailing spacer can spill onto a page of its own; drop it, and skip the break on an empty page.
        while story and isinstance(story[-1], Spacer):
            story.pop()
        story.append(PageBreakIfNotEmpty())
    story.append(Paragraph("%d. %s" % (chapter_no[0], title), H1))


def section(title):
    section_no[0] += 1
    story.append(Paragraph("%d.%d %s" % (chapter_no[0], section_no[0], title), H2))


def sub(title):
    story.append(Paragraph(title, H3))


def p(text):
    story.append(Paragraph(text, BODY))


def bullets(items):
    for it in items:
        story.append(Paragraph(it, BULLET, bulletText="•"))
    story.append(Spacer(1, 3))


def steps(items):
    for i, it in enumerate(items, 1):
        story.append(Paragraph(it, STEP, bulletText="%d." % i))
    story.append(Spacer(1, 3))


def box(title, text, kind="note"):
    bg, edge = (WARN_BG, WARN_EDGE) if kind == "warn" else (NOTE_BG, ACCENT)
    inner = [Paragraph("<b>%s</b>" % title, CELL), Spacer(1, 2), Paragraph(text, CELL)]
    t = Table([[inner]], colWidths=[170 * mm])
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), bg),
        ("LINEBEFORE", (0, 0), (0, -1), 3, edge),
        ("LEFTPADDING", (0, 0), (-1, -1), 9), ("RIGHTPADDING", (0, 0), (-1, -1), 9),
        ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 7),
    ]))
    story.append(Spacer(1, 3))
    story.append(KeepTogether(t))
    story.append(Spacer(1, 6))


def table(header, rows, widths):
    data = [[Paragraph(h, CELLB) for h in header]]
    for r in rows:
        data.append([c if not isinstance(c, str) else Paragraph(c, CELL) for c in r])
    t = Table(data, colWidths=[w * mm for w in widths], repeatRows=1)
    style = [
        ("BACKGROUND", (0, 0), (-1, 0), NAVY),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("GRID", (0, 0), (-1, -1), 0.4, RULE),
        ("LEFTPADDING", (0, 0), (-1, -1), 5), ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 3.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]
    for i in range(1, len(data)):
        if i % 2 == 0:
            style.append(("BACKGROUND", (0, i), (-1, i), LIGHT))
    t.setStyle(TableStyle(style))
    story.append(Spacer(1, 2))
    story.append(t)
    story.append(Spacer(1, 8))


def figure(name, caption, width_mm=170):
    """A screenshot with a numbered caption, kept on one page. Tall images are scaled to fit the frame."""
    from PIL import Image as PILImage
    path = os.path.join(IMG, name + ".png")
    with PILImage.open(path) as im:
        w_px, h_px = im.size
    w = width_mm * mm
    h = w * h_px / w_px
    max_h = 215 * mm
    if h > max_h:
        w, h = w * max_h / h, max_h
    figure_no[0] += 1
    img = Image(path, width=w, height=h)
    img.hAlign = "CENTER"
    frame = Table([[img]], colWidths=[w + 2], style=TableStyle([
        ("BOX", (0, 0), (-1, -1), 0.6, RULE),
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
    ]))
    story.append(KeepTogether([Spacer(1, 4), frame, Paragraph("<b>Figure %d.</b> %s" % (figure_no[0], caption), CAPTION)]))



def shape(kind, color):
    d = Drawing(16, 14)
    c = colors.HexColor(color)
    if kind == "octagon":
        pts = [5, 1, 11, 1, 15, 5, 15, 9, 11, 13, 5, 13, 1, 9, 1, 5]
        d.add(Polygon(pts, fillColor=c, strokeColor=c))
    elif kind == "triangle":
        d.add(Polygon([8, 13, 15, 1, 1, 1], fillColor=c, strokeColor=c))
    elif kind == "diamond":
        d.add(Polygon([8, 13, 15, 7, 8, 1, 1, 7], fillColor=c, strokeColor=c))
    else:
        d.add(Circle(8, 7, 6, fillColor=c, strokeColor=c))
    return d


# ---------------------------------------------------------------- pages

def cover(canv, doc):
    w, h = A4
    canv.saveState()
    canv.setFillColor(NAVY)
    canv.rect(0, h - 120 * mm, w, 120 * mm, stroke=0, fill=1)
    canv.setFillColor(ACCENT)
    canv.rect(0, h - 124 * mm, w, 4 * mm, stroke=0, fill=1)
    canv.setFillColor(colors.white)
    canv.setFont("Helvetica-Bold", 30)
    canv.drawString(22 * mm, h - 62 * mm, "IGPMS User Guide")
    canv.setFont("Helvetica", 14)
    canv.drawString(22 * mm, h - 74 * mm, "Integrated Gas Protection and Monitoring System")
    canv.setFont("Helvetica", 11)
    canv.drawString(22 * mm, h - 86 * mm, "Web client, release 0.1")
    canv.setFillColor(NAVY)
    canv.setFont("Helvetica-Bold", 11)
    y = h - 150 * mm
    for label, value in [
        ("Document ID", "IGPMS-UG-001"),
        ("Version", "1.0"),
        ("Date", "December 2026"),
        ("Applies to", "IGPMS-SRS-001 v1.1, IGPMS-SDD-001 revision 1.4"),
        ("Readers", "Operators, safety and emergency staff, engineers, managers and administrators"),
    ]:
        canv.setFont("Helvetica-Bold", 10.5)
        canv.drawString(22 * mm, y, label)
        canv.setFont("Helvetica", 10.5)
        canv.drawString(62 * mm, y, value)
        y -= 8 * mm
    canv.setStrokeColor(RULE)
    canv.line(22 * mm, 40 * mm, w - 22 * mm, 40 * mm)
    canv.setFont("Helvetica", 9)
    canv.setFillColor(colors.HexColor("#444444"))
    canv.drawString(22 * mm, 33 * mm, "IGPMS is a supervisory system. The certified gas detection and safety system acts on its own;")
    canv.drawString(22 * mm, 28 * mm, "nothing in this guide changes how that system protects the plant.")
    canv.restoreState()


def normal_page(canv, doc):
    w, h = A4
    canv.saveState()
    canv.setStrokeColor(RULE)
    canv.setLineWidth(0.6)
    canv.line(20 * mm, h - 15 * mm, w - 20 * mm, h - 15 * mm)
    canv.setFont("Helvetica", 8.5)
    canv.setFillColor(colors.HexColor("#555555"))
    canv.drawString(20 * mm, h - 12.5 * mm, "IGPMS User Guide")
    canv.drawRightString(w - 20 * mm, h - 12.5 * mm, "IGPMS-UG-001 v1.0")
    canv.line(20 * mm, 14 * mm, w - 20 * mm, 14 * mm)
    canv.drawString(20 * mm, 9.5 * mm, "Supervisory only. Follow site procedures in an emergency.")
    canv.drawRightString(w - 20 * mm, 9.5 * mm, "Page %d" % doc.page)
    canv.restoreState()


doc = GuideDoc(OUT, pagesize=A4, title="IGPMS User Guide", author="IGPMS project", subject="User guide for the IGPMS web client",
               leftMargin=20 * mm, rightMargin=20 * mm, topMargin=22 * mm, bottomMargin=20 * mm)
frame = Frame(doc.leftMargin, doc.bottomMargin, doc.width, doc.height, id="f")
doc.addPageTemplates([
    PageTemplate(id="cover", frames=[frame], onPage=cover),
    PageTemplate(id="normal", frames=[frame], onPage=normal_page),
])

story.append(NextPageTemplate("normal"))
story.append(PageBreak())
story.append(Paragraph("Contents", ParagraphStyle("toch", parent=H1)))
toc = TableOfContents()
toc.levelStyles = [
    ParagraphStyle("toc0", fontName="Helvetica-Bold", fontSize=10.5, leading=15, leftIndent=0, firstLineIndent=0, spaceBefore=4),
    ParagraphStyle("toc1", fontName="Helvetica", fontSize=9.5, leading=12.5, leftIndent=14, firstLineIndent=0),
]
story.append(toc)

# ================================================================ 1
chapter("About this guide")
p("This guide explains how to use the IGPMS web client: how to log in, watch gas readings, handle alarms, run an "
  "incident, keep instruments maintained, follow personnel exposure, produce reports and administer the system. "
  "It is written for the people who use the screens every day, and for the engineers and administrators who set them up.")
p("You do not need to read it from start to finish. Chapters 2 to 4 cover what everyone needs: safety principles, logging in "
  "and the screen layout. After that, go to the chapters for the work you do. Chapter 18 lists common problems, and "
  "chapter 19 explains the terms used on the screens.")
section("Who should read which chapters")
table(["Role", "Start with"], [
    ["Gas Monitoring Operator", "2 to 8, then 9 (Emergency) and 11 (AI advisory)"],
    ["Emergency Officer", "2 to 4, 6, 9 and 10"],
    ["Safety Manager", "2 to 9, 13, 14 and 15"],
    ["Maintenance or Instrumentation Engineer", "2 to 4, 7, 8, 12 and 16.2 (Site setup)"],
    ["Facility Manager, Environmental Officer", "2 to 4, 13 and 14"],
    ["AI Engineer", "2 to 4 and 11"],
    ["Auditor, Management", "2 to 4, 14 and 16.6 (Audit)"],
    ["System or Super Administrator", "All chapters, in particular 15 and 16"],
    ["Worker", "2 to 4 and 13.5 (your own exposure results)"],
], [70, 100])
section("Conventions")
bullets([
    "Screen names, buttons and fields are written in <b>bold</b>, as they appear on the screen.",
    "Permission names such as <font face='Courier'>alarm.ack</font> are shown in a fixed-width font. Your administrator "
    "gives permissions through roles; you never set them yourself.",
    "Times on the screens are in your computer's local time. Report periods and exposure days are worked out in UTC, "
    "as noted where it matters.",
    "Menus and buttons you do not have permission to use are hidden. If this guide describes something you cannot see, "
    "your role does not include it.",
])

# ================================================================ 2
chapter("Safety principles")
box("IGPMS is supervisory only",
    "The certified gas detection and safety system (the safety controller, its detectors, horns, beacons and shutdowns) "
    "works independently of IGPMS. IGPMS reads from it and never writes to it. It never starts or stops fans in this "
    "release. If IGPMS is slow, offline or showing something different from the plant, the safety system still acts on "
    "its own. Follow the site emergency procedure, not the screen, when people are at risk.", "warn")
section("What this means in practice")
bullets([
    "Treat an alarm on IGPMS as information to act on, and confirm conditions in the field as your procedures require.",
    "A reading marked <b>Stale</b>, <b>Comm lost</b>, <b>Fault</b> or <b>Uncertain</b> is not a reliable gas value. "
    "Do not use it to decide that an area is safe.",
    "AI results are advisory. They never raise alarms and never replace a detector reading.",
    "Exposure figures from zone detectors are estimates. They do not replace personal gas monitors.",
    "Changes that affect protection (alarm rules, fault bands, emergency procedures, AI go-live, role permissions) "
    "need a second person to approve them. Chapter 15 explains this.",
])
section("Data quality at a glance")
p("Every reading carries a quality. The screens use the same words everywhere:")
table(["Quality", "Meaning", "What to do"], [
    ["<b>Good</b>", "A valid reading from a working, calibrated instrument.", "Use it."],
    ["<b>Uncertain</b>", "The value may be off, for example because calibration is overdue.", "Use with care; arrange calibration."],
    ["<b>Fault</b>", "The transmitter reports a fault, or the 4-20 mA signal is outside the valid band.", "Treat the point as unprotected; call maintenance."],
    ["<b>Inhibited</b>", "The detector is inhibited at the safety system, for example during work on it.", "Check that the inhibit is planned and covered."],
    ["<b>Stale</b>", "No new reading has arrived within the channel's time limit.", "Treat as unknown; check the link."],
    ["<b>Comm lost</b>", "The gateway or safety controller link is down.", "Treat as unknown; check the gateway or controller."],
], [26, 80, 64])

# ================================================================ 3
chapter("Logging in and out")
section("Before you start")
bullets([
    "Use a current version of Microsoft Edge, Chrome or Firefox on a workstation on the plant network. "
    "IGPMS runs only on the site network and does not need internet access.",
    "Open the address your administrator gives you, for example <font face='Courier'>https://igpms.site.local</font>. "
    "The connection is always encrypted.",
    "Allow sound for the IGPMS page. The alarm horn needs it.",
])
section("Logging in")
steps([
    "Enter your <b>Username</b> and <b>Password</b> and select <b>Log in</b>.",
    "If your account uses multi-factor authentication (MFA), the next screen asks for an <b>Authenticator code</b>. "
    "Open the authenticator app on your phone, type the 6-digit code it shows for IGPMS and select <b>Confirm code</b>.",
    "The dashboard opens. Your name and the <b>Log out</b> button are at the top right.",
])
p("Each authenticator code works once. If a code is refused as already used, wait for the next code in the app.")
figure("login", "The login box. Users with MFA are asked for an authenticator code after the password.", 75)
section("Setting up MFA the first time")
p("Administrators, change approvers and AI deployers must use MFA. When your account is created or your MFA is reset, "
  "the administrator gives you a one-time <b>Setup code</b>, valid for 72 hours.")
steps([
    "Log in with your username and password. The screen <b>Set up MFA</b> appears.",
    "Type the setup code from your administrator and select <b>Continue</b>.",
    "Scan the QR code with an authenticator app (any app that supports standard time-based codes). If you cannot scan "
    "it, type the secret shown under the code.",
    "Enter the 6-digit code the app now shows and select <b>Link and log in</b>. MFA is linked and you are logged in.",
])
box("Lost phone or setup code", "Ask an administrator to reset your MFA. They give you a new setup code; the old "
    "authenticator stops working at once. If the setup code expires before you use it, ask for a new one.")
section("Session rules")
table(["Rule", "Value"], [
    ["Logged out after inactivity", "30 minutes without activity"],
    ["Longest session", "12 hours from logging in, whatever the activity"],
    ["Wrong passwords", "5 in a row lock the account for 15 minutes. An administrator can unlock it sooner."],
    ["Changes to your account", "A password reset, MFA reset, role change or disabling ends your open sessions"],
], [60, 110])
p("Select <b>Log out</b> when you leave a shared workstation. Closing the tab alone leaves the session open until it times out.")

# ================================================================ 4
chapter("The screen layout")
section("Navigation bar")
p("The bar at the top lists the screens your role can use:")
table(["Menu item", "Purpose", "Chapter"], [
    ["Dashboard", "Site summary: alarms, reading quality, zones, services", "5"],
    ["Alarms (with a count badge)", "Active alarm list and alarm actions", "6"],
    ["Alarm history", "Search past alarms and their events", "6.5"],
    ["Floor plans", "Detectors on the floor plan with live values", "7.2"],
    ["Live values", "Table of current readings by zone", "7.1"],
    ["Emergency", "Incidents, leaks, roll call, procedures, contacts", "9"],
    ["Safety and ventilation", "Safety controller links and fan states", "10"],
    ["Maintenance", "Tasks, calibrations and bump tests", "12"],
    ["People", "Workers, training, exposure limits and results", "13"],
    ["Reports", "Alarm, monitoring, incident, calibration, maintenance and exposure reports", "14"],
    ["AI advisory", "AI findings, forecasts, reviews and models", "11"],
    ["Admin menu", "Alarm rules, Approvals, Site setup, Notifications, Users, Roles and system, Audit", "15, 16"],
], [48, 102, 20])
section("Alarm notices and sound")
p("A notice under the navigation bar shows new alarms and push notifications on every screen. "
  "Select it to go to the alarm list, or to the Emergency screen when the notice is about an incident. "
  "Critical and High alarms that are not acknowledged sound a repeating two-tone horn; Medium alarms sound once.")
p("Browsers block sound until you have clicked somewhere on the page. After logging in, click anywhere once so the horn can play.")
section("Live updates")
p("Most screens update by themselves through a live connection to the server: alarms, live values and floor plans "
  "at once, and the dashboard, Emergency, Safety and ventilation, Maintenance and AI screens when something changes. "
  "If the connection drops, the screens reconnect within a few seconds and reload their data. "
  "There is no need to refresh the browser.")

# ================================================================ 5
chapter("Dashboard")
p("The dashboard is the first screen after you log in. It is a summary; select any card's link to go to the detail.")
table(["Card", "What it shows"], [
    ["<b>Active alarms</b>", "Count of active alarms per priority, and how many of each are not acknowledged. "
     "<b>Open the alarm list</b> goes to the Alarms screen."],
    ["<b>Readings</b>", "How many channels are Good, Uncertain, Inhibited, Fault, Stale or Comm lost. Any count other "
     "than Good is shown in bold. <b>Open live values</b> goes to the Live values screen."],
    ["<b>Services</b>", "Shown to holders of <font face='Courier'>monitor.view</font> or <font face='Courier'>system.admin</font>. "
     "Each IGPMS service (ingest, alarm, aggregation, notification, import, AI) is <b>Running</b> while it sends "
     "heartbeats, or <b>No heartbeat</b> after 15 seconds without one."],
    ["<b>Zones</b>", "One tile per zone with its state: <b>Clear</b>, <b>Alarm</b>, <b>Not all readings good</b> or "
     "<b>No channels</b>."],
], [32, 138])
box("No heartbeat", "A service shown as No heartbeat has stopped or lost its link to the message broker. On a "
    "two-server installation the standby copy takes over within about a minute. Tell the system administrator if the "
    "state does not return to Running.")

# ================================================================ 6
figure("dashboard", "Dashboard for an operator. The navigation bar is at the top with <b>Silence horn</b> and the <b>Live</b> connection marker; the red notice below it means alarm sound is still off in this browser.", 170)
chapter("Alarms")
section("Alarm priorities")
p("Each alarm has one of four priorities. The symbol shape tells them apart even without colour.")
prio_rows = []
for name, shp, col, sound, meaning in [
    ("Critical", "octagon", "#c62828", "Repeating horn", "Immediate danger to people. Act now."),
    ("High", "triangle", "#e65100", "Repeating horn", "Serious condition that needs action within minutes."),
    ("Medium", "diamond", "#f9a825", "One tone", "Condition that needs attention during the shift."),
    ("Low", "circle", "#1565c0", "None", "Information or minor deviation."),
]:
    prio_rows.append([shape(shp, col), "<b>%s</b>" % name, sound, meaning])
table(["", "Priority", "Sound", "Meaning"], prio_rows, [10, 24, 32, 104])
p("Alarms marked <b>Advisory</b> come from channels the safety system already protects. IGPMS shows them for "
  "information; the safety system takes the action.")
section("Alarm states")
table(["State", "Meaning"], [
    ["Active, not acknowledged", "The condition is present and nobody has acknowledged it. The row flashes."],
    ["Active, acknowledged", "Someone has taken responsibility; the condition is still present."],
    ["Cleared, not acknowledged", "The condition has gone, but the alarm still needs acknowledging."],
    ["Latched, reset needed", "A latching alarm has cleared and must be reset on purpose."],
    ["Shelved", "Hidden for a set time by an operator, with a reason."],
    ["Out of service", "Taken out of service through configuration."],
    ["Normal", "No alarm."],
], [55, 115])
section("Working with the alarm list")
p("<b>Alarms</b> lists active alarms, unacknowledged first, then by priority and time. Each row shows priority, state, "
  "zone, channel, the alarm message, the value and when it was raised. Unacknowledged rows flash once per second.")
sub("Acknowledge")
p("Select <b>Acknowledge</b> on the row (permission <font face='Courier'>alarm.ack</font>). You can add a comment. "
  "Acknowledging stops the horn for that alarm and records your name and the time.")
sub("Comment")
p("<b>Comment</b> adds a note to the alarm's history, for example what you found in the field.")
sub("Shelve and unshelve")
p("<b>Shelve</b> hides a nuisance alarm for 15 minutes, 1 hour, 4 hours, 8 hours or 12 hours (the maximum), with a "
  "reason (permission <font face='Courier'>alarm.shelve</font>). Critical alarms cannot be shelved. The alarm returns "
  "when the time ends, or earlier with <b>Unshelve</b>. Shelving is recorded and appears in the alarm report.")
sub("Reset")
p("<b>Reset</b> clears a latched alarm once its condition has gone (permission <font face='Courier'>alarm.reset</font>).")
box("If an action does not go through", "Alarm actions are carried out by the alarm service. If it does not answer "
    "within 3 seconds, the screen shows an error and nothing changes. Try again; if it keeps failing, check the "
    "Services card on the dashboard and call the system administrator.")
figure("alarms", "Active alarms. Unacknowledged alarms are listed first; the buttons on each row act on that alarm.", 170)
section("Keyboard use")
table(["Key", "Action"], [
    ["Up and down arrows", "Select the previous or next alarm"],
    ["A", "Acknowledge the selected alarm"],
    ["C", "Comment on the selected alarm"],
    ["S", "Silence the horn (alarms stay unacknowledged)"],
], [50, 120])
section("Alarm history")
p("<b>Alarm history</b> searches past alarms by <b>Period</b>, <b>From</b> and <b>To</b>, <b>Zone</b>, <b>Priority</b> "
  "and <b>State</b>. Select an alarm to see every event: raised, acknowledged, commented, shelved, cleared and closed, "
  "with the user and time of each.")

# ================================================================ 7
figure("history", "Alarm history with period, zone, priority and state filters.", 170)
chapter("Live values, floor plans and trends")
section("Live values")
p("<b>Live values</b> shows the current reading of each channel, with unit, quality and age. Choose a zone or "
  "<b>All zones</b>. Values update several times a second. A value that is not Good is shown with its quality instead "
  "of being presented as a normal number, so a stale or faulty reading cannot be mistaken for a safe one.")
figure("live", "Live values. A plain number is a good reading; a coloured edge and label show any other state.", 170)
section("Floor plans")
p("<b>Floor plans</b> shows a floor's drawing with each detector at its position and the zones outlined. Choose the "
  "<b>Floor</b>. A detector in alarm shows the priority symbol and whether it is acknowledged. The table <b>Detectors on this floor</b> "
  "lists the same points with zone, reading and state.")
figure("floors", "A floor plan. Zones are shaded by their worst state, and detectors without a position on the plan are listed under it.", 170)
section("Channel detail and trends")
p("Select a channel anywhere to open its detail page. It shows the trend for a chosen <b>Time range</b>, with poor-quality "
  "periods shaded, the lowest and highest values, and the channel's <b>Alarm rules</b> (type, setpoint, priority, message "
  "and operator action). Longer ranges use 1-minute or 15-minute summaries so the trend stays fast.")
p("Users with the <font face='Courier'>monitor.view_own</font> permission see only the zones they are responsible for.")

# ================================================================ 8 (placeholder numbering kept in order)
figure("channel", "Channel detail: current value, channel and device facts, the trend with alarm setpoints, and the alarm rules on the channel.", 170)
chapter("Gas leak detection and alarms in context")
p("IGPMS raises alarms from rules set on each channel: fixed setpoints (high and high-high), rate of rise, fault and "
  "quality rules, and discrete states. Rules have a deadband and can be delayed or latching. The alarm service "
  "evaluates every reading as it arrives; the target is under 2 seconds from detector to screen.")
section("When readings flood in")
p("During a large release many alarms can arrive in a short time. IGPMS keeps every alarm, sorts the list so the "
  "unacknowledged and highest-priority ones are on top, and the alarm report afterwards shows flood periods (more "
  "than 10 alarms in 10 minutes). Work from the top of the list and use the Emergency screen to coordinate.")
section("Suspected leaks")
p("A suspected leak is recorded on an incident (chapter 9). A leak can come from a threshold or rate alarm, from "
  "several detectors agreeing, from an ultrasonic detector, from an AI finding or from a person reporting it. Only "
  "a user with <font face='Courier'>leak.confirm</font> can confirm or reject it after a field check.")

# ================================================================ 9
chapter("Emergency")
p("The <b>Emergency</b> screen coordinates incidents: what happened, where, who is accounted for, which procedure "
  "to follow and who has been told. Readers include anyone with <font face='Courier'>incident.manage</font>, "
  "<font face='Courier'>leak.confirm</font>, <font face='Courier'>alarm.view</font> or "
  "<font face='Courier'>monitor.view</font>. Changes need <font face='Courier'>incident.manage</font>.")
section("The incident list")
p("The left side lists <b>Incidents</b>, newest first, with severity and status. Tick <b>Show closed incidents</b> to see "
  "past ones. Select an incident to open it. The screen updates by itself when anyone changes an incident.")
figure("emergency", "Emergency screen with an open incident: header and actions, approved procedures, roll call, a confirmed leak and the timeline.", 170)
section("Opening an incident")
steps([
    "Select <b>Open an incident</b>.",
    "Enter a short title, choose the severity and the <b>Affected zones</b>. All zones must be in the same facility.",
    "Save. IGPMS gives the incident a code such as INC-2026-0007 and sends notifications to the people on the "
    "notification routes for those zones.",
])
table(["Severity", "Notification priority"], [
    ["Minor", "Medium"], ["Serious", "High"], ["Major", "Critical"], ["Emergency", "Critical"],
], [60, 110])
section("Acknowledging an incident")
p("Everyone who reads the incident should select <b>Acknowledge</b>. It records that you have seen it, once per person. "
  "The screen then shows <b>You have acknowledged</b>.")
section("Status and severity")
p("Use <b>Change severity, status or zones</b> to update the incident. The status moves between <b>Open</b> and "
  "<b>Contained</b> as the situation changes. <b>Closed</b> is final and needs a summary of at least 10 characters. "
  "Raising the severity sends notifications again at the new level.")
section("The timeline")
p("The <b>Incident timeline</b> records every step with the user and time: status and severity changes, notes, "
  "evacuations, investigation findings, linked alarms and leak decisions. Use <b>Add to the timeline</b> for a note, an "
  "evacuation, an investigation entry or to link an alarm. Notes and investigation entries can still be added after "
  "the incident is closed.")
p("The alarm panel shows alarms linked to the incident and the open alarms in its zones.")
section("Leaks")
steps([
    "Select <b>Record a suspected leak</b>, choose the zone and how it was detected, and save.",
    "After the field check, a user with <font face='Courier'>leak.confirm</font> selects <b>Record the field check</b>, "
    "chooses confirmed or rejected, the verification method (portable reading, visual, acoustic or other) and writes "
    "what was found.",
])
section("Roll call and accountability")
p("Select <b>Start roll call</b> to list the workers present in the affected zones from their badge records. Mark each person "
  "as <b>accounted</b>, <b>missing</b> or <b>injured</b> as reports come in. The list shows at a glance who is still "
  "missing.")
section("Procedures and contacts")
p("The incident shows the approved emergency procedures for its zones, and the emergency contacts list with phone "
  "numbers. Contacts are kept by users with <font face='Courier'>incident.manage</font>.")
p("Procedures need two people. Select <b>Propose a procedure</b> or <b>Propose a change</b>, write the text and a reason. "
  "A second person with change approval must approve it before it is shown. Each approval adds a new version; the "
  "earlier versions are kept for the record.")
section("Incident report")
p("<b>Print the incident report</b> opens a print layout of the incident with its zones, timeline, leaks, roll call "
  "and notifications. Print it or save it as PDF from the browser's print dialog.")

# ================================================================ 10
chapter("Safety and ventilation")
p("This screen (permission <font face='Courier'>monitor.view</font>) shows what the safety controllers and the "
  "ventilation fans report. It is read only: IGPMS does not write to the safety controller and does not start or "
  "stop fans. The screen updates as soon as a status changes.")
section("Safety systems")
p("Each safety controller is listed with its protocol, poll interval, status, the last report time and the number "
  "of devices and channels behind it. If the poller has sent nothing for three poll intervals (at least 10 seconds), "
  "the controller is marked <b>No recent report from the poller</b>. Treat its channels as unknown until the link is back.")
section("Ventilation")
table(["Fan status", "Meaning"], [
    ["<b>Running</b>", "The run signal is on, or airflow is at least 80 % of the design airflow."],
    ["<b>Low airflow</b>", "Airflow is below 80 % of the design airflow."],
    ["<b>Stopped</b>", "The run signal is off."],
    ["<b>Fault</b>", "The fan reports a fault. This overrides the other states."],
    ["<b>Unknown</b>", "No usable run or airflow reading. IGPMS never assumes a fan is running."],
], [32, 138])
p("The <b>Fan running</b> and <b>Fan fault</b> columns show the on/off signals as <b>Yes</b> or <b>No</b>. "
  "<b>Not connected</b> means the fan has no such signal wired to IGPMS.")

# ================================================================ 11
figure("plant", "Safety and ventilation. One controller has lost communication; one fan runs below 80 % of its design airflow.", 170)
chapter("AI advisory")
box("Advisory only", "AI results help you notice trends and sensor problems early. They never raise alarms, never "
    "change alarm rules and never replace a detector reading or a field check.")
section("Results to look at")
p("The <b>AI results</b> list shows findings from active models: <b>watch</b> (a trend worth following), <b>anomaly</b> "
  "(a reading far from its usual pattern) and <b>sensor fault</b> (for example a flat-lined sensor). Each result shows "
  "the channel, zone, score, confidence and a short explanation. New findings appear without refreshing.")
figure("ai", "AI advisory: recent results with their reasons and confidence, and the model table with the false alert rate.", 170)
section("Reviewing a result")
p("Users with <font face='Courier'>ai.review</font> select a result, choose <b>Your verdict</b> (useful, false alert or "
  "unclear) and select <b>Save review</b>. A comment is needed unless the result was useful. Reviews feed the model "
  "performance figures.")
section("Forecasts")
p("<b>Forecasts</b> shows, per channel, where readings are heading over the next minutes and the first alarm setpoint "
  "they would reach, nearest first.")
section("Models and deployment")
p("<b>Models</b> lists the registered models, their deployments and their false-alert rate per 100 channels per week. "
  "AI Engineers start a model in <b>shadow</b> (it runs, but operators do not see its results), and after 30 days in "
  "shadow select <b>Request go-live</b>. Go-live and retirement of an active model are change requests that a second "
  "person with change approval decides (chapter 15).")

# ================================================================ 12
chapter("Maintenance")
p("The <b>Maintenance</b> screen is for users with <font face='Courier'>maintenance.manage</font> or "
  "<font face='Courier'>device.manage</font>. It has three parts: tasks, instruments and records.")
section("Maintenance tasks")
steps([
    "Select <b>Plan a task</b>. Choose the device, the task type (inspection, calibration, bump test, repair, "
    "replacement, cleaning or other), a title and the due date. Assign it to a person if you like.",
    "When work starts, select <b>Start</b>. When it is finished, select <b>Done</b> and add notes and the path of the "
    "certificate file if there is one.",
    "Use <b>Cancel</b> for a task that is no longer needed. Done and cancelled tasks cannot be reopened.",
])
p("Tasks past their due date are marked <b>Overdue</b>. A list of tasks falling due reaches open Maintenance screens "
  "as soon as it changes.")
figure("maint-tasks", "Maintenance tasks. The tab title counts overdue tasks.", 170)
section("Instruments")
p("The <b>Instruments</b> table shows each device with its last calibration and last bump test and whether either is "
  "overdue.")
box("Overdue calibration lowers reading quality", "When a channel's calibration is overdue, its readings are marked "
    "UNCERTAIN until a passing calibration is recorded. This is shown as <b>Overdue: readings are UNCERTAIN</b>.", "warn")
figure("maint-instruments", "Instruments with calibration due dates and the latest calibration and bump test.", 170)
section("Recording a calibration")
steps([
    "Select <b>Record a calibration</b>.",
    "Enter the device and channel, who did it, the calibration gas, concentration, unit, lot and expiry, the zero and "
    "span readings before and after, the result (pass, adjusted or fail) and the next due date.",
    "If the work was a planned task, choose it; the task is completed at the same time.",
    "Save. A pass or adjusted result with a next due date moves the channel's calibration due date. A fail never does.",
])
p("Calibration gas past its expiry date is refused. Records cannot be changed once saved; to correct a mistake, record "
  "a new calibration. Docking station files are imported automatically and appear in the same lists.")
section("Recording a bump test")
p("Select <b>Record a bump test</b>, enter the device, gas, concentration, unit and result (pass or fail), and save.")

# ================================================================ 13
chapter("People and exposure")
p("The <b>People</b> screen keeps worker records and training, and works out gas exposure from where workers were "
  "and what the zone detectors read.")
section("Workers")
p("Users with <font face='Courier'>personnel.manage</font> select <b>Add a worker</b> or <b>Edit</b> to keep the "
  "employee number, name, facility, badge number and linked user account. Emergency staff and exposure readers can see "
  "workers but not their badge numbers or accounts. Set a worker inactive when they leave; records are never deleted.")
figure("people-workers", "Workers and their training status.", 170)
section("Training")
p("Open a worker and select <b>Add training</b> to record a course, the completion date and the expiry date. Expired "
  "training is marked <b>Expired</b>.")
section("Exposure limits")
p("<b>Exposure limits</b> holds the limits per gas: 8-hour time-weighted average (TWA8), 15-minute short-term limit "
  "(STEL15) and ceiling, with the source (for example ACGIH TLV or OSHA PEL), version and jurisdiction. Select "
  "<b>Add a limit</b> to add one.")
section("Calculating exposure")
steps([
    "Select <b>Calculate a day</b>.",
    "Choose the <b>Day (UTC)</b> and the limit source to compare against.",
    "Select <b>Calculate</b>. Results appear under <b>Exposure results</b>; a second calculation for the same day "
    "replaces the first.",
])
p("For each minute a worker's badge shows them in a zone, IGPMS takes the highest 1-minute average of the zone's "
  "usable detectors for that gas. Minutes outside any zone, or in a zone with no usable detector, count as zero and "
  "are reported, so a result marked <b>Incomplete</b> may understate exposure. TWA8 is the total divided by 480 minutes; "
  "STEL15 is the highest 15-minute average.")
box("An estimate, not a personal measurement", "Zone estimates come from fixed detectors and badge records. They do "
    "not replace personal gas monitors or occupational hygiene sampling.", "warn")
figure("people-exposure", "Exposure tab for a safety manager: calculated results per worker and gas, with the data coverage, and the stored limits.", 170)
section("Your own results")
p("Workers with <font face='Courier'>exposure.view_own</font> see only the results for their own worker record, "
  "under <b>People</b>.")

# ================================================================ 14
figure("worker", "A worker sees only their own results on <b>My exposure</b>.", 170)
chapter("Reports")
p("The <b>Reports</b> screen (permission <font face='Courier'>report.view</font>) produces reports for a chosen period. "
  "Choose the <b>Report</b> and the <b>Period</b> (last 24 hours, 7 days, 30 days or 90 days). Every report can be "
  "downloaded with <b>Download CSV</b> for use in a spreadsheet. A report covers at most 92 days.")
table(["Report", "Contents"], [
    ["Alarm performance", "Alarms per hour and per 10 minutes, the busiest 10 minutes, time in flood, counts and "
     "acknowledgement times by priority, the 10 most frequent alarms, chattering alarms and alarms open more than 24 hours. "
     "Targets follow ISA-18.2 and EEMUA 191."],
    ["Monitoring and sensor performance", "Per channel: minimum, average and maximum of good readings, availability "
     "(share of the period with good data), share of good samples and alarm count. Channels below 95 % availability "
     "are counted in the summary."],
    ["Incidents", "Incidents opened in the period with severity, status, zones, hours open, linked alarms, confirmed "
     "leaks and evacuations, and the average time to close."],
    ["Calibration and bump tests", "Every calibration and bump test in the period with results, and the channels "
     "overdue for calibration at the end of it."],
    ["Maintenance", "Tasks due or completed in the period, the share done on time, overdue and cancelled tasks."],
    ["Personnel exposure", "Exposure results with the limit used and whether it was exceeded. Needs "
     "<font face='Courier'>exposure.view</font> as well, and each viewing is recorded in the audit log."],
], [45, 125])

# ================================================================ 15
figure("reports", "Alarm performance report for the last 7 days.", 170)
chapter("Changes and approvals")
p("Changes that affect protection follow a two-person rule. One person proposes the change with a reason; a second "
  "person with <font face='Courier'>change.approve</font> approves or rejects it. Nobody can approve their own request, "
  "and nothing changes until approval.")
table(["What is changed", "Where it is proposed"], [
    ["Alarm rules (setpoints, priorities, delays, messages)", "Admin, Alarm rules"],
    ["Emergency procedures", "Emergency"],
    ["Channel fault bands (valid 4-20 mA ranges)", "Admin, Site setup"],
    ["AI model go-live and retirement", "AI advisory, Models"],
    ["Role permissions", "Admin, Roles and system"],
], [95, 75])
section("Deciding a request")
steps([
    "Open <b>Admin</b>, <b>Approvals</b>. Pending requests show who asked, when, the reason and the change itself "
    "(before and after).",
    "Check the change. For alarm rules, the alarm service uses an approved rule within seconds.",
    "Select <b>Approve</b>, or write a <b>Note</b> and select <b>Reject</b>. A rejection needs a note.",
])
p("If the thing being changed has changed since the request was made, for example someone else edited the same rule, "
  "approval fails and the request is marked failed. Propose the change again against the current version.")
p("Approving needs a session that passed MFA. <b>Recent decisions</b> lists what was approved, rejected or failed.")

# ================================================================ 16
figure("approvals", "Approvals. The requester cannot decide their own request; the page says so in place of the buttons.", 170)
chapter("Administration")
section("Alarm rules")
p("<b>Admin</b>, <b>Alarm rules</b> lists every rule with its channel, type, setpoint, deadband, priority and state. "
  "Users with <font face='Courier'>alarm.configure</font> select <b>Propose a new rule</b> or <b>Propose change</b>. The "
  "<b>Change requests</b> tab shows rule requests and their outcome.")
figure("rules", "Alarm rules. Every change is proposed and then approved by a second person.", 170)
section("Site setup")
p("<b>Site setup</b> holds the plant structure in tabs: <b>Facilities</b>, <b>Buildings</b>, <b>Floors</b>, <b>Zones</b> "
  "(permission <font face='Courier'>facility.manage</font>), and <b>Gateways</b>, <b>Devices</b>, <b>Channels</b> "
  "(permission <font face='Courier'>device.manage</font>). Use <b>Add</b> and <b>Edit</b>; each change asks for a "
  "<b>Reason (kept in the configuration history)</b>. Nothing is deleted: set a device to retired or a channel to "
  "disabled instead.")
bullets([
    "Device tags follow the site pattern, for example S01-A03-GD-017. Channel tags are the device tag plus the "
    "parameter, for example S01-A03-GD-017.PV.",
    "A gateway needs the SHA-256 fingerprint of its client certificate; the gateway uses that certificate to fetch "
    "its configuration.",
    "<b>Fault bands</b> on a channel set which mA ranges are valid, fault or out of range. There must be exactly one "
    "valid band, no overlaps, all between 0 and 25 mA. Select <b>Send for approval</b>; the change follows chapter 15.",
])
section("Notifications")
p("<b>Notifications</b> sets who is told about alarms and incidents. Select <b>Add a route</b> and choose the zone "
  "(or all), <b>Alarms of priority</b>, <b>Send to</b> a user or a role, <b>By</b> mail or push, and <b>Wait (minutes)</b>. "
  "A wait of 0 sends at once; a longer wait escalates an alarm that nobody has acknowledged in that time. Incident "
  "notifications use routes with no wait. The <b>Delivery record</b> shows each message and whether it was delivered.")
figure("notifications", "Notification routes and the delivery record.", 170)
section("Users")
p("<b>Users</b> (permission <font face='Courier'>user.manage</font>, with MFA) lists accounts with their roles and state.")
bullets([
    "<b>Add a user</b>: username, display name, optional email, a starting password, roles and <b>Require MFA</b>. "
    "Roles with administration, AI deployment or change approval need MFA. When MFA is on, IGPMS shows a one-time "
    "setup code: pass it to the user and select <b>I have noted the code</b>.",
    "<b>Edit</b> changes roles, resets the password or MFA, disables the account or selects <b>Unlock the account</b>.",
    "You cannot give a role whose permissions you do not hold, disable yourself or remove your own user management.",
    "Nobody may hold both AI deployment and change approval.",
])
figure("users", "Users with their roles, MFA state and last login.", 170)
section("Roles and system")
sub("Role permissions")
p("Users with <font face='Courier'>role.manage</font> choose a role, tick or untick permissions, write a reason and "
  "select <b>Request change</b>. Added permissions show in green and removed ones in red. The change is a request that "
  "a second person approves. IGPMS refuses a change that would leave no active user able to manage roles, approve "
  "changes, manage users or run the system, and a change that gives an MFA permission to a role whose users do not "
  "all have MFA. If a request for the chosen role is already waiting, the screen says so and <b>Request change</b> "
  "stays off until that request is approved or rejected.")
sub("Backups")
p("The <b>Backups</b> tab (permission <font face='Courier'>system.admin</font>) shows the backup history written by "
  "the nightly and incremental backup jobs, with size, location and verification. Warnings show when there has been "
  "no successful backup for 26 hours or no restore test for 35 days. A restore test done by hand can be recorded with "
  "its result, times, the backup restored and what was checked.")
sub("Software updates")
p("The <b>Software updates</b> tab shows the version running on this server and the update record. After installing a "
  "signed update bundle, record the version, the manifest SHA-256 printed by the bundle check, the hosts and the "
  "result. A failed or rolled-back update needs notes.")
figure("roles", "Role permissions for the auditor role while a change to it waits for approval.", 150)
figure("backups", "Backups tab: last successful backup and restore test, history, and the form for a restore test done by hand.", 150)
section("Audit")
p("<b>Audit</b> (permission <font face='Courier'>audit.view</font>) shows the newest 200 audit records: who did what, "
  "when, from where, and the values before and after. Every login, alarm action, configuration change, approval and "
  "report of personal data is recorded. Select <b>Check the audit chain</b> to confirm that no record has been changed "
  "or removed; the result names the first broken record if there is one.")

# ================================================================ 17
figure("audit", "Audit records, newest first, with the user, address, action and reason.", 170)
chapter("Roles and permissions")
p("Your administrator gives you one or more roles. The table shows the main work of each standard role; your site may "
  "have adjusted them through approved role changes.")
table(["Role", "Main work"], [
    ["Super Administrator", "Everything, including role permissions and creating AI Engineers. MFA required."],
    ["System Administrator", "Users, backups, updates, notifications, system health. MFA required."],
    ["Safety Manager", "Alarms, alarm rules, approvals, incidents, leak confirmation, personnel and exposure, reports. MFA required."],
    ["Gas Monitoring Operator", "Watch readings, handle alarms, open and run incidents, review AI results, reports."],
    ["Emergency Officer", "Incidents, leak confirmation, roll call, contacts and procedures, reports."],
    ["Maintenance Engineer", "Maintenance tasks, calibrations and bump tests, reports."],
    ["Instrumentation Engineer", "Devices, channels and fault bands, maintenance records, reports."],
    ["AI Engineer", "AI models: shadow runs and go-live requests. MFA required."],
    ["Facility Manager", "Facilities, buildings, floors and zones; workers and training; reports."],
    ["Environmental Officer", "Readings, exposure results, reports."],
    ["Auditor", "Read-only view of readings, alarms, reports and the audit log."],
    ["Worker", "Readings and alarms for assigned zones, own exposure results."],
    ["Management", "Reports."],
], [48, 122])

# ================================================================ 18
chapter("Troubleshooting")
table(["Problem", "What to do"], [
    ["Wrong username or password", "Check Caps Lock. After 5 failures the account locks for 15 minutes; an administrator can unlock it."],
    ["Authenticator code refused", "Check the phone's clock is set automatically. A code works once; wait for the next one."],
    ["No valid setup code", "The setup code expired (72 hours) or was replaced. Ask an administrator for a new one."],
    ["No alarm horn", "Click once anywhere on the page after logging in, check the workstation volume and that the browser allows sound for the site."],
    ["Readings show Stale or Comm lost for a whole area", "The gateway or controller link may be down. Check the Safety and ventilation screen and call maintenance."],
    ["Alarm action error after 3 seconds", "The alarm service did not answer. Retry, check the Services card and call the system administrator."],
    ["A menu or button is missing", "Your role does not include it. Ask your administrator."],
    ["Logged out unexpectedly", "30 minutes without activity, 12 hours since logging in, or an administrator changed your account."],
    ["Approval fails with 'changed after this request'", "Someone changed the same item first. Propose the change again."],
    ["Report refused", "A report covers at most 92 days; choose a shorter period. The exposure report also needs exposure.view."],
], [58, 112])
p("For anything not listed, note the time, the screen and any message shown, and contact the system administrator. "
  "The server records every error with the time, which helps them find it in the logs.")

# ================================================================ 19
chapter("Glossary")
table(["Term", "Meaning"], [
    ["Acknowledge", "Confirm that you have seen an alarm and are responsible for dealing with it."],
    ["Bump test", "A short gas test that confirms a detector responds, without adjusting it."],
    ["Calibration", "Setting a detector's zero and span against a certified test gas."],
    ["Change request", "A proposed change that a second person must approve before it takes effect."],
    ["Channel", "One measured value from a device, for example a gas concentration or a fan run signal."],
    ["Deadband", "The margin a reading must move back past the setpoint before an alarm clears."],
    ["Fault band", "A 4-20 mA range that means a transmitter fault rather than a gas value."],
    ["Gateway", "Field equipment that reads detectors and sends their readings to IGPMS."],
    ["Heartbeat", "A short message each IGPMS service sends every 5 seconds to show it is running."],
    ["Latching", "An alarm that stays on after the condition clears until someone resets it."],
    ["MFA", "Multi-factor authentication: a password plus a code from an authenticator app."],
    ["Shadow (AI)", "A model running for evaluation whose results operators do not see."],
    ["Shelve", "Hide an alarm for a set time, with a reason."],
    ["STEL15", "Short-term exposure limit: the highest average over any 15 minutes."],
    ["Supervisory", "Monitoring and reporting only, with no control of the safety system."],
    ["TWA8", "Time-weighted average exposure over an 8-hour day."],
    ["Zone", "An area of the plant with its own detectors, hazard class and responsible person."],
], [35, 135])

doc.multiBuild(story)
print("written", OUT)
