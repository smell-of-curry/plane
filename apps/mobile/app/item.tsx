/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { request } from "../lib/api";
import type { Issue, IssueFile, Module, PendingFile, Project, Review, State } from "../lib/contracts";
import { itemRoot, projectRoot, teamRoot } from "../lib/deployment";
import { cyclePath, cyclesRoute, issueCycleId, type Cycle } from "../lib/cycles";
import { ItemLinks } from "../lib/item-links";
import { Editor } from "../lib/editor";
import { Attachment, attachments, FileDraft, PickFile, upload } from "../lib/files";
import { Workflow } from "../lib/flow";
import { description, isId, itemTitle, plainText, relativeDate } from "../lib/logic";
import { useConversation } from "../lib/overview";
import { useAction, useRead, useSession } from "../lib/session";
import { Body, Button, Caption, Card, Empty, Field, IconButton, Load, Row, Screen, Section, ui } from "../lib/ui";

type Comment = { id: string; actor: string; created_at: string; comment_html: string };
export default function Detail() {
  const { project, issue } = useLocalSearchParams<{ project: string; issue: string }>();
  const { team } = useSession();
  const info = team.projects.find((p) => p.id === project);
  if (!info || !isId(issue)) return <Empty title="Work item unavailable" />;
  return <Item key={issue} project={info} issue={issue} />;
}
function Item({ project, issue }: { project: Project; issue: string }) {
  const { team, refresh, offline } = useSession(),
    router = useRouter(),
    chat = useConversation();
  const prefix = projectRoot(project.id),
    base = itemRoot(project.id, issue),
    files = attachments(project.id, issue);
  const { data, error } = useRead<Issue>(base);
  const currentCycle = issueCycleId(data);
  const cycle = useRead<Cycle>(cyclePath(prefix, currentCycle), !!currentCycle);
  const states = useRead<State[]>(prefix + "states/");
  const modules = useRead<Module[]>(prefix + "modules/");
  const qa = useRead<Review>(teamRoot + "qa/" + issue + "/", !!data);
  const comments = useRead<Comment[]>(base + "history/?activity_type=issue-comment", !!data);
  const media = useRead<IssueFile[]>(files, !!data);
  const [editing, setEditing] = useState(false);
  const [comment, setComment] = useState("");
  const [show, setShow] = useState(10);
  const [file, setFile] = useState<PendingFile>();
  const attach = useAction(async () => {
    if (!file) return;
    await upload(project.id, issue, file);
    setFile(undefined);
  });
  const post = useAction(async () => {
    await request(base + "comments/", { body: { comment_html: description(comment) } });
    setComment("");
  });
  if (!data) return <Load error={error} retry={refresh} />;
  const state = states.data?.find((s) => s.id === data.state_id);
  const owners = team.people.filter((p) => data.assignee_ids?.includes(p.id));
  const details = plainText(data.description_html);
  return (
    <Screen keyboard refresh={refresh}>
      <Stack.Screen
        options={{
          title: project.identifier + "-" + data.sequence_id,
          headerRight: () => (
            <IconButton label="Edit work item" icon="pencil-outline" onPress={() => setEditing(true)} />
          ),
        }}
      />
      {editing ? (
        <Editor project={project.id} item={data} onSave={() => setEditing(false)} cancel={() => setEditing(false)} />
      ) : (
        <Card pad>
          <Caption>
            {project.name} · {state?.name || "No state"}
            {data.priority !== "none" ? " · " + data.priority : ""}
          </Caption>
          <Body strong>{itemTitle(data, modules.data || [])}</Body>
          <Caption>
            {owners.length ? owners.map((p) => p.name).join(", ") : "Unassigned"}
            {data.target_date ? " · Due " + data.target_date : ""}
          </Caption>
          {currentCycle ? (
            <Row title={cycle.data?.name || "View cycle"} subtitle="Cycle"
              onPress={() => router.push(cyclesRoute(project.id, currentCycle))} />
          ) : null}
          {details ? <Body>{details}</Body> : null}
          <Button
            label="Open discussion"
            variant="primary"
            icon="chatbubbles-outline"
            busy={chat.busy}
            disabled={offline}
            onPress={() => chat.run({ kind: "issue", project_id: project.id, issue_id: issue })}
          />
        </Card>
      )}
      {qa.data?.enabled ? (
        <Row
          title="QA checklist and approval"
          subtitle={qa.data.build?.server || qa.data.reason}
          onPress={() => router.push("/review?project=" + project.id + "&issue=" + issue)}
        />
      ) : null}
      {qa.data?.related?.map((review) => (
        <Row
          key={review.id}
          title={review.name}
          subtitle={review.identifier + " · QA checklist"}
          onPress={() => router.push("/review?project=" + project.id + "&issue=" + review.id)}
        />
      ))}
      <ItemLinks project={project.id} issue={issue} />
      <Workflow project={project.id} issue={issue} />
      <Section
        title="Attachments"
        action={<PickFile compact disabled={!!file} add={(selected) => setFile(selected[0])} />}
      />
      {file ? (
        <Card pad>
          <FileDraft file={file} remove={() => setFile(undefined)} disabled={attach.busy} />
          <Button label="Upload" variant="primary" busy={attach.busy} disabled={offline} onPress={() => attach.run()} />
        </Card>
      ) : null}
      {!media.data ? (
        <Load error={media.error} retry={refresh} />
      ) : media.data.length ? (
        <Card>
          {media.data.map((f) => (
            <Attachment
              key={f.id}
              file={{
                id: f.id,
                name: f.attributes.name,
                size: f.attributes.size,
                type: f.attributes.type || "",
                url: files + f.id + "/",
              }}
            />
          ))}
        </Card>
      ) : !file ? (
        <Caption>No attachments yet.</Caption>
      ) : null}
      <Section title="Comments" />
      {!comments.data ? (
        <Load error={comments.error} retry={refresh} />
      ) : (
        <>
          {comments.data.length > show ? <Button label="Earlier comments" onPress={() => setShow(show + 20)} /> : null}
          {comments.data.slice(-show).map((entry) => {
            const author = team.people.find((p) => p.id === entry.actor);
            return (
              <Card pad key={entry.id}>
                <Caption>
                  {author?.name || "Former member"} · {relativeDate(entry.created_at)}
                </Caption>
                <Body>{plainText(entry.comment_html) || "Rich comment"}</Body>
              </Card>
            );
          })}
        </>
      )}
      <View style={ui.stack}>
        <Field
          multiline
          placeholder="Add a comment"
          autoCorrect
          value={comment}
          onChangeText={setComment}
          maxLength={8000}
        />
        <Button
          label="Post comment"
          busy={post.busy}
          disabled={offline || !comment.trim()}
          onPress={() => post.run()}
        />
      </View>
    </Screen>
  );
}
