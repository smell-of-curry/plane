# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Signals only enqueue committed IDs. Authorization happens inside the worker."""

from django.db.models.signals import post_save
from django.dispatch import receiver

from plane.db.models import (
    FileAsset,
    Issue,
    IssueAssignee,
    IssueLink,
    IssueRelation,
    Module,
    ModuleIssue,
    ProjectMember,
    WorkspaceMember,
)
from plane.team.models import Agent

from .tasks import wake_agent, wake_issue, wake_issues, wake_module


@receiver(post_save, sender=Issue)
@receiver(post_save, sender=Module)
def on_card_or_module(sender, instance, created, update_fields, raw, **kwargs):
    if raw or created or (update_fields and set(update_fields) <= {"updated_at", "updated_by"}):
        return
    if sender is Module:
        wake_module(instance.id)
    else:
        wake_issue(instance.id)


@receiver(post_save, sender=IssueRelation)
@receiver(post_save, sender=IssueAssignee)
@receiver(post_save, sender=ModuleIssue)
@receiver(post_save, sender=IssueLink)
@receiver(post_save, sender=FileAsset)
def on_issue_detail(sender, instance, raw, **kwargs):
    if raw or not instance.issue_id:
        return
    if sender is IssueRelation:
        wake_issues([instance.issue_id, instance.related_issue_id])
    else:
        wake_issue(instance.issue_id)


@receiver(post_save, sender=Agent)
@receiver(post_save, sender=ProjectMember)
@receiver(post_save, sender=WorkspaceMember)
def on_access(sender, instance, raw, created, **kwargs):
    if raw or created:
        return
    if sender is Agent:
        wake_agent(instance.profile.user_id)
    elif instance.member_id:
        wake_agent(instance.member_id, getattr(instance, "project_id", None))
