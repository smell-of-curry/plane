# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""A release is assembled from approved review runs. No network calls or publishing."""

from django.db.models import F
from rest_framework import serializers
from rest_framework.exceptions import ValidationError

from .access import Conflict, feature, scoped_reviews
from .connectors import clean
from .models import Build, Check, Record, Release
from .validation import ReleaseInput, evidence, validated

MILESTONES = {
    "merge approved",
    "release approved",
    "deployed",
    "supporter pack",
    "public pack",
    "blog published",
    "announced",
}


def _included(release):
    return Build.objects.select_related("review__issue", "review__project", "screenshot", "approved_by").filter(
        release=release,
        review_id__in=scoped_reviews().values("issue_id"),
        review__project_id=F("release__project_id"),
        approved_at__isnull=False,
    )


def _asset(build):
    image = build.screenshot
    if not image or image.deleted_at or image.is_deleted or image.is_archived or not image.is_uploaded:
        return None
    if (
        image.issue_id != build.review_id
        or image.project_id != build.review.project_id
        or image.workspace_id != build.review.workspace_id
    ):
        return None
    return image.asset_url


def staff_digest(build, rows, title):
    """Copy-paste staff checklist. Keep action, device and result; drop revision hashes."""
    review = build.review
    label = f"{review.project.identifier}-{review.issue.sequence_id}"
    lines = [f"{label} · {clean(title, 100)}"]
    join = clean((build.evidence or {}).get("join") or "")
    if join:
        lines.append(f"Join: {join}")
    for row in rows:
        step = row.spec
        lines.append(
            f"- [{row.status}] {step['platform']} · {clean(step.get('action'), 200)} "
            f"→ {clean(step.get('expected'), 200)}"
        )
    return lines


def release_data(release, can_release=False):
    if not release:
        return None
    included = list(_included(release))
    changes = []
    staff = []
    for build in included:
        rows = list(build.checks.filter(revised_at=None))
        title = feature(build.review.issue)
        staff.extend(staff_digest(build, rows, title))
        changes.append(
            {
                "id": build.id,
                "issue": build.review_id,
                "feature": title,
                "change": build.change,
                "risks": build.risks,
                "screenshot": _asset(build),
                "approved": build.approved_at,
                "prs": [{k: row[k] for k in ("repo", "number", "head", "url")} for row in build.evidence["prs"]],
                "beh": build.evidence["beh"],
                "res": build.evidence["res"],
                "exceptions": sum(row.status == Check.Status.EXCEPTION for row in rows),
                "superseded": bool(build.superseded_at),
            }
        )
    activities = Record.objects.filter(
        action__in=MILESTONES, build__in=included, details__release_id=str(release.pk)
    ).select_related("actor")
    public = [item["change"] for item in changes if item["change"]]
    blog = "\n\n".join([f"# {release.version}", *public])
    discord = "\n\n".join([f"**{release.version}**", *public, release.blog_url]).strip()
    return {
        "id": release.pk,
        "version": release.version,
        "target": release.target,
        "baseline": release.baseline,
        "blog_url": release.blog_url,
        "notes": release.notes if can_release else "",
        "updated_at": release.updated_at,
        "changes": changes,
        "milestones": [
            {
                "action": row.action,
                "at": row.at,
                "by": row.actor.display_name if row.actor else None,
                "detail": row.details.get("detail") if can_release else "",
                "current": row.details.get("version_at") == release.updated_at.isoformat(),
            }
            for row in activities
        ],
        "blog": blog,
        "discord": discord,
        "staff": "\n".join(staff),
        "discord_units": len(discord.encode("utf-16-le")) // 2,
    }


def save_draft(review, build, actor, data):
    if not build.approved_at:
        raise Conflict("A human must approve QA before this build can contribute to a release.")
    values = validated(ReleaseInput, data)
    for key in ("target", "baseline", "notes"):
        values[key] = clean(values[key], len(values[key]))
    screenshot = evidence(review.issue, values.pop("screenshot_id", None), image=True)
    change = values.pop("change")
    risks = values.pop("risks")
    version = values.pop("version")
    version_at = values.pop("version_at", None)
    release, created = Release.objects.select_for_update().get_or_create(
        project=review.project, version=version, defaults=values
    )
    if build.release_id and build.release_id != release.pk:
        raise Conflict("This reviewed build already contributes to another release.")
    if not created:
        if release.updated_at != version_at and (
            version_at or any(getattr(release, k) != v for k, v in values.items())
        ):
            raise Conflict("The release changed. Select its latest draft before adding this review.")
        for key, value in values.items():
            setattr(release, key, value)
        release.save()
    prior = _included(release).filter(review=review).exclude(pk=build.pk).first()
    if prior:
        if not prior.superseded_at or str(prior.id) != data.get("replace_id") or not version_at:
            raise Conflict("Confirm the new QA build before replacing the previous one.")
        Record.objects.create(
            build=prior,
            actor=actor,
            action="release build replaced",
            details={"version": version, "release_id": str(release.pk), "replacement": str(build.pk)},
        )
        prior.release = None
        prior.save(update_fields=["release", "updated_at"])
    build.change = clean(change, 2000)
    build.risks = clean(risks, 2000)
    build.screenshot = screenshot
    build.release = release
    build.save(update_fields=["change", "risks", "screenshot", "release", "updated_at"])
    Record.objects.create(
        build=build,
        action="release draft",
        actor=actor,
        asset=screenshot,
        details={
            "version": version,
            "release_id": str(release.pk),
            "change": build.change,
            "risks": build.risks,
            **values,
        },
    )


def record_milestone(review, build, actor, action, data):
    """Record an operator's attestation. This does not perform the operation."""
    if build.superseded_at:
        raise Conflict("A newer build exists. Confirm the current release version first.")
    if not build.release_id:
        raise Conflict("Save a release draft before recording a milestone.")
    release = Release.objects.select_for_update().get(pk=build.release_id, project=review.project)
    detail = clean(data.get("detail"), 1000)
    if not detail:
        raise ValidationError("Include the target and evidence for this milestone.")
    version_at = release.updated_at.isoformat()
    if serializers.DateTimeField().run_validation(data.get("version_at")) != release.updated_at:
        raise Conflict("The release changed. Review its current contents before confirming.")
    if action == "release approved" and _included(release).filter(superseded_at__isnull=False).exists():
        raise Conflict("A newer build exists. Resolve the version choice before approving.")
    if action == "blog published" and not release.blog_url:
        raise ValidationError("Add the verified public article address first.")
    details = {"detail": detail, "release_id": str(release.pk), "version_at": version_at}
    Record.objects.get_or_create(build=build, actor=actor, action=action, details=details)
