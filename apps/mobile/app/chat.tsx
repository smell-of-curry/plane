/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { InfiniteData } from "@tanstack/react-query";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { FlatList, Keyboard, KeyboardAvoidingView, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { denied, request, teamPost } from "../lib/api";
import type { ComposerHandle } from "../lib/composer";
import { Composer } from "../lib/composer";
import type { History, Message, Room } from "../lib/contracts";
import { teamRoot } from "../lib/deployment";
import { chronologicalMessages, isId, issueRoute, nearLatest, visibleName } from "../lib/logic";
import { MessageActions, MessageRow } from "../lib/message";
import { useAction, useSession } from "../lib/session";
import { Button, Caption, Empty, Field, IconButton, Load, ui, useColors } from "../lib/ui";

export default function Chat() {
  const { room, message } = useLocalSearchParams<{ room: string; message?: string }>();
  const { team, refreshTeam } = useSession();
  const entry = team.rooms.find((r) => r.id === room);
  useEffect(() => {
    if (isId(room) && !entry) void refreshTeam();
  }, [room, entry, refreshTeam]);
  if (!isId(room) || !entry)
    return (
      <Empty
        title="Conversation unavailable"
        hint="Check your membership or try again."
        action={<Button label="Refresh" onPress={refreshTeam} />}
      />
    );
  const anchor = Number(message);
  return (
    <Conversation
      key={entry.id}
      room={entry}
      initialMessage={Number.isSafeInteger(anchor) && anchor > 0 ? anchor : 0}
    />
  );
}

function Conversation({ room, initialMessage }: { room: Room; initialMessage: number }) {
  const { team, refresh, refreshTeam, offline, active } = useSession(),
    router = useRouter(),
    focused = useIsFocused(),
    c = useColors(),
    insets = useSafeAreaInsets(),
    headerHeight = useHeaderHeight(),
    client = useQueryClient();
  const [anchor, setAnchor] = useState(initialMessage);
  const [keyboard, setKeyboard] = useState(() => Keyboard.isVisible());
  const composer = useRef<ComposerHandle>(null);
  const [action, setAction] = useState<{ id: number; form: "menu" | "answer" }>();
  const [menu, setMenu] = useState(false),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState("");
  const [lastVisible, setLastVisible] = useState(0);
  const list = useRef<FlatList<Message>>(null);
  const ack = useRef(0);
  const jumped = useRef(0);
  const following = useRef(!initialMessage);
  const retries = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setKeyboard(true));
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setKeyboard(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  useEffect(() => {
    retries.current = 0;
    return () => clearTimeout(retry.current);
  }, [anchor, query]);
  const path = "rooms/" + room.id + "/";
  const history = useInfiniteQuery({
    queryKey: ["messages", team.me, room.id, query, anchor],
    initialPageParam: 0,
    enabled: focused,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (pageParam) params.set("before", String(pageParam));
      else if (anchor) params.set("around", String(anchor));
      if (query) params.set("q", query);
      return request<History>(teamRoot + path + "messages/?" + params.toString(), { signal });
    },
    getNextPageParam: (page) => (page.more ? page.messages[0]?.id : undefined),
  });
  const messages = useMemo(() => chronologicalMessages(history.data?.pages || []), [history.data]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const selected = action && byId.get(action.id);
  const latest = messages[messages.length - 1]?.id || 0;
  const settings = useAction<object>(
    async (value) => {
      await teamPost(path, value);
      await refreshTeam();
    },
    { refresh: false }
  );
  const onViewable = useRef(({ viewableItems }: { viewableItems: readonly { item: Message }[] }) =>
    setLastVisible(viewableItems[viewableItems.length - 1]?.item.id ?? 0)
  );
  const config = useRef({ itemVisiblePercentThreshold: 1, minimumViewTime: 350 });
  const reading = focused && active && !offline && !anchor && !query && !!latest && lastVisible === latest;
  useEffect(() => {
    if (!reading || ack.current >= latest) return;
    ack.current = latest;
    void teamPost(path, { read: latest })
      .then(() => (room.unread > 0 ? refreshTeam() : undefined))
      .catch(() => {
        ack.current = 0;
      });
  }, [reading, latest, path, refreshTeam, room.unread]);
  useEffect(() => {
    if (!anchor || jumped.current === anchor) return;
    const position = messages.findIndex((m) => m.id === anchor);
    if (position < 0) return;
    const timer = setTimeout(() => {
      list.current?.scrollToIndex({ index: position, animated: false, viewPosition: 0.5 });
      jumped.current = anchor;
    }, 100);
    return () => clearTimeout(timer);
  }, [messages, anchor]);
  useEffect(() => {
    // A cached search or deep link can have the same content height as the live
    // page, so returning to the conversation needs an explicit scroll as well.
    if (!anchor && !query && following.current && latest) {
      const frame = requestAnimationFrame(() => list.current?.scrollToEnd({ animated: false }));
      return () => cancelAnimationFrame(frame);
    }
  }, [anchor, query, latest]);
  function trackPosition({ nativeEvent: event }: NativeSyntheticEvent<NativeScrollEvent>) {
    following.current = nearLatest(event.contentSize.height, event.layoutMeasurement.height, event.contentOffset.y);
  }
  function followLatest() {
    if (following.current && !anchor && !query) list.current?.scrollToEnd({ animated: false });
  }
  function newest() {
    following.current = true;
    setSearch("");
    setQuery("");
    setAnchor(0);
    setMenu(false);
    jumped.current = 0;
    if (!anchor && !query) list.current?.scrollToEnd({ animated: true });
  }
  function sent(message: Message) {
    // Append the server-confirmed message without blocking the composer on a
    // second request, or forcing a reload of every other tab.
    const key = ["messages", team.me, room.id, "", 0];
    // Only the live timeline should receive a new message. Invalidate searches
    // and historical views so they are fresh the next time they are opened.
    void client.invalidateQueries({
      queryKey: ["messages", team.me, room.id],
      predicate: (cached) => !!cached.queryKey[3] || !!cached.queryKey[4],
      refetchType: "none",
    });
    // A request started before the send could otherwise overwrite its result.
    const fetching = client.isFetching({ queryKey: key, exact: true }) > 0;
    if (fetching) void client.cancelQueries({ queryKey: key, exact: true });
    client.setQueryData<InfiniteData<History>>(key, (previous) => {
      if (!previous?.pages.length) return previous;
      const [page, ...earlier] = previous.pages;
      const updated = { ...page, messages: [...page.messages.filter((m) => m.id !== message.id), message] };
      return { ...previous, pages: [updated, ...earlier] };
    });
    newest();
    if (fetching) void client.invalidateQueries({ queryKey: key, exact: true });
    void refreshTeam();
  }
  if (denied(history.error)) return <Empty title="Conversation unavailable" />;
  const peer = room.kind === "direct" ? room.members.find((id) => id !== team.me) : undefined;
  return (
    <KeyboardAvoidingView
      style={[ui.flex, { backgroundColor: c.surface, paddingLeft: insets.left, paddingRight: insets.right }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={headerHeight}
    >
      <Stack.Screen
        options={{
          title: visibleName(room, team),
          headerRight: () => (
            <IconButton
              icon={menu ? "close" : "options-outline"}
              active={menu}
              label="Conversation options"
              onPress={() => {
                Keyboard.dismiss();
                setMenu(!menu);
              }}
            />
          ),
        }}
      />
      {menu ? (
        <View style={[ui.inset, ui.stack, { backgroundColor: c.background }]}>
          <Field
            value={search}
            onChangeText={setSearch}
            maxLength={200}
            returnKeyType="search"
            placeholder="Search this conversation"
            onSubmitEditing={() => {
              following.current = !search.trim();
              setQuery(search.trim());
              setAnchor(0);
              setMenu(false);
            }}
          />
          <View style={ui.wrap}>
            <Button
              small
              label={room.pinned ? "Unpin" : "Pin"}
              disabled={offline || settings.busy}
              onPress={() => settings.run({ pinned: !room.pinned })}
            />
            <Button
              small
              label={room.muted ? "Unmute" : "Mute"}
              disabled={offline || settings.busy}
              onPress={() => settings.run({ muted: !room.muted })}
            />
            {room.kind === "group" && room.can_manage ? (
              <Button small label="Group" onPress={() => router.push("/group?room=" + room.id)} />
            ) : null}
            {peer ? <Button small label="Profile" onPress={() => router.push("/profile?user=" + peer)} /> : null}
            {room.project_id ? (
              <Button
                small
                label={room.issue_id ? "Work item" : "Board"}
                onPress={() =>
                  router.push(
                    room.issue_id ? issueRoute(room.project_id!, room.issue_id) : "/board?project=" + room.project_id
                  )
                }
              />
            ) : null}
          </View>
          <Caption lines={2}>
            {team.people
              .filter((p) => room.members.includes(p.id))
              .map((p) => p.name)
              .join(", ")}
          </Caption>
        </View>
      ) : null}
      {anchor || query ? <Button label="Back to latest messages" small icon="arrow-down" onPress={newest} /> : null}
      {!history.data ? (
        <View style={ui.flex}>
          <Load error={history.error} retry={refresh} />
        </View>
      ) : (
        <>
          <FlatList
            ref={list}
            style={ui.flex}
            data={messages}
            contentInsetAdjustmentBehavior="never"
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            onScrollBeginDrag={() => {
              following.current = false;
            }}
            onScrollEndDrag={trackPosition}
            onMomentumScrollEnd={trackPosition}
            onContentSizeChange={followLatest}
            onLayout={followLatest}
            keyExtractor={(m) => String(m.id)}
            initialNumToRender={15}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            onViewableItemsChanged={onViewable.current}
            viewabilityConfig={config.current}
            onScrollToIndexFailed={({ index, averageItemLength }) => {
              if (!anchor || retries.current++ >= 3) return;
              list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
              clearTimeout(retry.current);
              retry.current = setTimeout(() => {
                if (index < messages.length) list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
              }, 180);
            }}
            ListEmptyComponent={
              <Empty title={query ? "No matching messages" : "Start the conversation"} icon="chatbubble-outline" />
            }
            ListHeaderComponent={
              history.hasNextPage ? (
                <Button
                  variant="quiet"
                  label="Earlier messages"
                  busy={history.isFetchingNextPage}
                  onPress={() => {
                    following.current = false;
                    void history.fetchNextPage();
                  }}
                />
              ) : undefined
            }
            renderItem={({ item }) => (
              <MessageRow
                message={item}
                parent={item.parent_id ? byId.get(item.parent_id) : undefined}
                show={(form) => setAction({ id: item.id, form })}
                highlight={anchor === item.id}
                jump={(id) => {
                  following.current = false;
                  setQuery("");
                  setAnchor(id);
                  jumped.current = 0;
                }}
                reply={() => composer.current?.reply(item.id)}
              />
            )}
          />
          {!anchor && !query && room.unread > 0 && latest !== lastVisible ? (
            <Button small label={room.unread + " unread · Latest"} icon="arrow-down" onPress={newest} />
          ) : null}
          {selected && !selected.deleted && action ? (
            <MessageActions
              room={room}
              message={selected}
              initial={action.form}
              close={() => setAction(undefined)}
              reply={() => composer.current?.reply(selected.id)}
            />
          ) : null}
        </>
      )}
      <View style={{ paddingBottom: keyboard ? 6 : Math.max(6, insets.bottom) }}>
        <Composer room={room} replies={messages} ref={composer} sent={sent} />
      </View>
    </KeyboardAvoidingView>
  );
}
