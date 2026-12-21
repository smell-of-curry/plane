/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ensureRoom, sendMessage, teamPost } from "./api";
import type { Message, Room } from "./contracts";
import { origin } from "./deployment";
import { emptyDraft } from "./drafts";
import { Attachment } from "./files";
import { issueRoute, relativeDate } from "./logic";
import { WorkRow } from "./overview";
import { Picker } from "./picker";
import { useAction, useSession } from "./session";
import { Avatar, Body, Button, Caption, Card, Field, Heading, IconButton, Screen, ui, useColors } from "./ui";

type Form = "menu" | "edit" | "answer" | "create" | "share";
export function MessageActions({
  room,
  message,
  close,
  reply,
  initial = "menu",
}: {
  room: Room;
  message: Message;
  close: () => void;
  reply: () => void;
  initial?: Form;
}) {
  const c = useColors(),
    router = useRouter(),
    { team, offline } = useSession();
  const [form, setForm] = useState<Form>(initial);
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [project, setProject] = useState(room.project_id ? [room.project_id] : []);
  const [outbox] = useState(emptyDraft);
  const endpoint = "messages/" + message.id + "/";
  const projects = team.projects.filter((p) => form !== "create" || !room.project_id || room.project_id === p.id);
  const submit = useAction<object>(async (data) => {
    const updated = await teamPost<Message>(endpoint, data);
    close();
    if ("title" in data && updated.item) router.push(issueRoute(updated.item.project_id, updated.item.id));
  });
  const share = useAction(async () => {
    const destination = await ensureRoom({ kind: "project", project_id: project[0] });
    await sendMessage(destination.id, { ...outbox, text });
    close();
  });
  const busy = submit.busy || share.busy;
  const link = origin + "/people/" + room.id + "/?message=" + message.id;
  return (
    <Modal animationType="slide" presentationStyle="pageSheet" visible onRequestClose={close}>
      <SafeAreaView style={{ flex: 1, backgroundColor: c.background }}>
        <Screen keyboard>
          <Heading
            title={
              {
                menu: "Message",
                edit: "Edit message",
                answer: "Answer",
                create: "New work item",
                share: "Share a summary",
              }[form]
            }
            right={<Button label="Close" small disabled={busy} onPress={close} />}
          />
          <Card pad>
            <Caption lines={3}>{message.text || "Attachment"}</Caption>
          </Card>
          {form === "menu" ? (
            <>
              <View style={ui.wrap}>
                {["👍", "❤️", "🎉", "👀", "✅", "🙏"].map((symbol) => (
                  <Button
                    key={symbol}
                    small
                    variant={message.reactions[symbol]?.includes(team.me) ? "primary" : "secondary"}
                    label={symbol}
                    disabled={offline || busy}
                    onPress={() => submit.run({ reaction: symbol })}
                  />
                ))}
              </View>
              <Button
                label="Reply"
                icon="arrow-undo-outline"
                onPress={() => {
                  close();
                  reply();
                }}
              />
              {message.request?.recipient_id === team.me ? (
                <Button label="Answer and resolve" icon="checkmark-circle-outline" onPress={() => setForm("answer")} />
              ) : null}
              <Button
                label="Copy link"
                icon="link-outline"
                onPress={() => void Clipboard.setStringAsync(link).then(close)}
              />
              {!message.item && projects.length ? (
                <Button label="Turn into work item" icon="add-circle-outline" onPress={() => setForm("create")} />
              ) : null}
              {team.projects.length ? (
                <Button label="Share a project summary" icon="share-outline" onPress={() => setForm("share")} />
              ) : null}
              {message.author_id === team.me && !message.request ? (
                <View style={ui.stack}>
                  <Button
                    label="Edit"
                    icon="pencil-outline"
                    onPress={() => {
                      setText(message.text);
                      setForm("edit");
                    }}
                  />
                  <Button
                    label="Delete message"
                    variant="danger"
                    icon="trash-outline"
                    disabled={offline || busy}
                    onPress={() =>
                      Alert.alert("Delete this message?", "This will remove the message for everyone.", [
                        { text: "Cancel", style: "cancel" },
                        { text: "Delete", style: "destructive", onPress: () => submit.run({ delete: true }) },
                      ])
                    }
                  />
                </View>
              ) : null}
            </>
          ) : (
            <>
              {form === "create" || form === "share" ? (
                <>
                  <Picker label="Project" choices={projects} selected={project} change={setProject} disabled={busy} />
                  <Caption>
                    Only the text you enter below will be shared with the project. Leave out private details.
                  </Caption>
                </>
              ) : null}
              {form === "create" ? <Field label="Title" value={title} maxLength={255} onChangeText={setTitle} /> : null}
              {form === "answer" ? (
                <Caption>Replies appear in this chat and can unblock the linked work.</Caption>
              ) : null}
              <Field
                multiline
                label={form === "answer" ? "Answer" : form === "edit" ? "Message" : "Summary"}
                autoCorrect
                value={text}
                maxLength={form === "edit" ? 16000 : 8000}
                onChangeText={setText}
              />
              <Button
                label={
                  form === "create"
                    ? "Create work item"
                    : form === "share"
                      ? "Share summary"
                      : form === "answer"
                        ? "Answer and resolve"
                        : "Save changes"
                }
                variant="primary"
                busy={busy}
                disabled={
                  offline ||
                  !text.trim() ||
                  (form === "create" && !title.trim()) ||
                  ((form === "share" || form === "create") && !projects.some((p) => p.id === project[0]))
                }
                onPress={() => {
                  if (form === "share") share.run();
                  else
                    submit.run(
                      form === "answer"
                        ? { resolve: true, answer: text }
                        : form === "create"
                          ? { title, project_id: project[0], summary: text }
                          : { text }
                    );
                }}
              />
            </>
          )}
        </Screen>
      </SafeAreaView>
    </Modal>
  );
}

export function MessageRow({
  message,
  highlight,
  parent,
  show,
  jump,
  reply,
}: {
  message: Message;
  highlight: boolean;
  parent?: Message;
  show: (action: "menu" | "answer") => void;
  jump: (id: number) => void;
  reply: () => void;
}) {
  const { team, offline } = useSession(),
    router = useRouter(),
    c = useColors();
  const author = team.people.find((p) => p.id === message.author_id);
  const react = useAction<string>((reaction) => teamPost("messages/" + message.id + "/", { reaction }));
  const mine = team.me === message.author_id;
  const mentioned = message.mentions.includes(team.me);
  return (
    <View
      style={{
        backgroundColor: highlight || mentioned ? c.tint : c.surface,
        paddingVertical: 9,
        paddingHorizontal: 12,
        gap: 4,
      }}
    >
      <View style={ui.row}>
        <Pressable
          style={[ui.row, ui.flex]}
          accessibilityRole="button"
          disabled={!author}
          onPress={() => router.push("/profile?user=" + message.author_id)}
        >
          <Avatar size={32} person={author} />
          <View style={ui.flex}>
            <Body strong lines={1}>
              {mine ? "You" : author?.name || "Former member"}
              {author?.automated ? " · Agent" : ""}
            </Body>
            <Caption>
              {relativeDate(message.created_at)}
              {message.edited_at && !message.deleted ? " · Edited" : ""}
              {mentioned ? " · Mention" : ""}
            </Caption>
          </View>
        </Pressable>
        {!message.deleted ? (
          <IconButton icon="ellipsis-horizontal" label="Message actions" onPress={() => show("menu")} />
        ) : null}
      </View>
      <View style={{ paddingLeft: 42, gap: 6 }}>
        {message.parent_id ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => jump(message.parent_id!)}
            style={{ borderLeftWidth: 2, borderLeftColor: c.primary, paddingLeft: 9 }}
          >
            <Caption lines={2}>{parent?.deleted ? "Deleted message" : parent?.text || "View original message"}</Caption>
          </Pressable>
        ) : null}
        {message.deleted ? (
          <Caption>Message deleted</Caption>
        ) : (
          <>
            {message.text ? <Body>{message.text}</Body> : null}
            {message.files.map((file) => (
              <Attachment key={file.id} file={file} />
            ))}
            {message.item ? <WorkRow item={message.item} /> : null}
            {message.request ? (
              <View style={ui.wrap}>
                <Caption>
                  {message.request.kind +
                    " · " +
                    (team.people.find((p) => p.id === message.request?.recipient_id)?.name || "Teammate")}
                </Caption>
                {message.request.recipient_id === team.me ? (
                  <Button
                    label={message.request.kind === "asset" ? "Attach a reply" : "Answer"}
                    small
                    onPress={() => (message.request?.kind === "asset" ? reply() : show("answer"))}
                  />
                ) : null}
              </View>
            ) : null}
            {Object.keys(message.reactions).length ? (
              <View style={ui.wrap}>
                {Object.entries(message.reactions).map(([symbol, users]) => (
                  <Button
                    key={symbol}
                    label={symbol + " " + users.length}
                    variant={users.includes(team.me) ? "primary" : "secondary"}
                    small
                    disabled={react.busy || offline}
                    onPress={() => react.run(symbol)}
                  />
                ))}
              </View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}
