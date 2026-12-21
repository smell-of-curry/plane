# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Build a bounded job context, rechecking policy against current source rows."""

from collections import defaultdict
from dataclasses import dataclass
from itertools import chain

from django.utils import timezone

from plane.db.models import (
    FileAsset,
    IssueAssignee,
    IssueRelation,
    ModuleIssue,
    StateGroup,
)
from plane.db.models.module import ModuleStatus

from .access import active_members
from .brief import brief_data, digest
from .graph import meaningful_links
from .models import Application, Brief, FlowStep, RunPhase, StepStatus
from .templates import PLAN_KEYS, project_repositories


class Hold(Exception):
    def __init__(self, reason, *, manual=False, clarify=False):
        self.reason = reason
        self.manual = manual
        self.clarify = clarify
        super().__init__(reason)


@dataclass
class Context:
    payload: dict
    fingerprint: str
    plan_version: str
    heads: list


def identifier(issue):
    return f"{issue.project.identifier}-{issue.sequence_id}"


def in_scope(step):
    issue, module = step.issue, step.module
    return (
        not issue.deleted_at
        and not issue.archived_at
        and not issue.is_draft
        and not module.deleted_at
        and not module.archived_at
        and not issue.project.deleted_at
        and not issue.project.archived_at
        and not issue.workspace.deleted_at
        and issue.project_id == module.project_id
        and issue.workspace_id == module.workspace_id
        and issue.project.workspace_id == issue.workspace_id
        and issue.state_id
        and not issue.state.deleted_at
        and issue.state.project_id == issue.project_id
        and issue.state.group != StateGroup.TRIAGE
        and ModuleIssue.objects.filter(
            issue=issue, module=module, workspace_id=issue.workspace_id, project_id=issue.project_id
        ).exists()
    )


def has_owner(step):
    return bool(step.agent_id) and list(
        IssueAssignee.objects.filter(issue_id=step.issue_id).values_list("assignee_id", flat=True)
    ) == [step.agent_id]


def active_agent(step):
    from plane.team.agents import agent_for

    issue = step.issue
    user = agent_for(str(issue.workspace_id), str(issue.project_id), step.role)
    return (
        user
        and user.is_bot
        and user.id == step.agent_id
        and active_members(issue.project).filter(member_id=step.agent_id).exists()
    )


def dependencies(issue):
    """No titles or identifiers escape from another project."""
    rows = IssueRelation.objects.filter(
        issue=issue, workspace_id=issue.workspace_id, relation_type="blocked_by"
    ).select_related("related_issue__state", "related_issue__project")
    blockers, edges = [], []
    for row in rows:
        target = row.related_issue
        name = "A prerequisite outside this project needs review."
        if target.workspace_id == issue.workspace_id and target.project_id == issue.project_id:
            if (
                not target.deleted_at
                and not target.archived_at
                and not target.is_draft
                and target.state_id
                and target.state.group != StateGroup.TRIAGE
            ):
                name = f"{identifier(target)} · {target.name}"
                if (
                    target.state_id
                    and not target.state.deleted_at
                    and target.state.project_id == issue.project_id
                    and target.state.group == StateGroup.COMPLETED
                ):
                    edges.append(str(target.id))
                    continue
            else:
                name = "A prerequisite was removed or archived."
        blockers.append(name)
    return blockers, sorted(edges)


def pending_questions(step):
    """Show the owner and kind, never the private conversation or answer."""
    handoffs = list(step.handoffs.filter(resolved_at__isnull=True, blocking=True))
    if not handoffs:
        return []
    people = dict(
        active_members(step.issue.project)
        .filter(member_id__in=[item.recipient_id for item in handoffs])
        .values_list("member_id", "member__display_name")
    )
    labels = {"decision": "Decision", "asset": "Asset", "question": "Answer"}
    return [
        f"{labels.get(item.kind, 'Answer')} from {people.get(item.recipient_id) or 'a former member — reassign'}"
        for item in handoffs
    ]


def responses(step):
    """Do not copy replies into project activity, checkpoints or event logs."""
    from plane.team.agents import request_answer

    answers = []
    missing = False
    # An older open request must remain resolvable after newer conversations.
    unresolved = list(step.handoffs.filter(resolved_at__isnull=True).order_by("-created_at"))
    recent = list(step.handoffs.filter(resolved_at__isnull=False).order_by("-resolved_at")[:12])
    for handoff in chain(unresolved, recent):
        answer = request_answer(str(handoff.request_id), str(step.agent_id))
        if answer is None:
            if handoff.blocking and handoff.resolved_at is None:
                missing = True
            continue
        if not handoff.resolved_at:
            handoff.resolved_at = timezone.now()
            handoff.save(update_fields=["resolved_at"])
        answers.append(
            {
                "request_id": str(handoff.request_id),
                "kind": handoff.kind,
                "answer": str(answer)[:1200],
            }
        )
    if missing or pending_questions(step):
        raise Hold("Waiting for a requested answer.")
    return answers[:12]


def _cards(step):
    """Only registered cards still attached to this same module are in scope."""
    issue = step.issue
    cards = list(
        FlowStep.objects.filter(
            module_id=step.module_id,
            issue__project_id=issue.project_id,
            issue__workspace_id=issue.workspace_id,
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
            issue__state__project_id=issue.project_id,
            issue__state__deleted_at__isnull=True,
            issue__issue_module__module_id=step.module_id,
            issue__issue_module__deleted_at__isnull=True,
        )
        .exclude(issue__state__group=StateGroup.TRIAGE)
        .select_related("issue__state", "issue__project")
        .order_by("issue__sequence_id")
    )
    if len(cards) != FlowStep.objects.filter(module_id=step.module_id).count():
        raise Hold("A template step moved or was removed. Review the handoff.")
    ids = [card.issue_id for card in cards]
    owners = defaultdict(list)
    for item_id, owner_id, name in IssueAssignee.objects.filter(
        issue_id__in=ids,
        assignee_id__in=active_members(issue.project).values("member_id"),
    ).values_list("issue_id", "assignee_id", "assignee__display_name"):
        owners[item_id].append({"id": str(owner_id), "name": name})
    attachments = defaultdict(list)
    for asset in (
        FileAsset.objects.filter(
            issue_id__in=ids,
            project_id=issue.project_id,
            workspace_id=issue.workspace_id,
            entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
            is_deleted=False,
            is_archived=False,
            is_uploaded=True,
        )
        .only("id", "issue_id", "attributes", "size")
        .order_by("-created_at", "id")[:50]
    ):
        attrs = asset.attributes if isinstance(asset.attributes, dict) else {}
        attachments[asset.issue_id].append(
            {"id": str(asset.id), "name": str(attrs.get("name", ""))[:180], "size": asset.size}
        )
    details = [
        {
            "key": card.key,
            "issue_id": str(card.issue_id),
            "title": card.issue.name,
            "description": (card.issue.description_stripped or "")[:600],
            "identifier": identifier(card.issue),
            "owners": owners[card.issue_id],
            "state": card.issue.state.name,
            "files": attachments[card.issue_id],
        }
        for card in cards
    ]
    return cards, details


def _approval(step, plan, brief, item_brief, requires_approval):
    """A changed agreement cannot be treated as the plan that a lead completed."""
    stamp = int(plan.completed_at.timestamp() * 1_000_000) if requires_approval and plan.completed_at else 0
    signature = digest(
        [
            brief,
            item_brief,
            step.module.description,
            step.issue.name,
            step.issue.description_stripped,
            plan.description_stripped,
        ]
    )[:40]
    version = f"{stamp}.{signature}"
    if step.plan_version and requires_approval:
        old_stamp, _, old_signature = step.plan_version.partition(".")
        if old_signature != signature and old_stamp == str(stamp):
            raise Hold(f"The agreement changed. Reopen and complete {plan.name} to confirm it.")
    return version


def snapshot(step, run=None, *, include_answers=False):
    """Called while holding the issue and stage locks. Only local reads here."""
    issue, module = step.issue, step.module
    if (
        not step.role
        or not step.agent_id
        or step.status in (StepStatus.MANUAL, StepStatus.PAUSED, StepStatus.CANCELLED, StepStatus.FAILED)
    ):
        raise Hold("Automatic work is stopped.", manual=True)
    if not in_scope(step):
        raise Hold("The module or work item is unavailable.")
    if not has_owner(step):
        raise Hold("The assignment changed. The current owner is in control.", manual=True)
    if module.status != ModuleStatus.IN_PROGRESS:
        raise Hold("Module paused." if module.status == ModuleStatus.PAUSED else "Waiting for an active module.")
    if not active_agent(step):
        raise Hold("Check agent permissions and availability.")
    if run and (run.phase == RunPhase.STOPPING or step.agent_id != run.agent_id):
        raise Hold("The previous run is stopping.")

    reviewing_new_head = step.role == "reviewer" and bool(step.delivered_heads)
    running = run and run.phase == RunPhase.RUNNING
    if running and issue.state.group != StateGroup.STARTED:
        raise Hold("The card was moved by a teammate.", manual=True)
    if not running and issue.state.group != StateGroup.UNSTARTED:
        if not (reviewing_new_head and issue.state.group == StateGroup.STARTED):
            raise Hold("Waiting for Todo.")
    if not step.independent and not meaningful_links(step).exists():
        raise Hold("Restore a handoff or mark this step independent.")
    blockers, edges = dependencies(issue)
    if blockers:
        raise Hold("Waiting on prerequisites.")

    application = Application.objects.filter(module=module, project=issue.project).first()
    if not application:
        raise Hold("Missing template registration.")
    repositories = application.repositories
    current = project_repositories(issue.project_id)
    if not repositories or not set(repositories).issubset(current.values()):
        raise Hold("The project's repository scope needs review.")
    if step.key == "res-integration" and current.get("res") not in repositories:
        raise Hold("Resource integration needs the resource pack repository.")

    cards, details = _cards(step)
    explicit_plan = next((card.issue for card in cards if card.key in PLAN_KEYS), None)
    # With no planning step the first card carries the shared brief, but it
    # does not serialize otherwise independent work.
    plan = explicit_plan or cards[0].issue
    if explicit_plan and plan.state.group != StateGroup.COMPLETED:
        raise Hold(f"Waiting for {plan.name}.")
    briefs = {
        entry.issue_id: brief_data(entry)
        for entry in Brief.objects.filter(
            issue_id__in=[issue.id, plan.id], project_id=issue.project_id, workspace_id=issue.workspace_id
        )
    }
    brief = briefs.get(plan.id, brief_data(None))
    item_brief = briefs.get(issue.id, brief_data(None))
    if not brief["outcome"].strip() or not brief["acceptance"].strip():
        raise Hold(f"Add the outcome and acceptance checks to {plan.name}.", clarify=True)
    plan_version = _approval(step, plan, brief, item_brief, explicit_plan is not None)
    answers = responses(step) if include_answers else []
    if not include_answers and step.handoffs.filter(blocking=True, resolved_at__isnull=True).exists():
        raise Hold("Waiting for a requested answer.")
    review = next((card for card in cards if card.key == "review"), None)
    prs = []
    if review:
        from plane.teamqa.service import review_context

        prs = review_context(review.issue_id)
    heads = sorted(f"{pr['url']}@{pr['head']}" for pr in prs if pr.get("head") and pr.get("url"))
    if step.role == "reviewer":
        if not heads:
            raise Hold("Waiting for linked pull request evidence.")
        if step.delivered_heads == heads:
            raise Hold("This revision has already been reviewed.")

    job = {
        "workspace_id": str(issue.workspace_id),
        "project_id": str(issue.project_id),
        "issue_id": str(issue.id),
        "identifier": identifier(issue),
        "module_id": str(module.id),
        "module_name": module.name,
        "key": step.key,
        "role": step.role,
        "title": issue.name,
        "description": (issue.description_stripped or "")[:4000],
        "brief": brief,
        "issue_brief": item_brief,
        "steps": details,
        "repositories": repositories,
        "qa": application.qa,
        "prs": prs,
        "checkpoint": step.checkpoint,
        "last_update": step.summary,
        "answers": answers,
    }
    # Status changes, new answers to non-blocking questions and CI progress
    # must not restart a job. Requirements, linked files and reviewed heads do.
    files = [row["files"] for row in details]
    owners = [sorted(owner["id"] for owner in row["owners"]) for row in details]
    fingerprint = digest(
        [
            step.role,
            step.agent_id,
            module.id,
            issue.id,
            plan_version,
            edges,
            repositories,
            files,
            owners,
            heads if step.role == "reviewer" else [],
        ]
    )
    if run and run.input_hash != fingerprint:
        raise Hold("The work changed. Rechecking the latest version.")
    return Context(job, fingerprint, plan_version, heads)
