# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import re
from pathlib import PurePath
from uuid import uuid4

from django.conf import settings
from django.db import transaction
from django.http import StreamingHttpResponse
from django.shortcuts import get_object_or_404
from django.utils.html import format_html
from django.utils.http import content_disposition_header
from django.utils.timezone import now
from rest_framework.exceptions import PermissionDenied, NotFound
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from plane.db.models import Issue, IssueActivity, Project
from plane.db.models.project import ROLE
from plane.settings.storage import S3Storage
from .access import TeamView, audience, item, project_ids, refresh, uid, visible_rooms
from .models import Alert, Audit, File, Job, Message, Participant, Request
from .rooms import ids, invalid, one, request_data, scope, string


def lookup_item(workspace, allowed, value):
    """Support the short identifiers from Plane as well as its UUIDs and browse links."""
    source = Issue.issue_objects.filter(workspace_id=workspace, project_id__in=allowed)
    value = str(value).strip().split("?")[0].split("#")[0].rstrip("/").split("/")[-1]
    match = re.fullmatch(r"([a-zA-Z0-9_]{1,32})-([1-9][0-9]{0,8})", value)
    if match:
        return get_object_or_404(source, project__identifier__iexact=match[1], sequence_id=int(match[2]))
    return get_object_or_404(source, pk=uid(value))


class SendRate(UserRateThrottle):
    rate = "90/min"
    scope = "team-send"


def files_for(message, slug):
    return [
        {
            "id": f.id,
            "name": f.name,
            "type": f.type,
            "size": f.size,
            "url": f"/api/workspaces/{slug}/team/files/{f.id}/",
        }
        for f in message.files.all()
    ]


def message_data(message, slug, allowed):
    deleted = message.deleted
    question = getattr(message, "request", None)
    linked = message.item
    can_read = (
        linked
        and linked.project_id in allowed
        and not linked.deleted_at
        and not linked.is_draft
        and not linked.archived_at
        and linked.state
        and linked.state.group != "triage"
    )
    return {
        "id": message.pk,
        "room_id": message.room_id,
        "author_id": message.author_id,
        "created_at": message.created_at,
        "edited_at": message.edited_at,
        "deleted": deleted,
        "text": "" if deleted else message.text,
        "parent_id": message.parent_id,
        "mentions": [] if deleted else message.mentions,
        "reactions": {} if deleted else message.reactions,
        "files": [] if deleted else files_for(message, slug),
        "item": item(linked) if not deleted and can_read else None,
        "request": request_data(question, allowed) if question and not deleted and not question.resolved_at else None,
    }


def number(value):
    try:
        n = int(value)
        if n > 0 and n < 2**63:
            return n
    except (TypeError, ValueError):
        pass
    invalid("Invalid message number.")


def media_type(upload):
    header = upload.read(16)
    upload.seek(0)
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    if header[4:8] == b"ftyp" and header[8:12] in (b"isom", b"mp41", b"mp42", b"avc1", b"iso2", b"qt  "):
        return "video/mp4" if header[8:12] != b"qt  " else "video/quicktime"
    if header.startswith(b"\x1a\x45\xdf\xa3") and upload.content_type == "video/webm":
        return "video/webm"
    if upload.content_type == "text/plain" and upload.name.lower().endswith(".txt") and b"\0" not in header:
        return "text/plain"
    return "application/octet-stream"


def save_files(message, uploads):
    if not uploads:
        return
    if len(uploads) > 8 or sum(f.size for f in uploads) > settings.FILE_SIZE_LIMIT:
        invalid("Upload up to eight files within the instance size limit.")
    storage = S3Storage()
    for upload in uploads:
        name = PurePath(upload.name).name[:255]
        if not name or not upload.size or not name.isprintable():
            invalid("Choose a nonempty file with a valid name.")
        key = f"team/{message.room.workspace_id}/{uuid4()}"
        mime = media_type(upload)
        storage.s3_client.put_object(
            Bucket=settings.AWS_STORAGE_BUCKET_NAME, Key=key, Body=upload.file, ContentType="application/octet-stream"
        )
        File.objects.create(message=message, object_key=key, name=name, type=mime, size=upload.size)


class FileView(TeamView):
    def get(self, request, slug, file_id):
        rooms = visible_rooms(self.workspace.id, request.user.id)
        file = get_object_or_404(File, pk=file_id, message__room__in=rooms, message__deleted=False)
        options = {"Bucket": settings.AWS_STORAGE_BUCKET_NAME, "Key": file.object_key}
        byte_range = request.headers.get("Range")
        if byte_range:
            if not re.fullmatch(r"bytes=(?:\d+-\d*|-\d+)", byte_range):
                return Response(status=416)
            options["Range"] = byte_range
        storage = S3Storage()
        from botocore.exceptions import ClientError

        try:
            obj = storage.s3_client.get_object(**options)
        except ClientError as exc:
            if exc.response["Error"]["Code"] == "InvalidRange":
                return Response(status=416)
            raise NotFound("File unavailable.")
        body = obj["Body"]

        def chunks():
            try:
                while chunk := body.read(65536):
                    yield chunk
            finally:
                body.close()

        response = StreamingHttpResponse(chunks(), content_type=file.type, status=206 if byte_range else 200)
        response["Content-Disposition"] = content_disposition_header(file.type == "application/octet-stream", file.name)
        response["X-Content-Type-Options"] = "nosniff"
        response["Content-Security-Policy"] = "default-src 'none'; sandbox"
        response["Accept-Ranges"] = "bytes"
        response["Content-Length"] = obj.get("ContentLength", file.size)
        if "ContentRange" in obj:
            response["Content-Range"] = obj["ContentRange"]
        return response


def resolve(question, actor, answer):
    if question.recipient_id != actor:
        raise PermissionDenied()
    if question.resolved_at:
        return
    question.answer = answer
    question.resolved_at = now()
    question.save(update_fields=["answer", "resolved_at"])
    Alert.objects.filter(message=question.message, recipient_id=actor, read_at=None).update(read_at=now())
    from .tasks import resume

    transaction.on_commit(lambda: resume.delay(str(question.id)), robust=True)


def posted(message, *, depth=0, silent=False, chat_only=False):
    """Run inside the same transaction as message creation."""
    room = message.room
    ws = room.workspace_id
    room.updated_at = message.created_at
    room.save(update_fields=["updated_at"])
    Participant.objects.filter(room=room, user_id=message.author_id).update(typing_until=None)
    users = audience(room)
    if chat_only:
        refresh(ws, users, signal="team:chat")
    else:
        refresh(ws, users)
    if silent:
        return
    from .delivery import notify
    from .agents import enqueue_replies
    from plane.db.models import User

    question = getattr(message, "request", None)
    targets = set(map(uid, message.mentions))
    if room.kind == "direct":
        targets |= users
    if question:
        targets.add(question.recipient_id)
    targets = (targets & users) - {message.author_id}
    agents = set(User.objects.filter(pk__in=targets, is_bot=True).values_list("pk", flat=True))
    for who in targets - agents:
        kind = (
            question.kind
            if question and who == question.recipient_id
            else ("direct" if room.kind == "direct" else "mention")
        )
        linked_issue = question.issue_id if question and question.recipient_id == who else room.issue_id
        # The audience already receives an invalidation after this transaction.
        # A second general refresh here would undo the chat-only fast path.
        notify(
            ws, room.project_id, who, kind, "", linked_issue, f"message:{message.id}",
            message=message, refresh_recipient=False,
        )
    if agents and depth < 3:
        enqueue_replies(message, agents, depth)


class MessagesView(TeamView):
    def get_throttles(self):
        return [SendRate()] if self.request.method == "POST" else super().get_throttles()

    def get(self, request, slug, room_id):
        ws, user, data = self.workspace.id, request.user.id, request.query_params
        room = scope(ws, user, room_id)
        query = room.messages.select_related("request__issue", "item__state", "item__project").prefetch_related("files")
        if data.get("q"):
            query = query.filter(deleted=False, text__icontains=string(data, "q", 200, True))
        if data.get("before"):
            query = query.filter(id__lt=number(data["before"]))
        if data.get("around"):
            anchor = number(data["around"])
            following = list(query.filter(id__gt=anchor).order_by("id")[:24])
            rows = list(query.filter(id__lte=anchor).order_by("-id")[: 51 - len(following)])
        else:
            following = []
            rows = list(query.order_by("-id")[:51])
        allowed = project_ids(ws, user)
        messages = list(reversed(rows[: 50 - len(following)])) + following
        result = {
            "room": one(room, user),
            "messages": [message_data(m, slug, allowed) for m in messages],
            "more": len(rows) + len(following) > 50,
            # Clients keep earlier pages without refetching them, so name recent removals to redact there.
            # Bound the incremental list. Reloading always uses the current message state.
            "removed": list(
                room.messages.filter(deleted=True).order_by("-edited_at").values_list("id", flat=True)[:200]
            ),
        }
        if room.kind == "issue":
            linked = Message.objects.filter(
                item_id=room.issue_id,
                deleted=False,
                room__in=visible_rooms(ws, user).filter(kind="project", project_id=room.project_id),
            ).order_by("-id")
            result["links"] = [{"room_id": m.room_id, "message_id": m.id, "text": m.text[:250]} for m in linked[:20]]
        return Response(result)

    @transaction.atomic
    def post(self, request, slug, room_id):
        ws, user, data = self.workspace.id, request.user.id, request.data
        room = scope(ws, user, room_id, True)
        client_id = uid(data.get("client_id"))
        allowed = project_ids(ws, user)
        existing = Message.objects.filter(room=room, author_id=user, client_id=client_id).first()
        if existing:
            return Response(message_data(existing, slug, allowed))
        members = audience(room)
        if room.kind == "direct" and len(members) != 2:
            raise PermissionDenied("This person is no longer available.")
        text = string(data, "text", 16000)
        uploads = request.FILES.getlist("files")
        if not text and not uploads:
            invalid("Add a message or attachment.")
        mentions = ids(data, "mentions", 25)
        if not mentions <= members:
            invalid("Only mention people in this conversation.")
        parent = None
        if data.get("parent_id"):
            parent = get_object_or_404(room.messages, pk=number(data["parent_id"]), deleted=False)
        msg = Message.objects.create(
            room=room,
            author_id=user,
            client_id=client_id,
            text=text,
            mentions=sorted(map(str, mentions)),
            parent=parent,
        )
        issue = None
        if data.get("issue_id"):
            issue = lookup_item(ws, allowed, data["issue_id"])
            if room.project_id and issue.project_id != room.project_id:
                invalid("Choose an item from this project.")
            msg.item = issue
            msg.save(update_fields=["item"])
        if data.get("request"):
            kind = data["request"]
            who = uid(data.get("recipient_id"))
            if kind not in ("question", "asset", "review", "decision") or who not in members - {user} or not text:
                invalid("Choose a recipient and include a question.")
            if issue and issue.project_id not in project_ids(ws, who):
                raise PermissionDenied()
            Request.objects.create(message=msg, kind=kind, recipient_id=who, issue=issue or room.issue)
        save_files(msg, uploads)
        if uploads and parent:
            question = Request.objects.filter(message=parent, kind="asset", recipient_id=user, resolved_at=None).first()
            if question:
                resolve(question, user, text or "Asset attached to the reply.")
        # Private chat is excluded from the work board and project feed.
        # Requests, linked work and thread replies can have wider side effects.
        chat_only = room.kind in ("direct", "group") and not (parent or issue or data.get("request"))
        posted(msg, chat_only=chat_only)
        return Response(message_data(msg, slug, allowed), status=201)


class MessageView(TeamView):
    throttle_classes = [SendRate]

    @transaction.atomic
    def post(self, request, slug, message_id):
        ws, user, data = self.workspace.id, request.user.id, request.data
        message = get_object_or_404(Message, pk=number(message_id), room__in=visible_rooms(ws, user))
        room = scope(ws, user, message.room_id, True)
        message = get_object_or_404(Message.objects.select_for_update(), pk=message.pk, deleted=False)
        allowed = project_ids(ws, user)
        if "reaction" in data:
            symbol = string(data, "reaction", 12, True)
            existing = set(message.reactions.get(symbol, []))
            existing ^= {str(user)}
            if existing:
                message.reactions[symbol] = sorted(existing)
            else:
                message.reactions.pop(symbol, None)
            if len(message.reactions) > 40:
                invalid("Reaction limit reached.")
        elif data.get("resolve") is True:
            question = get_object_or_404(Request, message=message)
            if not question.resolved_at:
                if question.kind == "asset":
                    invalid("Reply in the thread with the requested file to complete an asset request.")
                answer = string(data, "answer", 8000, True)
                resolve(question, user, answer)
                reply = Message.objects.create(room=room, author_id=user, parent=message, text=answer)
                posted(reply, silent=bool(question.issue_id and message.author.is_bot))
            elif question.recipient_id != user:
                raise PermissionDenied()
        elif "title" in data or "issue_id" in data:
            if message.item_id:
                return Response(message_data(message, slug, allowed))
            if "title" in data:
                project = get_object_or_404(Project, pk=uid(data.get("project_id")), workspace_id=ws, id__in=allowed)
                title = string(data, "title", 255, True)
                summary = string(data, "summary", 8000, True)
                linked = Issue(
                    project=project,
                    workspace_id=ws,
                    name=title,
                    description_html=str(format_html("<p>{}</p>", summary)),
                )
                linked.save(created_by_id=user)
                IssueActivity.objects.create(
                    issue=linked,
                    project=project,
                    workspace_id=ws,
                    actor_id=user,
                    verb="created",
                    comment="created the work item",
                )
            else:
                linked = lookup_item(ws, allowed, data["issue_id"])
            if room.project_id and linked.project_id != room.project_id:
                invalid("Choose an item from this project.")
            message.item = linked
        elif "text" in data or data.get("delete") is True:
            deleting = data.get("delete") is True
            # Room access was checked above, so an administrator cannot reach conversations they are not in.
            moderator = self.membership.role == ROLE.ADMIN.value and not request.user.is_bot
            if message.author_id != user and not (deleting and moderator):
                raise PermissionDenied()
            if Request.objects.filter(message=message, resolved_at=None).exists():
                invalid("Resolve the request before editing or deleting it.")
            message.deleted = deleting
            message.text = "" if message.deleted else string(data, "text", 16000, True)
            message.edited_at = now()
            if message.deleted:
                Alert.objects.filter(message=message, read_at=None).update(read_at=now())
            Job.objects.filter(message=message, status="pending").update(status="cancelled")
        else:
            invalid("Choose a message action.")
        message.save()
        detail = {"fields": sorted(set(data) & {"delete", "text", "reaction", "resolve", "title", "issue_id"})}
        if message.deleted and message.author_id != user:
            detail["author"] = str(message.author_id) if message.author_id else None
        Audit.objects.create(workspace_id=ws, actor_id=user, target=message.pk, action="message", detail=detail)
        refresh(ws, audience(room))
        return Response(message_data(message, slug, allowed))
