# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Device coverage for current submissions and free-form labels from older clients."""

import re

from django.db.models import OuterRef, Subquery

from .models import Check, Record

# Match complete device terms. A mixed label (e.g. "PC with Xbox controller")
# needs clarification before it can satisfy a device-specific requirement.
ALIASES = {
    "PC": r"pc|desktop|laptop|windows(?:\s*(?:10|11))?|win(?:10|11)|mac(?:os|book)?|linux",
    "Mobile": r"mobile|phone|tablet|android\d*|ios\d*|ipados\d*|iphone\d*|ipad\d*|pixel\d*|galaxy|oneplus|xiaomi",
    "Xbox": r"x\s*box(?:\s*(?:one|series\s*[sx]|360))?|xb1|xsx|xss",
    "PlayStation": r"play\s*station(?:\s*[45])?|ps\s*[45](?:\s*pro)?",
    "Nintendo Switch": r"(?:nintendo\s*)?switch\s*2?",
}


def _platforms(label):
    return {name for name, terms in ALIASES.items() if re.search(rf"\b(?:{terms})\b", label, re.I)}


def covers_device(required, result):
    device = result.get("device")
    model = result.get("device_model", "")
    if not isinstance(device, str) or not device.strip() or not isinstance(model, str):
        return False
    if required == "Any":
        return True
    return _platforms(device) == {required} and _platforms(model) <= {required}


def reopen_mismatches(build):
    """Under the review lock, reopen legacy passes once without rewriting the tester's evidence."""
    if build.approved_at or build.superseded_at:
        return False
    last_pass = Record.objects.filter(build=build, test_case_id=OuterRef("pk"), action__in=["passed", "carried"])
    passed = build.checks.filter(revised_at=None, status=Check.Status.PASSED)
    results = passed.annotate(result=Subquery(last_pass.values("details")[:1])).values_list("pk", "spec", "result")
    missing = [pk for pk, spec, result in results if not covers_device(spec["platform"], result or {})]
    if not missing:
        return False
    return passed.filter(pk__in=missing).update(status=Check.Status.UNTESTED, tester=None, requested_tester=None)
