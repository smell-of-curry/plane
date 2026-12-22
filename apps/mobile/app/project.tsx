/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { FlatList, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Module, Project } from "../lib/contracts";
import { projectRoot } from "../lib/deployment";
import { moduleSummary } from "../lib/logic";
import { useRead, useSession } from "../lib/session";
import { Button, Empty, Field, Icon, IconButton, Load, Row, Section, ui, useColors, usePullRefresh } from "../lib/ui";

export default function ProjectHome() {
  const { project } = useLocalSearchParams<{ project: string }>();
  const { team } = useSession();
  const info = team.projects.find((p) => p.id === project);
  return info ? <Modules key={info.id} project={info} /> : <Empty title="Project unavailable" />;
}

function Modules({ project }: { project: Project }) {
  const router = useRouter();
  const c = useColors();
  const { refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const [search, setSearch] = useState("");
  const { data, error } = useRead<Module[]>(projectRoot(project.id) + "modules/");
  const needle = search.toLowerCase().trim();
  const matches = data?.filter((m) => m.name.toLowerCase().includes(needle));
  const board = "/board?project=" + project.id;
  return (
    <SafeAreaView edges={["left", "right", "bottom"]} style={ui.flex}>
      <Stack.Screen
        options={{
          title: project.name,
          headerRight: () => (
            <IconButton label="Add work item" icon="add" onPress={() => router.push("/create?project=" + project.id)} />
          ),
        }}
      />
      <FlatList
        {...pull}
        data={matches ?? []}
        keyExtractor={(item) => item.id}
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, width: "100%", maxWidth: 760, alignSelf: "center" }}
        ListHeaderComponent={
          <View style={[ui.stack, { paddingBottom: 14 }]}>
            <Section
              title="Modules"
              action={<Button label="All work items" icon="albums-outline" small onPress={() => router.push(board)} />}
            />
            {data?.length ? (
              <Field
                placeholder="Find a module"
                value={search}
                onChangeText={setSearch}
                clearButtonMode="while-editing"
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !data ? (
            <Load error={error} retry={refresh} />
          ) : needle ? (
            <Empty title="No matching modules" action={<Button label="Clear search" onPress={() => setSearch("")} />} />
          ) : (
            <Empty
              title="No modules yet"
              hint="Open All work items to see this project’s board."
              icon="layers-outline"
            />
          )
        }
        renderItem={({ item, index }) => (
          <View
            style={{
              overflow: "hidden",
              borderTopLeftRadius: index === 0 ? 14 : 0,
              borderTopRightRadius: index === 0 ? 14 : 0,
              borderBottomLeftRadius: index === (matches?.length ?? 0) - 1 ? 14 : 0,
              borderBottomRightRadius: index === (matches?.length ?? 0) - 1 ? 14 : 0,
            }}
          >
            <Row
              title={item.name}
              subtitle={moduleSummary(item)}
              left={
                item.status === "completed" ? (
                  <Icon name="checkmark-circle" color={c.positive} />
                ) : item.status === "in-progress" ? (
                  <Icon name="time-outline" />
                ) : (
                  <Icon name="layers-outline" color={c.secondary} />
                )
              }
              onPress={() => router.push(board + "&module=" + item.id)}
            />
          </View>
        )}
      />
    </SafeAreaView>
  );
}
