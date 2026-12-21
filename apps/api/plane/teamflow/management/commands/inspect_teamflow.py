# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Read-only inventory. Includes references and counts, never messages or file contents."""

import json
from collections import Counter, defaultdict
from uuid import UUID

from django.core.management.base import BaseCommand, CommandError
from django.db.models import Q

from plane.db.models import (
    FileAsset,
    Issue,
    IssueAssignee,
    IssueLink,
    IssueRelation,
    Module,
    ModuleIssue,
    ModuleLink,
    Project,
    ProjectMember,
    StateGroup,
    Workspace,
    WorkspaceMember,
)
from plane.db.models.module import ModuleStatus
from plane.teamflow.legacy import match_template, stage_key
from plane.teamflow.models import Application, Brief
from plane.teamflow.templates import PLAN_KEYS, TEMPLATES, default_edges

CLOSED = (StateGroup.CANCELLED, StateGroup.COMPLETED)


def _inspect(project, module_id):
    modules = Module.objects.filter(project=project, workspace_id=project.workspace_id, archived_at__isnull=True)
    if module_id:
        modules = modules.filter(id=module_id)
    modules = {row.id: row for row in modules.order_by("name")}
    links = ModuleIssue.objects.filter(
        workspace_id=project.workspace_id,
        project=project,
        module_id__in=modules,
    )
    cards = Issue.issue_objects.filter(project=project, workspace_id=project.workspace_id)
    if module_id:
        cards = cards.filter(id__in=links.values("issue_id"))
    cards = {row.id: row for row in cards.select_related("state").order_by("sequence_id")}
    active = set(
        ProjectMember.objects.filter(
            project=project,
            is_active=True,
            member__is_active=True,
            member_id__in=WorkspaceMember.objects.filter(workspace_id=project.workspace_id, is_active=True).values(
                "member_id"
            ),
        ).values_list("member_id", flat=True)
    )
    owners, membership, grouped = defaultdict(set), defaultdict(set), defaultdict(list)
    for item_id, member_id in IssueAssignee.objects.filter(project=project, issue_id__in=cards).values_list(
        "issue_id", "assignee_id"
    ):
        owners[item_id].add(member_id)
    for item_id, mid in links.values_list("issue_id", "module_id"):
        if item_id in cards:
            membership[item_id].add(mid)
            grouped[mid].append(cards[item_id])
    linked = set()
    edges = set(
        IssueRelation.objects.filter(
            Q(issue_id__in=cards) | Q(related_issue_id__in=cards), workspace_id=project.workspace_id
        ).values_list("issue_id", "related_issue_id", "relation_type")
    )
    for left, right, _ in edges:
        linked.update((left, right))
    external = Counter(IssueLink.objects.filter(project=project, issue_id__in=cards).values_list("issue_id", flat=True))
    documentation = Counter(
        ModuleLink.objects.filter(project=project, module_id__in=modules).values_list("module_id", flat=True)
    )
    files = Counter(
        FileAsset.objects.filter(
            project=project,
            issue_id__in=cards,
            is_uploaded=True,
            is_deleted=False,
            is_archived=False,
            entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
        ).values_list("issue_id", flat=True)
    )
    briefs = {
        row.issue_id: row
        for row in Brief.objects.filter(project_id=project.id, workspace_id=project.workspace_id, issue_id__in=cards)
    }
    registered = set(Application.objects.filter(project=project).values_list("module_id", flat=True))
    paused = {mid for mid, module in modules.items() if module.status == ModuleStatus.PAUSED}
    issues = []
    counts = Counter(
        {
            "modules": len(modules),
            "items": len(cards),
            "open": 0,
            "open_unassigned": 0,
            "open_inactive_owners_only": 0,
            "open_coding": 0,
            "open_coding_unassigned": 0,
            "open_coding_with_description": 0,
            "open_coding_in_paused_modules": 0,
            "open_standard_stages": 0,
            "open_standard_stages_with_relationships": 0,
        }
    )
    for item_id, card in cards.items():
        if card.state and card.state.group in CLOSED:
            continue
        counts["open"] += 1
        key = stage_key(card.name)
        reasons = []
        if not owners[item_id]:
            counts["open_unassigned"] += 1
            reasons.append("no owner")
        elif not (active & owners[item_id]):
            counts["open_inactive_owners_only"] += 1
            reasons.append("no current owner")
        if key:
            counts["open_standard_stages"] += 1
            counts["open_standard_stages_with_relationships"] += int(item_id in linked)
            if item_id not in linked:
                reasons.append("no relationships")
            if len(membership[item_id]) != 1:
                reasons.append("unclear module")
        if key == "coding":
            counts["open_coding"] += 1
            counts["open_coding_unassigned"] += int(not owners[item_id])
            counts["open_coding_with_description"] += int(bool((card.description_stripped or "").strip()))
            counts["open_coding_in_paused_modules"] += int(bool(membership[item_id] & paused))
        if reasons:
            issues.append({"item": f"{project.identifier}-{card.sequence_id}", "reasons": reasons})

    summaries = []
    for mid, module in modules.items():
        rows = grouped[mid]
        template = match_template(rows)
        plan = next((card for card in rows if stage_key(card.name) in PLAN_KEYS), None)
        brief = briefs.get(plan.id) if plan else None
        suggestions = []
        gaps = []
        if mid not in registered:
            if not template:
                gaps.append("nonstandard or ambiguous stages")
            if not module.lead_id or module.lead_id not in active:
                gaps.append("no current module lead")
            if not brief or not (brief.outcome.strip() and brief.acceptance.strip()):
                gaps.append("review outcome and acceptance criteria")
            if template:
                by_key = {stage_key(card.name): card for card in rows}
                for step in default_edges(TEMPLATES[template][1]):
                    for kind in ("blocked_by", "relates_to"):
                        for other in step[kind]:
                            left, right = by_key[step["key"]], by_key[other]
                            if (left.id, right.id, kind) in edges:
                                continue
                            if kind == "relates_to" and (right.id, left.id, kind) in edges:
                                continue
                            suggestions.append([left.sequence_id, kind, right.sequence_id])
        summaries.append(
            {
                "id": str(mid),
                "module": module.name,
                "status": module.status,
                "registered": mid in registered,
                "template_match": template,
                "documentation_links": documentation[mid],
                "has_description": bool(module.description.strip()),
                "needs_review": gaps,
                "proposed_links_for_review": suggestions,
                "stages": [
                    {
                        "number": card.sequence_id,
                        "stage": stage_key(card.name),
                        "state": card.state.group if card.state else None,
                        "active_owners": len(active & owners[card.id]),
                        "has_description": bool((card.description_stripped or "").strip()),
                        "files": files[card.id],
                        "links": external[card.id],
                    }
                    for card in sorted(rows, key=lambda issue: issue.sequence_id)
                    if stage_key(card.name)
                ],
            }
        )
    return {"project": project.identifier, "counts": dict(counts), "modules": summaries, "needs_review": issues}


class Command(BaseCommand):
    help = "Inspect current module handoffs and ownership. Read-only. Does not send messages or start work."

    def add_arguments(self, parser):
        parser.add_argument("--workspace", required=True)
        parser.add_argument("--project")
        parser.add_argument("--module", type=UUID)
        parser.add_argument("--dry-run", action="store_true", help="Already the default. This command never writes.")

    def handle(self, *args, **options):
        workspace = Workspace.objects.filter(slug=options["workspace"]).first()
        if not workspace:
            raise CommandError("Workspace unavailable.")
        projects = Project.objects.filter(workspace=workspace, archived_at__isnull=True)
        if value := options["project"]:
            try:
                projects = projects.filter(id=UUID(value))
            except ValueError:
                projects = projects.filter(identifier__iexact=value)
        if module_id := options["module"]:
            projects = projects.filter(
                id__in=Module.objects.filter(id=module_id, workspace=workspace, archived_at__isnull=True).values(
                    "project_id"
                )
            )
        results = [_inspect(project, module_id) for project in projects.order_by("identifier")]
        if not results:
            raise CommandError("No matching active projects or modules.")
        users = WorkspaceMember.objects.filter(workspace=workspace, member__is_active=True, is_active=True)
        totals = {
            "active_humans": users.filter(member__is_bot=False).count(),
            "active_bots": users.filter(member__is_bot=True).count(),
            "projects": len(results),
        }
        for key in results[0]["counts"]:
            totals[key] = sum(row["counts"][key] for row in results)
        self.stdout.write(
            json.dumps(
                {
                    "dry_run": True,
                    "workspace": workspace.slug,
                    "counts": totals,
                    "projects": results,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
