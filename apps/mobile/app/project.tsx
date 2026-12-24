/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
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
  const { refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const [search, setSearch] = useState("");
  const { data, error } = useRead<Module[]>(projectRoot(project.id) + "modules/");
  const needle = search.toLowerCase().trim();
  const matches = useMemo(
    () => (needle ? data?.filter((m) => m.name.toLowerCase().includes(needle)) : data),
    [data, needle]
  );
  const board = "/board?project=" + project.id;
  const renderModule = useCallback(
    ({ item, index }: { item: Module; index: number }) => (
      <ModuleRow item={item} board={board} first={index === 0} last={index === (matches?.length ?? 0) - 1} />
    ),
    [board, matches?.length]
  );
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
            <View style={ui.row}>
              <View style={ui.flex}>
                <Button label="Pages" icon="documents-outline" onPress={() => router.push("/pages?project=" + project.id)} />
              </View>
              <View style={ui.flex}>
                <Button label="Cycles" icon="calendar-outline" onPress={() => router.push("/cycles?project=" + project.id)} />
              </View>
            </View>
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
        renderItem={renderModule}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  row: { overflow: "hidden" },
  first: { borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  last: { borderBottomLeftRadius: 14, borderBottomRightRadius: 14 },
});

const ModuleRow = memo(function ModuleRow({
  item,
  board,
  first,
  last,
}: {
  item: Module;
  board: string;
  first: boolean;
  last: boolean;
}) {
  const c = useColors();
  const router = useRouter();
  return (
    <View style={[styles.row, first && styles.first, last && styles.last]}>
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
  );
});
