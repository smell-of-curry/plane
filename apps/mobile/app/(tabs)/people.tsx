/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useDeferredValue, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { peopleEntries } from "../../lib/logic";
import { Conversation, loadPersonInfo, Offline, PinControl, useConversation } from "../../lib/overview";
import { useSession } from "../../lib/session";
import {
  Avatar,
  Button,
  Empty,
  Field,
  Heading,
  IconButton,
  Row,
  Section,
  ui,
  useColors,
  usePullRefresh,
} from "../../lib/ui";

export default function People() {
  const { team, refresh } = useSession(),
    router = useRouter(),
    c = useColors();
  const chat = useConversation();
  const pull = usePullRefresh(refresh);
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"all" | "directory" | "chats">("all");
  const query = useDeferredValue(search);
  const data = useMemo(() => peopleEntries(team, query, mode), [team, query, mode]);
  return (
    <SafeAreaView edges={["left", "right", "top"]} style={{ flex: 1, backgroundColor: c.background }}>
      <FlatList
        data={data}
        {...pull}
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
          item.kind === "heading"
            ? item.title
            : item.kind === "room"
              ? "room" + item.room.id
              : item.kind === "project"
                ? "project" + item.project.id
                : "person" + item.person.id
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
        renderItem={({ item }) => {
          if (item.kind === "heading") {
            return (
              <View style={{ paddingVertical: 10 }}>
                <Section title={item.title} />
              </View>
            );
          }
          if (item.kind === "room") return <Conversation room={item.room} />;
          if (item.kind === "project") {
            const project = item.project;
            return (
              <Row
                title={project.name}
                subtitle={project.identifier}
                onPress={() => chat.run({ kind: "project", project_id: project.id })}
              />
            );
          }
          const { person, room, pinned } = item;
          return (
            <Row
              title={person.name + (person.id === team.me ? " (you)" : "")}
              subtitle={loadPersonInfo(person)}
              left={<Avatar person={person} />}
              onPress={() => router.push("/profile?user=" + person.id)}
              right={
                person.id === team.me ? undefined : (
                  <View style={[ui.row, { gap: 2 }]}>
                    <PinControl name={person.name} pinned={pinned} roomId={room?.id} personId={person.id} />
                    <IconButton
                      label={"Message " + person.name}
                      icon="chatbubble-outline"
                      disabled={chat.busy}
                      onPress={() => chat.run({ kind: "direct", members: [person.id] })}
                    />
                  </View>
                )
              }
            />
          );
        }}
      />
    </SafeAreaView>
  );
}
