/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useDeferredValue, useState } from "react";
import { FlatList, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Person, Room } from "../../lib/contracts";
import { compareRooms, visibleName } from "../../lib/logic";
import { Conversation, loadPersonInfo, Offline, useConversation } from "../../lib/overview";
import { useSession } from "../../lib/session";
import { Avatar, Button, Empty, Field, Heading, IconButton, Row, Section, ui, useColors } from "../../lib/ui";

type Entry = { heading: string } | Person | Room;
export default function People() {
  const { team, refresh } = useSession(),
    router = useRouter(),
    c = useColors();
  const chat = useConversation();
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"all" | "directory" | "chats">("all");
  const q = useDeferredValue(search.trim().toLowerCase());
  const rooms = team.rooms
    .filter((room) => (visibleName(room, team) + " " + room.preview).toLowerCase().includes(q))
    .sort(compareRooms);
  const members = team.people.filter((p) =>
    [p.name, p.skills, p.role, p.focus, p.team, p.automated ? "agent" : "", p.availability]
      .join(" ")
      .toLowerCase()
      .includes(q)
  );
  const data: Entry[] = [];
  if (mode !== "directory" && rooms.length) data.push({ heading: "Conversations" }, ...rooms);
  if (mode !== "chats" && members.length) data.push({ heading: "Directory" }, ...members);
  return (
    <SafeAreaView edges={["left", "right", "top"]} style={{ flex: 1, backgroundColor: c.background }}>
      <FlatList
        data={data}
        onRefresh={refresh}
        refreshing={false}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingBottom: 110,
          maxWidth: 760,
          width: "100%",
          alignSelf: "center",
        }}
        keyExtractor={(item) =>
          "heading" in item ? item.heading : "kind" in item ? "room" + item.id : "person" + item.id
        }
        ListHeaderComponent={
          <View style={ui.stack}>
            <Heading
              title="People"
              right={<Button label="New group" small icon="add" onPress={() => router.push("/group")} />}
            />
            <Offline />
            <Field
              placeholder="Find a person, skill or chat"
              clearButtonMode="while-editing"
              value={search}
              onChangeText={setSearch}
            />
            <View style={ui.wrap}>
              {(["all", "chats", "directory"] as const).map((m) => (
                <Button
                  key={m}
                  small
                  variant={mode === m ? "primary" : "quiet"}
                  label={m.charAt(0).toUpperCase() + m.slice(1)}
                  onPress={() => setMode(m)}
                />
              ))}
            </View>
          </View>
        }
        ListEmptyComponent={<Empty title="No matches" hint="Try a different name or clear the filter." />}
        renderItem={({ item }) =>
          "heading" in item ? (
            <View style={{ paddingVertical: 10 }}>
              <Section title={item.heading} />
            </View>
          ) : "kind" in item ? (
            <Conversation room={item} />
          ) : (
            <Row
              title={item.name + (item.id === team.me ? " (you)" : "")}
              subtitle={loadPersonInfo(item)}
              left={<Avatar person={item} />}
              onPress={() => router.push("/profile?user=" + item.id)}
              right={
                item.id === team.me ? undefined : (
                  <IconButton
                    label={"Message " + item.name}
                    icon="chatbubble-outline"
                    disabled={chat.busy}
                    onPress={() => chat.run({ kind: "direct", members: [item.id] })}
                  />
                )
              }
            />
          )
        }
      />
    </SafeAreaView>
  );
}
