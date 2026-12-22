/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ComponentRef, Ref } from "react";
import { Alert, Keyboard, ScrollView, TextInput, View } from "react-native";
import { failure, sendMessage, sessionGeneration, teamPost } from "./api";
import type { LocalDraft, Message, Outgoing, Room } from "./contracts";
import { confirmClosedDraft, emptyDraft, loadDraft, onConfirmation, saveDraft } from "./drafts";
import { FileDraft, PickFile } from "./files";
import { beginSend, finishSend, mentions } from "./logic";
import { Picker } from "./picker";
import { useAction, useSession } from "./session";
import { Button, Caption, IconButton, ui, useColors } from "./ui";

export type ComposerHandle = { reply: (id: number) => void };

function useRoomDraft(me: string, roomId: string, demo: boolean) {
  const [draft, setDraft] = useState<LocalDraft>();
  const [saving, setSaving] = useState("");
  const latest = useRef<LocalDraft | undefined>(undefined);
  const pending = useRef<LocalDraft | undefined>(undefined);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const pendingReply = useRef<number | undefined>(undefined);
  const current = useRef(sessionGeneration());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (demo || !pending.current || current.current !== sessionGeneration()) return;
    const unsaved = pending.current;
    pending.current = undefined;
    void saveDraft(me, roomId, unsaved)
      .then(() => setSaving(""))
      .catch(() => setSaving("Couldn’t save this draft on your phone."));
  }, [me, roomId, demo]);
  const replace = useCallback(
    (next: LocalDraft, immediate = false) => {
      latest.current = next;
      setDraft(next);
      pending.current = next;
      clearTimeout(timer.current);
      if (immediate) flush();
      else timer.current = setTimeout(flush, 300);
    },
    [flush]
  );
  useEffect(() => {
    let mounted = true;
    const unsubscribe = onConfirmation((id) => {
      if (latest.current?.unsent?.client_id === id) replace(finishSend(latest.current, true), true);
    });
    function restore(stored?: LocalDraft) {
      if (!mounted) return;
      const restored = stored || emptyDraft();
      latest.current = restored;
      if (pendingReply.current) {
        replace({ ...restored, parent_id: pendingReply.current });
        pendingReply.current = undefined;
        requestAnimationFrame(() => field.current?.focus());
      } else setDraft(restored);
    }
    if (demo) restore();
    else
      void loadDraft(me, roomId).then(restore, () => {
        if (!mounted) return;
        restore();
        setSaving("An earlier draft could not be restored.");
      });
    return () => {
      mounted = false;
      unsubscribe();
      flush();
      latest.current = undefined;
    };
  }, [me, roomId, flush, replace, demo]);
  return { draft, saving, latest, field, pendingReply, current, flush, replace };
}

export function Composer({
  room,
  replies,
  ref,
  sent,
}: {
  room: Room;
  replies: Message[];
  ref: Ref<ComposerHandle>;
  sent: (message: Message) => void;
}) {
  const c = useColors(),
    { team, offline, demo } = useSession();
  const { draft, saving, latest, field, pendingReply, current, flush, replace } = useRoomDraft(team.me, room.id, demo);
  const [problem, setProblem] = useState("");
  const [options, setOptions] = useState(false);
  const lastTyped = useRef(0);
  const contacts = team.people.filter((p) => p.id !== team.me && room.members.includes(p.id));
  const typing = contacts.filter((p) => room.typing.includes(p.id)).map((p) => p.name);
  const active = contacts.filter((p) => room.working.includes(p.id)).map((p) => p.name);
  const send = useAction(
    async () => {
      const snapshot = latest.current;
      if (!snapshot) return;
      const next = beginSend(snapshot, emptyDraft());
      const outgoing = next.unsent;
      // Keep the same focused text view. A slow upload must not consume the
      // next message, retain the previous attachments or dismiss the keyboard.
      replace(next, true);
      setOptions(false);
      setProblem("");
      const message = await sendMessage(room.id, { ...outgoing, mentions: mentions(outgoing.text, contacts) });
      if (current.current !== sessionGeneration()) return;
      if (latest.current?.unsent?.client_id === outgoing.client_id) replace(finishSend(latest.current, true), true);
      else if (!demo && !latest.current) {
        // The server has accepted this message. A storage failure can leave
        // its original retry key on disk, but must not turn it into a new send.
        void confirmClosedDraft(team.me, room.id, outgoing.client_id).catch(() => undefined);
      }
      sent(message);
    },
    {
      allowDemoChat: true,
      refresh: false,
      onError: (error) => {
        if (latest.current) replace(finishSend(latest.current, false), true);
        setProblem(failure(error));
      },
    }
  );
  const update = useCallback(
    (changes: Partial<Outgoing>) => {
      if (!latest.current) return;
      const next = { ...latest.current, ...changes };
      // A retry without edits must reuse the same server idempotency key.
      if (problem && !next.unsent) next.client_id = emptyDraft().client_id;
      setProblem("");
      replace(next);
    },
    [latest, replace, problem]
  );
  useImperativeHandle(
    ref,
    () => ({
      reply(id) {
        if (!latest.current) {
          pendingReply.current = id;
          return;
        }
        update({ parent_id: id });
        field.current?.focus();
      },
    }),
    [field, latest, pendingReply, update]
  );
  if (!draft) return <Caption>Opening drafts…</Caption>;
  const parent = replies.find((m) => m.id === draft.parent_id);
  const query = /(?:^|\s)@([^\s@]*)$/.exec(draft.text);
  const matching = query
    ? contacts.filter((person) => person.name.toLowerCase().includes(query[1].toLowerCase())).slice(0, 8)
    : [];
  const blocked =
    offline ||
    (!draft.text.trim() && !draft.files.length) ||
    (!!draft.request && (!draft.text.trim() || !contacts.some((p) => p.id === draft.recipient_id)));
  return (
    <View
      style={{
        backgroundColor: c.surface,
        paddingHorizontal: 9,
        paddingTop: 5,
        gap: 4,
        borderTopWidth: 1,
        borderTopColor: c.line,
      }}
    >
      {offline ? (
        <Caption color={c.warning}>Offline · Your draft stays on this phone. Send when connected.</Caption>
      ) : typing.length ? (
        <Caption>{typing.join(", ")} typing…</Caption>
      ) : active.length ? (
        <Caption>{active.join(", ")} working…</Caption>
      ) : null}
      {problem || saving ? <Caption color={c.danger}>{problem || saving}</Caption> : null}
      {draft.unsent && !send.busy ? (
        <View style={ui.row}>
          <View style={ui.flex}>
            <Caption lines={2}>Delivery unconfirmed · {draft.unsent.text || "Attachment"}</Caption>
          </View>
          <Button label="Retry" small disabled={offline} onPress={() => send.run()} />
          <IconButton
            label="Discard unsent message"
            icon="close"
            onPress={() => {
              Alert.alert("Discard this unsent message?", "Your new draft will be kept.", [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Discard",
                  style: "destructive",
                  onPress: () => {
                    if (latest.current) replace(finishSend(latest.current, true), true);
                    setProblem("");
                  },
                },
              ]);
            }}
          />
        </View>
      ) : null}
      {draft.parent_id ? (
        <View style={ui.row}>
          <View style={ui.flex}>
            <Caption lines={1}>Replying to {parent?.text || "message " + draft.parent_id}</Caption>
          </View>
          <IconButton icon="close" label="Cancel reply" onPress={() => update({ parent_id: undefined })} />
        </View>
      ) : null}
      {draft.files.length ? (
        <ScrollView style={{ maxHeight: 112, flexGrow: 0 }} keyboardShouldPersistTaps="handled">
          {draft.files.map((file, index) => (
            <FileDraft
              key={file.uri}
              file={file}
              disabled={send.busy}
              remove={() => update({ files: draft.files.filter((_, i) => i !== index) })}
            />
          ))}
        </ScrollView>
      ) : null}
      {options ? (
        <ScrollView
          horizontal
          style={{ flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={ui.row}
        >
          <Button
            small
            label="Mention"
            icon="at"
            disabled={send.busy}
            onPress={() => {
              update({ text: draft.text + (draft.text && !/\s$/.test(draft.text) ? " @" : "@") });
              setOptions(false);
              field.current?.focus();
            }}
          />
          {(["question", "review", "asset", "decision"] as const).map((kind) => (
            <Button
              key={kind}
              label={kind.charAt(0).toUpperCase() + kind.slice(1)}
              small
              onPress={() => {
                update({ request: kind, recipient_id: contacts.length === 1 ? contacts[0].id : draft.recipient_id });
                setOptions(false);
              }}
            />
          ))}
        </ScrollView>
      ) : null}
      {draft.request ? (
        <View style={ui.row}>
          <View style={ui.flex}>
            <Picker
              choices={contacts}
              label={"Request · " + draft.request}
              placeholder="Choose a recipient"
              selected={draft.recipient_id ? [draft.recipient_id] : []}
              change={(ids) => update({ recipient_id: ids[0] })}
            />
          </View>
          <IconButton
            icon="close"
            label="Remove request"
            onPress={() => update({ request: undefined, recipient_id: undefined })}
          />
        </View>
      ) : null}
      {query && matching.length ? (
        <ScrollView
          horizontal
          style={{ flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={ui.row}
        >
          {matching.map((person) => (
            <Button
              key={person.id}
              small
              label={"@" + person.name}
              onPress={() => {
                update({ text: draft.text.slice(0, draft.text.lastIndexOf("@")) + "@" + person.name + " " });
                field.current?.focus();
              }}
            />
          ))}
        </ScrollView>
      ) : null}
      <View style={[ui.row, { gap: 1, alignItems: "flex-end" }]}>
        {!demo && (
          <>
            <PickFile
              compact
              disabled={send.busy}
              limit={8 - draft.files.length}
              add={(files) =>
                update({ files: [...new Map([...draft.files, ...files].map((file) => [file.uri, file])).values()] })
              }
            />
            <IconButton
              icon={options ? "close-circle-outline" : "add-circle-outline"}
              label="Mention or request"
              disabled={send.busy}
              onPress={() => {
                Keyboard.dismiss();
                setOptions(!options);
              }}
            />
          </>
        )}
        <TextInput
          ref={field}
          accessibilityLabel="Message"
          style={[
            ui.flex,
            ui.body,
            {
              backgroundColor: c.faint,
              color: c.ink,
              minHeight: 42,
              maxHeight: 120,
              borderRadius: 17,
              paddingVertical: 9,
              paddingHorizontal: 13,
            },
          ]}
          maxLength={16000}
          multiline
          value={draft.text}
          placeholder="Message"
          placeholderTextColor={c.secondary}
          onBlur={flush}
          onChangeText={(text) => {
            update({ text });
            if (!demo && !offline && text && Date.now() - lastTyped.current > 4000) {
              lastTyped.current = Date.now();
              void teamPost("rooms/" + room.id + "/", { typing: true }).catch(() => undefined);
            }
          }}
        />
        <IconButton
          icon={problem && !draft.unsent ? "refresh-circle" : "arrow-up-circle"}
          label={problem && !draft.unsent ? "Retry message" : "Send message"}
          disabled={blocked || !!draft.unsent}
          busy={send.busy}
          onPress={() => send.run()}
        />
      </View>
    </View>
  );
}
