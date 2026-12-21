/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, View } from "react-native";
import type { Item, Person, Post, Room } from "./contracts";
import { ensureRoom, teamPost } from "./api";
import { issueRoute, relativeDate, roomRoute, visibleName } from "./logic";
import { useAction, useSession } from "./session";
import { Avatar, Badge, Body, Button, Caption, Card, Icon, IconButton, Row, ui, useColors } from "./ui";

export function SettingsButton() {
  const router = useRouter();
  return <IconButton icon="settings-outline" label="Settings" onPress={() => router.push("/preferences")} />;
}
export function Offline() {
  const { offline } = useSession(),
    c = useColors();
  return offline ? <Caption color={c.warning}>Offline. Messages stay in Drafts until you send them.</Caption> : null;
}
export function loadPersonInfo(person: Person) {
  return [
    person.automated ? (person.paused ? "Agent paused" : "Agent") : null,
    person.role,
    person.team,
    person.availability,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function PinControl({
  name,
  pinned,
  roomId,
  personId,
}: {
  name: string;
  pinned: boolean;
  roomId?: string;
  personId?: string;
}) {
  const { offline } = useSession();
  const toggle = useAction(async () => {
    if (roomId) await teamPost("rooms/" + roomId + "/", { pinned: !pinned });
    else if (personId) await teamPost("sidebar/", { pin: { person: personId, pinned: !pinned } });
  });
  if (!roomId && !personId) return null;
  const label = (pinned ? "Unpin " : "Pin ") + name;
  return (
    <IconButton
      icon={pinned ? "pin" : "pin-outline"}
      active={pinned}
      label={label}
      disabled={offline}
      busy={toggle.busy}
      onPress={() => toggle.run()}
    />
  );
}
export function Conversation({ room }: { room: Room }) {
  const { team } = useSession(),
    router = useRouter(),
    c = useColors();
  const peer =
    room.kind === "direct" ? team.people.find((p) => p.id !== team.me && room.members.includes(p.id)) : undefined;
  const activity = room.typing.length ? "Typing…" : room.working.length ? "Working…" : room.preview;
  const title = visibleName(room, team);
  return (
    <Row
      title={title}
      subtitle={activity || "Start a conversation"}
      onPress={() => router.push(roomRoute(room.id))}
      left={
        peer ? (
          <Avatar person={peer} />
        ) : (
          <Icon
            name={
              room.kind === "group" ? "people-outline" : room.kind === "issue" ? "chatbubbles-outline" : "grid-outline"
            }
          />
        )
      }
      right={
        <View style={[ui.row, { gap: 2 }]}>
          <PinControl name={title} pinned={room.pinned} roomId={room.id} />
          <View style={{ alignItems: "flex-end", gap: 4 }}>
            <Caption>{relativeDate(room.updated_at)}</Caption>
            <View style={[ui.row, { gap: 4 }]}>
              {room.muted ? <Icon name="notifications-off-outline" size={15} color={c.secondary} /> : null}
              <Badge count={room.unread} muted={room.muted} />
            </View>
          </View>
        </View>
      }
    />
  );
}
export function useConversation() {
  const router = useRouter();
  return useAction<Parameters<typeof ensureRoom>[0]>(async (params) => {
    const room = await ensureRoom(params);
    router.push(roomRoute(room.id));
  });
}
export function WorkRow({ item }: { item: Item }) {
  const router = useRouter();
  return (
    <Row
      title={item.name}
      subtitle={[item.identifier, item.state].filter(Boolean).join(" · ")}
      left={<Icon name="ellipse-outline" size={18} />}
      onPress={() => router.push(issueRoute(item.project_id, item.id))}
    />
  );
}
export function ActivityCard({ post, fresh = false }: { post: Post; fresh?: boolean }) {
  const { team } = useSession(),
    router = useRouter(),
    c = useColors();
  const [more, setMore] = useState(false);
  const author = team.people.find((p) => p.id === post.author_id);
  const project = team.projects.find((p) => p.id === post.project_id);
  if (!project) return null;
  const room = team.rooms.find((r) => r.id === post.room_id);
  return (
    <Card pad>
      <Pressable
        accessibilityRole="button"
        style={ui.row}
        disabled={!author}
        onPress={() => router.push("/profile?user=" + post.author_id)}
      >
        <Avatar person={author} size={36} />
        <View style={ui.flex}>
          <Body strong lines={1}>
            {author?.name || "Workspace"}
            {author?.automated ? " · Agent" : ""}
          </Body>
          <Caption lines={1}>
            {project.name} · {relativeDate(post.created_at)}
          </Caption>
        </View>
        {fresh ? <Caption color={c.primary}>New</Caption> : null}
      </Pressable>
      {post.text ? <Body lines={more ? undefined : 6}>{post.text}</Body> : null}
      {post.text.length > 245 || post.text.split("\n").length > 6 ? (
        <Button label={more ? "Show less" : "Read more"} small variant="quiet" onPress={() => setMore(!more)} />
      ) : null}
      {post.item ? <WorkRow item={post.item} /> : null}
      {room ? (
        <Button
          small
          variant="quiet"
          label="Open discussion"
          icon="chatbubble-outline"
          onPress={() => router.push(roomRoute(room.id, post.message_id))}
        />
      ) : null}
    </Card>
  );
}
