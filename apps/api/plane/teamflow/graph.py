# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Native issue relationships, serialized per workspace for cycle detection."""

from collections import defaultdict

from django.db import connection, transaction
from django.db.models import Q
from rest_framework.exceptions import ValidationError

from plane.db.models import IssueRelation
from plane.utils.uuid import convert_uuid_to_integer

from .models import FlowStep, StepStatus


def lock_graph(workspace_id):
    # The same lock covers A -> B and B -> A even when projects differ.
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_advisory_xact_lock(%s)", [convert_uuid_to_integer(workspace_id)])


def validate_edges(existing, proposed):
    """Reject only cycles reached by a new edge. Old unrelated data is untouched."""
    graph = defaultdict(set)
    for source, target in existing:
        graph[str(source)].add(str(target))
    for source, target in proposed:
        source, target = str(source), str(target)
        if target in graph[source]:
            continue
        stack = [target]
        seen = set()
        while stack:
            node = stack.pop()
            if node == source:
                raise ValidationError({"detail": "This dependency would form a cycle."})
            if node not in seen:
                stack.extend(graph[node])
                seen.add(node)
        graph[source].add(target)


def dependencies_for(workspace_id):
    """A declared plan must not wait on the very agent it authorizes."""
    from .templates import PLAN_KEYS

    yield from (
        IssueRelation.objects.filter(workspace_id=workspace_id, relation_type="blocked_by")
        .order_by()
        .values_list("issue_id", "related_issue_id")
    )
    rows = FlowStep.objects.filter(
        module__workspace_id=workspace_id,
        module__deleted_at__isnull=True,
        module__archived_at__isnull=True,
        issue__workspace_id=workspace_id,
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
    ).exclude(status__in=[StepStatus.MANUAL, StepStatus.CANCELLED])
    plans = dict(rows.filter(key__in=PLAN_KEYS).values_list("module_id", "issue_id"))
    for mid, item_id in rows.exclude(role="").values_list("module_id", "issue_id"):
        if mid in plans:
            yield item_id, plans[mid]


@transaction.atomic
def add_relations(rows, *, batch_size=10, ignore_conflicts=True):
    if not rows:
        return []
    workspace_id = rows[0].workspace_id
    if any(row.workspace_id != workspace_id or str(row.issue_id) == str(row.related_issue_id) for row in rows):
        raise ValidationError({"detail": "Choose a different work item in the same workspace."})

    lock_graph(workspace_id)
    edges = [(r.issue_id, r.related_issue_id) for r in rows if r.relation_type == "blocked_by"]
    if edges:
        validate_edges(dependencies_for(workspace_id), edges)

    created = IssueRelation.objects.bulk_create(rows, batch_size=batch_size, ignore_conflicts=ignore_conflicts)
    from .tasks import wake_issues

    wake_issues({r.issue_id for r in rows} | {r.related_issue_id for r in rows})
    return created


def meaningful_links(step):
    sibling_ids = FlowStep.objects.filter(module_id=step.module_id).values("issue_id")
    return IssueRelation.objects.filter(
        Q(issue_id=step.issue_id, related_issue_id__in=sibling_ids, relation_type__in=["blocked_by", "relates_to"])
        | Q(related_issue_id=step.issue_id, issue_id__in=sibling_ids, relation_type="relates_to"),
        workspace_id=step.module.workspace_id,
    )


@transaction.atomic
def remove_relation(row):
    lock_graph(row.workspace_id)
    if row.relation_type in ("blocked_by", "relates_to"):
        for step in FlowStep.objects.select_related("module").filter(
            issue_id__in=[row.issue_id, row.related_issue_id],
            module__deleted_at__isnull=True,
            independent=False,
        ):
            links = meaningful_links(step)
            if links.filter(pk=row.pk).exists() and not links.exclude(pk=row.pk).exists():
                raise ValidationError({"detail": "Add a replacement handoff or mark this step independent first."})
    row.delete()
    from .tasks import wake_issues

    wake_issues([row.issue_id, row.related_issue_id])
