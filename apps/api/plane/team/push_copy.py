# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Lock-screen QA push copy. Only a validated identifier, device labels and count."""

import re

# Canonical labels from teamqa.validation.Specification.platform.
DEVICES = ("PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch", "Any")
_DEVICE = {name.casefold(): name for name in DEVICES}
_WORK = re.compile(r"[A-Z0-9][A-Z0-9_]{0,11}-[1-9][0-9]{0,9}")
_TITLES = {
    "initial": "Ready to test",
    "retest": "Retest ready",
    "due": "Checks due",
    "coverage": "Testers needed",
    "unclaimed": "Still unclaimed",
    "failure": "Check failed",
    "blocked": "Check blocked",
    "questions": "Decision needed",
}


def qa_copy(purpose, identifier, platforms=(), count=None):
    """Lock-screen text is built from structured metadata, never a QA prompt or player report."""
    kind = purpose.partition("-")[0] if isinstance(purpose, str) else ""
    title = _TITLES.get(kind, "QA update")
    ident = identifier.strip().upper() if isinstance(identifier, str) else ""
    if _WORK.fullmatch(ident):
        title = f"{ident} · {title}"
    items = (platforms,) if isinstance(platforms, str) else platforms or ()
    found = {_DEVICE.get(item.strip().casefold()) for item in items if isinstance(item, str)}
    devices = [label for label in DEVICES if label in found and label != "Any"]
    on = " on " + " or ".join(devices) if devices else ""
    if len(devices) > 2:
        on = f" across {len(devices)} device types"
    elif "Any" in found:
        on = "" if devices else " on any device"
    n = count if type(count) is int and 1 <= count <= 100 else None
    checks = ("1 check" if n == 1 else f"{n} checks") if n else "Checks"
    if kind == "initial":
        body = f"{checks} ready{on}. Claim one to start."
    elif kind == "unclaimed":
        body = f"{checks} still open{on}. Claim one if you can help."
    elif kind == "retest":
        body = f"Run {checks.lower() if n else 'your check'} again{on} and record the result."
    elif kind == "due":
        body = f"Record or release {checks.lower() if n else 'your checks'}{on}."
    elif kind == "coverage":
        body = f"{checks} still open{on}. Review coverage."
    elif kind == "failure":
        body = f"Review the failed check{on} and its evidence."
    elif kind == "blocked":
        body = f"See what stopped testing{on} and help unblock it."
    elif kind == "questions":
        body = "Answer the open question so testing can start."
    else:
        body = "Open the checklist to see what changed."
    return title, body
