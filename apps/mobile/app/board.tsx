/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Modal, Pressable, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { denied, request } from "../lib/api";
import type { Issue, IssuePage, Module, Person, Project, State } from "../lib/contracts";
import { itemRoot, projectRoot } from "../lib/deployment";
import { isId, issueRoute, itemTitle } from "../lib/logic";
import { Picker } from "../lib/picker";
import { useAction, useRead, useSession } from "../lib/session";
import {
  Avatar,
  Body,
  Button,
  Caption,
  Card,
  Empty,
  Field,
  Heading,
  Icon,
  IconButton,
  Load,
  Row,
  ui,
  useColors,
  usePullRefresh,
} from "../lib/ui";

export default function Board() {
  const { project, module } = useLocalSearchParams<{ project: string; module?: string }>();
  const { team } = useSession();
  const info = team.projects.find((p) => p.id === project);
  if (!info) return <Empty title="Project unavailable" />;
  return <Kanban key={info.id} project={info} initialModule={isId(module) ? module : undefined} />;
}
function Kanban({ project, initialModule }: { project: Project; initialModule?: string }) {
  const c = useColors(),
    { team, refresh, offline } = useSession(),
    router = useRouter();
  const width = Math.min(useWindowDimensions().width - 36, 385);
  const [selected, setSelected] = useState<Issue>(),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState("");
  const [filter, setFilter] = useState(false),
    [module, setModule] = useState<string[]>(initialModule ? [initialModule] : []);
  const states = useRead<State[]>(projectRoot(project.id) + "states/");
  const modules = useRead<Module[]>(projectRoot(project.id) + "modules/");
  const board = useRef<FlatList<State>>(null);
  const columns = useMemo(() => {
    const ordered = states.data?.filter((state) => state.group !== "triage");
    ordered?.sort((a, b) => a.sequence - b.sequence);
    return ordered;
  }, [states.data]);
  const people = useMemo(() => new Map(team.people.map((person) => [person.id, person])), [team.people]);
  const move = useAction<State>(async (state) => {
    if (!selected) return;
    await request(itemRoot(project.id, selected.id), { method: "PATCH", body: { state_id: state.id } });
    const destination = columns?.findIndex((column) => column.id === state.id) ?? -1;
    if (destination >= 0) board.current?.scrollToOffset({ offset: destination * width, animated: false });
    setSelected(undefined);
  });
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 360);
    return () => clearTimeout(timer);
  }, [search]);
  const add = useCallback(
    (state?: string) => {
      const params = new URLSearchParams({ project: project.id });
      if (state) params.set("state", state);
      if (module[0]) params.set("module", module[0]);
      router.push("/create?" + params.toString());
    },
    [module, project.id, router]
  );
  const renderColumn = useCallback(
    ({ item }: { item: State }) => (
      <Column
        project={project}
        people={people}
        modules={modules.data}
        filter={module[0] || ""}
        state={item}
        width={width}
        query={query}
        move={setSelected}
        add={add}
      />
    ),
    [project, people, modules.data, module, width, query, add]
  );
  const { run, busy } = move;
  const renderDestination = useCallback(
    ({ item }: { item: State }) => (
      <Destination state={item} current={item.id === selected?.state_id} disabled={offline || busy} move={run} />
    ),
    [selected?.state_id, offline, busy, run]
  );
  return (
    <SafeAreaView edges={["bottom", "left", "right"]} style={ui.flex}>
      <Stack.Screen
        options={{
          title: project.name,
          headerRight: () => <IconButton label="Add work item" icon="add" onPress={() => add()} />,
        }}
      />
      <View style={{ padding: 12, gap: 8 }}>
        <View style={ui.row}>
          <View style={ui.flex}>
            <Field
              placeholder="Find work by title"
              value={search}
              onChangeText={setSearch}
              clearButtonMode="while-editing"
            />
          </View>
          <IconButton
            icon="filter-outline"
            label="Filter by module"
            active={filter || !!module[0]}
            onPress={() => setFilter(!filter)}
          />
        </View>
        {filter ? (
          <Card>
            <Picker
              label="Module"
              placeholder="All modules"
              selected={module}
              choices={[{ id: "", name: "All modules" }, ...(modules.data || [])]}
              change={setModule}
            />
          </Card>
        ) : null}
        {module[0] && !filter ? (
          <Button
            small
            label={modules.data?.find((m) => m.id === module[0])?.name || "Module filter"}
            icon="close"
            onPress={() => setModule([])}
          />
        ) : null}
      </View>
      {!columns ? (
        <Load error={states.error} retry={refresh} />
      ) : !columns.length ? (
        <Empty title="No board columns" />
      ) : (
        <FlatList
          ref={board}
          horizontal
          contentInsetAdjustmentBehavior="never"
          keyboardShouldPersistTaps="handled"
          data={columns}
          keyExtractor={(s) => s.id}
          snapToInterval={width}
          decelerationRate="fast"
          contentContainerStyle={{ paddingHorizontal: 9 }}
          initialNumToRender={2}
          windowSize={4}
          showsHorizontalScrollIndicator={false}
          renderItem={renderColumn}
        />
      )}
      <Modal
        visible={!!selected}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSelected(undefined)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: c.background }}>
          <View style={[ui.inset, ui.stack]}>
            <Heading title="Move to" right={<Button label="Cancel" small onPress={() => setSelected(undefined)} />} />
            <Body lines={2}>{selected?.name}</Body>
          </View>
          <FlatList data={columns || []} keyExtractor={(s) => s.id} renderItem={renderDestination} />
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

const Destination = memo(function Destination({
  state,
  current,
  disabled,
  move,
}: {
  state: State;
  current: boolean;
  disabled: boolean;
  move: (state: State) => void;
}) {
  return (
    <Row
      title={state.name}
      left={<Icon name="ellipse" color={state.color} size={14} />}
      selected={current}
      disabled={disabled || current}
      onPress={() => move(state)}
    />
  );
});

const noModules: Module[] = [];
function Column({
  project,
  people,
  state,
  modules = noModules,
  width,
  query,
  filter,
  move,
  add,
}: {
  project: Project;
  state: State;
  people: ReadonlyMap<string, Person>;
  modules?: Module[];
  width: number;
  query: string;
  filter: string;
  move: (issue: Issue) => void;
  add: (state: string) => void;
}) {
  const { team, refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const focused = useIsFocused();
  const rows = useInfiniteQuery({
    enabled: focused,
    queryKey: ["board", team.me, project.id, state.id, query, filter],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({ per_page: "40", order_by: "-updated_at", state: state.id });
      if (pageParam) params.set("cursor", pageParam);
      if (query) params.set("name", query);
      if (filter) params.set("module", filter);
      return request<IssuePage>(projectRoot(project.id) + "issues/?" + params.toString(), { signal });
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
    ({ item }: { item: Issue }) => (
      <WorkItem item={item} project={project} modules={modules} people={people} move={move} />
    ),
    [project, modules, people, move]
  );
  return (
    <View style={{ width, paddingHorizontal: 5, gap: 7 }}>
      <View style={ui.row}>
        <Icon name="ellipse" color={state.color} size={13} />
        <View style={ui.flex}>
          <Body strong lines={1}>
            {state.name}
          </Body>
        </View>
        {issues ? (
          <Caption>
            {issues.length}
            {rows.hasNextPage ? "+" : ""}
          </Caption>
        ) : null}
        <IconButton label={"Add to " + state.name} icon="add" onPress={() => add(state.id)} />
      </View>
      {!issues ? (
        <Load error={rows.error} retry={refresh} />
      ) : (
        <FlatList
          data={issues}
          keyExtractor={(issue) => issue.id}
          {...pull}
          contentInsetAdjustmentBehavior="never"
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: 10, paddingBottom: 32 }}
          ListEmptyComponent={<Empty title="No items" icon="albums-outline" />}
          ListFooterComponent={
            rows.hasNextPage ? (
              <Button label="Load more" busy={rows.isFetchingNextPage} onPress={() => void rows.fetchNextPage()} />
            ) : undefined
          }
          renderItem={renderIssue}
        />
      )}
    </View>
  );
}

const WorkItem = memo(function WorkItem({
  item,
  project,
  modules,
  people,
  move,
}: {
  item: Issue;
  project: Project;
  modules: Module[];
  people: ReadonlyMap<string, Person>;
  move: (issue: Issue) => void;
}) {
  const router = useRouter();
  const c = useColors();
  const owners = (item.assignee_ids ?? []).map((id) => people.get(id)).filter((owner) => owner !== undefined);
  const moveItem = () => move(item);
  return (
    <Card>
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Hold to move this item"
        onLongPress={moveItem}
        onPress={() => router.push(issueRoute(project.id, item.id))}
        style={({ pressed }) => [ui.inset, ui.compact, { backgroundColor: pressed ? c.tint : c.surface }]}
      >
        <Caption>
          {project.identifier}-{item.sequence_id}
          {item.priority !== "none" ? " · " + item.priority : ""}
        </Caption>
        <Body strong lines={3}>
          {itemTitle(item, modules)}
        </Body>
        <View style={ui.row}>
          {owners.slice(0, 3).map((p) => (
            <Avatar key={p.id} size={24} person={p} />
          ))}
          <View style={ui.flex}>
            <Caption lines={1}>{owners.length ? owners.map((p) => p.name).join(", ") : "Unassigned"}</Caption>
          </View>
          <IconButton icon="arrow-forward-circle-outline" label="Move work item" onPress={moveItem} />
        </View>
      </Pressable>
    </Card>
  );
});
