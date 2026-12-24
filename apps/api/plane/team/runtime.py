# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Bounded actions for one organization job. Only trusted results can link a pull request."""

from urllib.parse import urlsplit

from django.db import transaction

from plane.teamqa.connectors import links_for, project_settings
from plane.teamqa.validation import Checklist

from . import agents, inference, repository
from .access import visible_rooms
from .inference import Invalid, compact
from .messages import posted, resolve
from .models import Job, Message, Request, Room
from .reply_facts import check_project_reply, in_scope, status_answer
from .rooms import create_room

MAX_TURNS = 18


class Stale(Exception):
    pass


def permitted(job):
    current = (
        Job.objects.select_related("agent__profile__user", "message__room")
        .filter(id=job.id, status="running", attempts=job.attempts)
        .first()
    )
    if not current or not agents.allowed(current):
        return False
    return current.agent.bot == job.agent.bot and current.agent.space == job.agent.space


def check(job):
    if not permitted(job):
        raise Stale()


def field(data, key, limit=2000):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip() or "\x00" in value or len(value) > limit:
        raise Invalid()
    return value.strip()


def reply_context(job):
    msg = job.message
    room = msg.room
    context = {"kind": room.kind, "conversation": []}
    rows = room.messages.filter(id__lte=msg.id, deleted=False).select_related("author").prefetch_related("files")
    if msg.parent_id:
        from django.db.models import Q

        root = msg.parent_id
        rows = rows.filter(Q(id=root) | Q(parent_id=root))
    for row in reversed(list(rows.order_by("-id")[:16])):
        context["conversation"].append(
            {
                "name": row.author.display_name if row.author else "Former member",
                "text": row.text[: 7500 if row.id == msg.id else 1200],
                "files": [{"name": f.name, "size": f.size} for f in row.files.all()[:8]],
            }
        )
    if room.kind == "direct" and not msg.author.is_bot:
        from .coordination import shared_summary

        summary = shared_summary(
            room.workspace_id,
            job.agent.profile.user_id,
            msg.author_id,
            room.project_id,
            query=msg.text,
            assignments_only=job.agent.role not in ("manager", "asset"),
        )
        if summary:
            # Always preserve assignment and project counts, even on large projects.
            for key in ("updates", "work", "requests", "current_work"):
                while summary.get(key) and len(compact(summary).encode()) > 30000:
                    summary[key].pop()
                    summary["truncated"] = True
            summary["agent_assignments"] = summary.pop("current_work")
            if "work" in summary:
                summary["requester_assignments"] = summary.pop("work")
            if summary["explicit_project"]:
                conversation = context["conversation"]
                context["conversation"] = [
                    row for row in conversation[:-1] if in_scope(row["text"], summary)
                ] + conversation[-1:]
            context["shared_project_summary"] = summary
    return context


@transaction.atomic
def reply(job, output, summary=None):
    text = field(output, "text", 8000)
    room = Room.objects.select_for_update().get(pk=job.message.room_id)
    check(job)
    actor = job.agent.profile.user_id
    if summary:
        from .coordination import _overlap

        # The DM can remain open after the sender loses access to one shared project.
        current = _overlap(room.workspace_id, job.agent, job.message.author_id)
        if not set(summary["projects"]).issubset(map(str, current)):
            raise Stale()
    question = (
        Request.objects.select_for_update().filter(message=job.message, recipient_id=actor, resolved_at=None).first()
    )
    msg, created = Message.objects.get_or_create(
        room=room,
        author_id=actor,
        client_id=job.id,
        defaults={"text": text, "parent_id": job.message.parent_id or job.message.id},
    )
    if created:
        # A bot's response cannot authorize a decision or substitute for a requested file.
        if question and question.kind == "question":
            resolve(question, actor, text)
        posted(msg, depth=job.depth + 1)
    return {"message": msg.id}


def policy(job):
    config = project_settings(job.project_id)
    return {
        key: {"name": name, "allowed_paths": config.get("allowed_paths", {}).get(key, [])}
        for key, name in config.get("repositories", {}).items()
        if name in job.context.get("repositories", [])
    }


def changes(job):
    config = project_settings(job.project_id)
    result = {}
    for pr in job.context.get("prs", []):
        path = urlsplit(pr.get("url", "")).path
        for key, name in config.get("repositories", {}).items():
            if f"/{name}/pulls/" in path and path.rstrip("/").split("/")[-1].isdigit():
                result[(key, int(path.rstrip("/").split("/")[-1]))] = pr["head"]
    return result


def team(job):
    people = {p["id"] for step in job.context.get("steps", []) for p in step.get("owners", [])}
    coworkers = list(
        agents.eligible(job.agent.profile.workspace_id, job.project_id)
        .filter(permissions__contains=["coordinate"])
        .exclude(pk=job.agent_id)
    )
    people.update(str(a.profile.user_id) for a in coworkers)
    return people, [
        {"role": a.role, "name": a.profile.user.display_name, "id": str(a.profile.user_id)} for a in coworkers
    ]


def work_context(job):
    result = job.result
    # Project discussions may be read here. Never include DMs or private groups.
    ws = job.agent.profile.workspace_id
    discussions = Message.objects.filter(
        room__in=visible_rooms(ws, job.agent.profile.user_id).filter(
            project_id=job.project_id, kind__in=["project", "issue"]
        ),
        deleted=False,
    )
    from django.db.models import Q

    linked = discussions.filter(Q(room__issue_id=job.issue_id) | Q(item_id=job.issue_id)).order_by("-id")
    comments = list(reversed([m.text[:700] for m in linked[:8]]))
    payload = {
        "work": job.context,
        "project_discussion": comments,
        "repository_keys": policy(job),
        "turns_remaining": MAX_TURNS - result.get("turn", 0),
        "observations": list(result.get("observations", [])),
        "verified_drafts": result.get("drafts", {}),
        "recent_reads": result.get("recent_reads", []),
        "colleagues": team(job)[1],
    }
    while payload["observations"] and len(compact(payload).encode()) > 84000:
        payload["observations"].pop(0)
    return payload


def report(job, action, data):
    from plane.teamflow.engine import report_work

    if not report_work(job.key[4:], str(job.agent.profile.user_id), action, data):
        if not permitted(job):
            raise Stale()
        raise Invalid()


def event(job):
    return f"{job.id}/{job.result.get('turn', 0)}"


@transaction.atomic
def group(job, decision):
    check(job)
    ids = decision.get("members")
    if not isinstance(ids, list) or not 2 <= len(ids) <= 6 or not all(isinstance(i, str) for i in ids):
        raise Invalid()
    actor = job.agent.profile.user_id
    others = set(ids) - {str(actor)}
    if not others <= team(job)[0] or "coordinate" not in job.agent.permissions:
        raise Invalid()
    if len(others) < 2 or not job.context.get("module_id"):
        raise Invalid()
    ws = job.agent.profile.workspace_id
    marker = "collaboration:" + str(job.id)
    current = Job.objects.select_for_update().get(id=job.id)
    if current.status != "running" or current.attempts != job.attempts:
        raise Stale()
    if Room.objects.filter(workspace_id=ws, identity=marker).exists():
        return {"group": "A joint conversation already exists for this run."}
    room = create_room(
        ws,
        actor,
        {
            "kind": "group",
            "members": sorted(others),
            "project_id": str(job.project_id),
            "name": str(job.context["module_name"])[:140],
        },
    )
    room.identity = marker
    room.save(update_fields=["identity"])
    msg = Message.objects.create(
        room=room,
        client_id=job.id,
        author_id=actor,
        item_id=job.issue_id,
        text=field(decision, "text", 1500),
        mentions=sorted(others),
    )
    posted(msg, depth=2)
    return {"group": room.name, "members": sorted(others)}


def observe(state, item):
    entries = state.get("observations", [])
    if item.get("kind") == "file":
        # File bodies may leave the context window before a change is ready.
        # Keep the revision receipts so an engineer can continue without a read loop.
        record = {key: item.get(key) for key in ("repo", "path", "sha", "ref", "truncated")}
        recent = [r for r in state.get("recent_reads", []) if r != record]
        state["recent_reads"] = (recent + [record])[-12:]
        entries = [
            row for row in entries
            if row.get("kind") != "file" or (row.get("repo"), row.get("path")) != (record["repo"], record["path"])
        ]
    if len(compact(item).encode()) > 54000:
        item = {
            "repo": item.get("repo"),
            "ref": item.get("ref"),
            "notice": "Too large. Read specific files.",
            "paths": [f.get("path") for f in item.get("files", [])],
        }
    entries.append(item)
    while len(entries) > 1 and len(compact(entries).encode()) > 70000:
        # Drop older large bodies first. Small supporting files usually fit alongside the latest read.
        entries.pop(max(range(len(entries) - 1), key=lambda i: len(compact(entries[i]).encode())))
    state["observations"] = entries[-12:]


def restore_drafts(job):
    """After a human handoff, carry over only server-verified open drafts for this same task."""
    if job.agent.role != "engineer" or not job.issue_id or not job.context.get("module_id"):
        return True
    prior = (
        Job.objects.filter(
            agent_id=job.agent_id,
            project_id=job.project_id,
            issue_id=job.issue_id,
            kind="work",
            created_at__lt=job.created_at,
        )
        .order_by("-created_at")
        .values("status", "result")
        .first()
    )
    if not prior or prior["status"] != "completed":
        return True
    outcome = prior["result"]
    if outcome.get("outcome") != "waiting" or outcome.get("module_id") != job.context["module_id"]:
        return True

    config = project_settings(job.project_id)
    allowed = policy(job)
    verified = {}
    for key, draft in outcome.get("drafts", {}).items():
        if key not in allowed:
            return False
        matches = links_for(config, [draft["pr_url"]])
        if len(matches) != 1 or matches[0][0] != key:
            return False
        data = repository.read_repository(job.project_id, {"repo": key, "pr": matches[0][1]}, lambda: permitted(job))
        if data["state"] != "open" or not data["draft"] or data["ref"] != draft["revision"]:
            return False
        verified[key] = draft
    if verified:
        job.result["drafts"] = verified
        job.result["refs"] = {key: [entry["revision"]] for key, entry in verified.items()}
    return True


def work(job, decision):
    """One turn at a time. Return (terminal, durable checkpoint)."""
    action = decision.get("action")
    state = job.result
    check(job)
    if action in ("waiting", "progress", "failed"):
        owners, _ = team(job)
        if any(str(q["recipient_id"]) not in owners for q in decision.get("questions", []) if q.get("recipient_id")):
            raise Invalid()
        if not set(decision.get("blocked_by", [])) <= {s["issue_id"] for s in job.context["steps"]}:
            raise Invalid()
        data = {k: decision[k] for k in ("questions", "blocked_by", "checkpoint") if k in decision}
        data.update(summary=field(decision, "summary"), event_id=event(job))
        report(job, action, data)
        if action == "waiting" and state.get("drafts"):
            return True, {"outcome": action, "module_id": job.context["module_id"], "drafts": state["drafts"]}
        if action != "progress":
            return True, {"outcome": action}
        observe(state, {"status": "progress recorded", "summary": data["summary"]})
    elif action == "group":
        observe(state, group(job, decision))
    elif action == "review" and job.agent.role == "reviewer":
        expected = changes(job)
        if not expected or not all(
            state.get("reviewed", {}).get(f"{key}/{number}") == head for (key, number), head in expected.items()
        ):
            raise Invalid()
        data = {"summary": field(decision, "summary")}
        if decision.get("changes_requested") is True:
            data.update(changes_requested=True, target=decision.get("target", "coding"))
        report(job, "delivered", data)
        return True, {"outcome": "review", "heads": state["reviewed"]}
    elif action in ("read", "draft") and decision.get("repo") in policy(job):
        key = decision["repo"]
        if action == "read":
            pr = decision.get("pr")
            if pr is not None and (key, pr) not in changes(job):
                raise Invalid()
            ref = decision.get("ref")
            if ref and ref not in state.get("refs", {}).get(key, []):
                raise Invalid()
            item = repository.read_repository(job.project_id, decision, lambda: permitted(job))
            if pr:
                if item["ref"] != changes(job)[(key, pr)]:
                    raise Stale()
                if item.get("files"):
                    state.setdefault("reviewed", {})[f"{key}/{pr}"] = item["ref"]
            state.setdefault("refs", {}).setdefault(key, []).append(item["ref"])
            if item.get("kind") == "file" and not item.get("truncated"):
                state.setdefault("blobs", {}).setdefault(key, {})[item["path"]] = item["sha"]
            observe(state, item)
        elif job.agent.role == "engineer":
            if decision.get("base") not in state.get("refs", {}).get(key, []):
                raise Invalid()
            for proposed in decision.get("files", []):
                if proposed.get("sha") and proposed["sha"] != state.get("blobs", {}).get(key, {}).get(
                    proposed.get("path")
                ):
                    raise Invalid()
            draft = repository.create_draft(job.project_id, job.context["module_id"], decision, lambda: permitted(job))
            state.setdefault("drafts", {})[key] = draft
            state.setdefault("refs", {}).setdefault(key, []).append(draft["revision"])
            observe(state, draft)
            check(job)
            if decision.get("more") is not True:
                report(
                    job,
                    "delivered",
                    {
                        "summary": field(decision, "summary"),
                        "pr_urls": [d["pr_url"] for d in state["drafts"].values()],
                        "checkpoint": compact(state["drafts"]),
                    },
                )
                return True, {"outcome": "draft", "drafts": state["drafts"]}
        else:
            raise Invalid()
    else:
        raise Invalid()
    return False, state


def _start_review(job):
    """Supply fresh evidence on every start, including retries after a previously missing diff."""
    allowed = policy(job)
    for key, number in list(changes(job))[:2]:
        if key not in allowed:
            continue
        try:
            work(job, {"action": "read", "repo": key, "pr": number})
        except repository.RepositoryError:
            observe(job.result, {"repo": key, "pr": number, "error": "Could not read this change. Retry the read."})
    data = work_context(job)
    # A large response can be omitted from the bounded model payload. Do not count it as reviewed.
    shown = {
        (row.get("repo"), row.get("pr")) for row in data["observations"]
        if row.get("files") and any(file.get("patch") for file in row["files"])
    }
    for key, number in changes(job):
        if (key, number) not in shown:
            job.result.get("reviewed", {}).pop(f"{key}/{number}", None)
    return data


def perform(job):
    check(job)
    turn = job.result.get("turn", 0)
    if turn >= MAX_TURNS:
        raise Invalid()
    if job.kind in ("linked_review", "preparation"):
        from . import linked_reviews, preparation

        worker = linked_reviews if job.kind == "linked_review" else preparation
        return worker.perform(job)
    if job.kind == "work":
        if turn == 0:
            report(job, "started", {})
            if not restore_drafts(job):
                report(
                    job,
                    "failed",
                    {"summary": "Review the previous draft. Its revision or scope changed."},
                )
                return True, {"outcome": "failed"}
        data = _start_review(job) if turn == 0 and job.agent.role == "reviewer" else work_context(job)
    elif job.kind == "reply":
        data = reply_context(job)
    elif job.kind == "qa":
        data = job.context
    else:
        raise Invalid()
    check(job)
    if job.kind == "reply":
        summary = data.get("shared_project_summary")
        status = status_answer(job.message.text, summary)
        if status:
            return True, reply(job, {"text": status}, summary)
        answer = inference.decide(job, data, turn)
        check(job)
        return True, reply(job, check_project_reply(answer, summary), summary)
    answer = inference.decide(job, data, turn)
    check(job)
    if job.kind == "qa":
        review = Checklist(data=answer)
        if not review.is_valid() or (not review.validated_data["checks"] and not data.get("previous_checks")):
            raise Invalid()
        return True, review.validated_data
    try:
        return work(job, answer)
    except repository.RepositoryError as exc:
        check(job)
        # No headers or remote bodies are included in this error type.
        observe(job.result, {"error": str(exc)[:250], "repo": answer.get("repo")})
        return False, job.result
