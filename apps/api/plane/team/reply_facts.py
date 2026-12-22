# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Use live, shared Plane records for status and check citations in project-specific DMs."""

import re

from .inference import redact

# Only simple English status questions short-circuit a model call. Advice, follow-up
# questions, group messages and other languages continue through normal inference.
_STATUS = re.compile(
    r"(?:what (?:work |tasks? |items? |issues? )?are you (?:doing|working on|assigned(?: to)?)"
    r"|are you (?:doing anything|working(?: on (?:anything|something))?|busy|free)"
    r"|what(?:'s| is) (?:your (?:current )?(?:work|status|assignment)|on your plate)"
    r"|what (?:work|tasks?|issues?) (?:is|are) assigned to you)"
    r"(?: right now| at the moment| currently| today)?"
)
_REFERENCE = re.compile(r"(?<!\w)([A-Z][A-Z0-9_]{0,31})-([1-9]\d{0,8})(?!\w)")
_LABELS = {
    "assigned": "Assigned to me",
    "running": "I’m working on",
    "queued": "Queued",
    "waiting": "Waiting for input",
    "failed": "Needs help",
    "recovering": "Recovering",
    "held": "Blocked",
    "delivered": "In review",
    "paused": "Paused",
    "manual": "Handed off",
}


def status_answer(query, summary):
    if not summary or len(query) > 500:
        return None
    question, _, detail = " ".join(query.lower().replace("’", "'").split()).partition("?")
    if detail.strip() and not re.match(
        r"^(?:please )?include (?:the |any )?(?:current )?(?:work )?item id\b", detail.strip()
    ):
        return None
    for alias in [*summary["project_names"], *summary["project_codes"]]:
        question = re.sub(r"\s+(?:in|for|on) " + re.escape(alias.lower()) + r"(?= |$)", "", question)
    if not _STATUS.fullmatch(question.strip(" .!")):
        return None

    rows = summary["agent_assignments"]
    if not rows:
        return "I have no active assignments in the projects we share here."
    lines = []
    if not any(row["status"] == "running" for row in rows):
        lines.append("I don’t have a task running here right now.")
    for row in rows:
        label = _LABELS.get(row["status"], "Status unavailable")
        name = " ".join(redact(row["name"]).split())[:200]
        lines.append(f"{label} · {row['identifier']} · {name}")
    return "\n".join(lines)


def in_scope(text, summary):
    codes = set(summary["project_codes"])
    return all(match[1] in codes or match[1] in {"PR", "UTF", "ISO"} for match in _REFERENCE.finditer(text))


def check_project_reply(answer, summary):
    if not summary or not summary["explicit_project"] or not isinstance(answer.get("text"), str):
        return answer
    if in_scope(answer["text"], summary):
        return answer

    # Never post a card from an unrelated project. Retain verified totals without
    # inferring a specific stage or decision from the previous conversation.
    facts = []
    for project in summary.get("project_details", [])[:6]:
        facts.append(
            f"{project['identifier']} has {project['open']} open items. "
            f"{project['missing_owners']} have no active owner "
            f"({project['unassigned']} unassigned, {project['inactive_only']} assigned only to inactive members)."
        )
    facts.append("I couldn’t verify the relevant card in this project. Could you send its work item ID?")
    return {"text": "\n".join(facts)}
