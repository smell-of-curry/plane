/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { PlaneError, denied, request } from "../lib/api";
import type { Issue, Project } from "../lib/contracts";
import {
  archivedCyclePath,
  archivedCyclesPath,
  cycleArchived,
  cycleCompleted,
  cycleIssuesPath,
  cyclePath,
  cycleSummary,
  cyclesPath,
  cyclesRoute,
  matchCycles,
  mergeCycles,
  readCycle,
  readCycles,
  readIssuePage,
  type Cycle,
} from "../lib/cycles";
import { projectRoot } from "../lib/deployment";
import { isId, issueRoute } from "../lib/logic";
import { useRead, useSession } from "../lib/session";
import {
  Body,
  Button,
  Caption,
  Card,
  Empty,
  Field,
  Icon,
  IconButton,
  Load,
  Row,
  Section,
  ui,
  useColors,
  usePullRefresh,
} from "../lib/ui";

export default function CyclesScreen() {
  const { project, cycle } = useLocalSearchParams<{ project: string; cycle?: string }>();
  const { team } = useSession();
  const info = team.projects.find((p) => p.id === project);
  if (!info) return <Empty title="Project unavailable" />;
  if (cycle && !isId(cycle)) return <Empty title="Cycle unavailable" />;
  return cycle ? (
    <CycleDetail key={info.id + cycle} project={info} cycleId={cycle} />
  ) : (
    <CycleList key={info.id} project={info} />
  );
}

function useProjectCycles(project: string) {
  const root = projectRoot(project);
  const active = useRead<unknown>(cyclesPath(root));
  const archived = useRead<unknown>(archivedCyclesPath(root));
  const activeCycles = active.data !== undefined ? readCycles(active.data, project) : undefined;
  const archivedCycles =
    archived.data !== undefined ? readCycles(archived.data, project) : archived.error ? [] : undefined;
  const cycles = mergeCycles(activeCycles, archivedCycles ?? (archived.data !== undefined ? [] : undefined));
  const error =
    active.error ||
    (active.data !== undefined && !activeCycles
      ? new PlaneError(502, "Plane returned an unexpected page.")
      : undefined);
  return { cycles, error, archivedError: archived.error, root };
}

function CycleList({ project }: { project: Project }) {
  const router = useRouter();
  const { refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const [search, setSearch] = useState("");
  const { cycles, error } = useProjectCycles(project.id);
  const matches = useMemo(() => (cycles ? matchCycles(cycles, search) : undefined), [cycles, search]);
  const renderCycle = useCallback(
    ({ item, index }: { item: Cycle; index: number }) => (
      <CycleRow item={item} project={project.id} first={index === 0} last={index === (matches?.length ?? 0) - 1} />
    ),
    [matches?.length, project.id]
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
            <Section
              title="Cycles"
              action={
                <Button
                  label="All work items"
                  icon="albums-outline"
                  small
                  onPress={() => router.push("/board?project=" + project.id)}
                />
              }
            />
            {cycles?.length ? (
              <Field
                placeholder="Find a cycle"
                value={search}
                onChangeText={setSearch}
                clearButtonMode="while-editing"
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !cycles ? (
            <Load error={error} retry={refresh} />
          ) : search.trim() ? (
            <Empty title="No matching cycles" action={<Button label="Clear search" onPress={() => setSearch("")} />} />
          ) : (
            <Empty
              title="No cycles yet"
              hint="Open All work items to see this project’s board."
              icon="calendar-outline"
            />
          )
        }
        renderItem={renderCycle}
      />
    </SafeAreaView>
  );
}

const CycleRow = memo(function CycleRow({
  item,
  project,
  first,
  last,
}: {
  item: Cycle;
  project: string;
  first: boolean;
  last: boolean;
}) {
  const c = useColors();
  const router = useRouter();
  return (
    <View
      style={{
        overflow: "hidden",
        borderTopLeftRadius: first ? 14 : 0,
        borderTopRightRadius: first ? 14 : 0,
        borderBottomLeftRadius: last ? 14 : 0,
        borderBottomRightRadius: last ? 14 : 0,
      }}
    >
      <Row
        title={item.name}
        subtitle={cycleSummary(item)}
        left={
          cycleArchived(item) ? (
            <Icon name="archive-outline" color={c.secondary} />
          ) : cycleCompleted(item) ? (
            <Icon name="checkmark-circle" color={c.positive} />
          ) : item.status === "CURRENT" ? (
            <Icon name="time-outline" />
          ) : (
            <Icon name="calendar-outline" color={c.secondary} />
          )
        }
        onPress={() => router.push(cyclesRoute(project, item.id))}
      />
    </View>
  );
});

function CycleDetail({ project, cycleId }: { project: Project; cycleId: string }) {
  const router = useRouter();
  const { refresh } = useSession();
  const root = projectRoot(project.id);
  const listed = useProjectCycles(project.id);
  const live = useRead<unknown>(cyclePath(root, cycleId));
  const archived = useRead<unknown>(
    archivedCyclePath(root, cycleId),
    !!live.error && denied(live.error)
  );
  const cycle =
    readCycle(live.data, project.id, cycleId) ||
    readCycle(archived.data, project.id, cycleId) ||
    listed.cycles?.find((entry) => entry.id === cycleId);
  const error = live.error || archived.error || listed.error;
  return (
    <SafeAreaView edges={["left", "right", "bottom"]} style={ui.flex}>
      <Stack.Screen options={{ title: cycle?.name || "Cycle" }} />
      {!cycle ? (
        live.data || archived.data ? (
          <Empty title="Cycle unavailable" />
        ) : (
          <Load error={error} retry={refresh} />
        )
      ) : (
        <CycleItems project={project} cycle={cycle} />
      )}
    </SafeAreaView>
  );
}

function CycleItems({ project, cycle }: { project: Project; cycle: Cycle }) {
  const { team, refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const focused = useIsFocused();
  const router = useRouter();
  const rows = useInfiniteQuery({
    enabled: focused,
    queryKey: ["cycle", team.me, project.id, cycle.id],
    initialPageParam: "",
    queryFn: async ({ signal, pageParam }) => {
      const params = new URLSearchParams({ per_page: "40", order_by: "-updated_at" });
      if (pageParam) params.set("cursor", pageParam);
      const page = readIssuePage(
        await request<unknown>(cycleIssuesPath(projectRoot(project.id), cycle.id, params.toString()), { signal }),
        project.id,
        cycle.id
      );
      if (!page) throw Error("Plane returned an unexpected page.");
      return page;
    },
    getNextPageParam: (page) => (page.next_page_results ? page.next_cursor : undefined),
  });
  const issues = useMemo(
    () =>
      rows.data && !denied(rows.error)
        ? [...new Map(rows.data.pages.flatMap((page) => page.results).map((item) => [item.id, item])).values()]
        : undefined,
    [rows.data, rows.error]
  );
  const renderIssue = useCallback(
    ({ item }: { item: Issue }) => <CycleWorkItem item={item} project={project} />,
    [project]
  );
  return (
    <FlatList
      data={issues ?? []}
      keyExtractor={(item) => item.id}
      {...pull}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={{ padding: 16, width: "100%", maxWidth: 760, alignSelf: "center", gap: 10 }}
      ListHeaderComponent={
        <View style={[ui.stack, { paddingBottom: 8 }]}>
          <Caption>{cycleSummary(cycle)}</Caption>
          {cycleArchived(cycle) ? <Caption>Archived cycle. Work items stay readable.</Caption> : null}
          {cycleCompleted(cycle) && !cycleArchived(cycle) ? (
            <Caption>Completed cycle. New work items cannot be added.</Caption>
          ) : null}
          <Button label="All cycles" small onPress={() => router.push(cyclesRoute(project.id))} />
        </View>
      }
      ListEmptyComponent={
        !issues ? (
          <Load error={rows.error} retry={refresh} />
        ) : (
          <Empty title="No work items in the cycle" icon="albums-outline" />
        )
      }
      ListFooterComponent={
        rows.hasNextPage ? (
          <Button label="Load more" busy={rows.isFetchingNextPage} onPress={() => void rows.fetchNextPage()} />
        ) : undefined
      }
      renderItem={renderIssue}
    />
  );
}

const CycleWorkItem = memo(function CycleWorkItem({ item, project }: { item: Issue; project: Project }) {
  const router = useRouter();
  const c = useColors();
  return (
    <Card>
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push(issueRoute(project.id, item.id))}
        style={({ pressed }) => [ui.inset, ui.compact, { backgroundColor: pressed ? c.tint : c.surface }]}
      >
        <Caption>
          {project.identifier}-{item.sequence_id}
          {item.priority !== "none" ? " · " + item.priority : ""}
        </Caption>
        <Body strong lines={3}>
          {item.name}
        </Body>
      </Pressable>
    </Card>
  );
});
