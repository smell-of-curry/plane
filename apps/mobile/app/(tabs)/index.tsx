/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useIsFocused, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { teamPost } from "../../lib/api";
import type { Feed } from "../../lib/contracts";
import { teamRoot } from "../../lib/deployment";
import { DeviceAlerts } from "../../lib/device-alerts";
import { compareRooms } from "../../lib/logic";
import { ActivityCard, Conversation, Offline, SettingsButton } from "../../lib/overview";
import { Picker } from "../../lib/picker";
import { useAction, useRead, useSession } from "../../lib/session";
import { Button, Caption, Card, Empty, Field, Heading, Load, Row, Screen, Section, ui } from "../../lib/ui";

export default function Home() {
  const { team, refresh, active, offline } = useSession(),
    router = useRouter(),
    focused = useIsFocused();
  const { data, error } = useRead<Feed>(teamRoot + "feed/");
  const [writing, setWriting] = useState(false);
  const [project, setProject] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(15);
  const seen = useRef<string | null | undefined>(undefined);
  const acknowledged = useRef<string | undefined>(undefined);
  const write = useAction(async () => {
    await teamPost("feed/", { text: text.trim(), project_id: project[0] });
    setText("");
    setWriting(false);
  });
  useEffect(() => {
    if (!focused) {
      seen.current = undefined;
      return;
    }
    if (!data || !active || offline) return;
    if (seen.current === undefined) seen.current = data.last_visit;
    const post = data.posts[0];
    if (!post || acknowledged.current === post.id || (data.last_visit && data.last_visit >= post.created_at)) return;
    acknowledged.current = post.id;
    void teamPost("feed/", { seen: true }).catch(() => {
      if (acknowledged.current === post.id) acknowledged.current = undefined;
    });
  }, [focused, active, data, offline]);
  const unread = team.rooms.filter((room) => room.unread > 0 && !room.muted);
  unread.sort(compareRooms);
  const attention = team.requests.length + (team.alerts?.length || 0);
  const posts = data?.posts.filter((p) => team.projects.some((entry) => entry.id === p.project_id));
  return (
    <Screen tab refresh={refresh} keyboard>
      <Heading title="Home" right={<SettingsButton />} />
      <Offline />
      <DeviceAlerts />
      {attention || unread.length ? (
        <Card>
          {attention ? (
            <Row
              title={attention === 1 ? "1 item needs your attention" : attention + " items need your attention"}
              onPress={() => router.push("/work")}
            />
          ) : null}
          {unread.slice(0, 3).map((room) => (
            <Conversation key={room.id} room={room} />
          ))}
          {unread.length > 3 ? <Row title="All conversations" onPress={() => router.push("/people")} /> : null}
        </Card>
      ) : null}
      <Section
        title="Team updates"
        action={
          team.projects.length ? (
            <Button
              label={writing ? "Close" : "Post an update"}
              icon={writing ? "close" : "add"}
              small
              onPress={() => setWriting(!writing)}
            />
          ) : null
        }
      />
      {writing ? (
        <Card pad>
          <Picker
            label="Audience"
            placeholder="Choose a project"
            choices={team.projects}
            selected={project}
            change={setProject}
          />
          <Field
            placeholder="What changed? What’s next?"
            multiline
            value={text}
            autoCorrect
            maxLength={4000}
            onChangeText={setText}
          />
          <Caption>Visible to people with access to the project.</Caption>
          <Button
            label="Share update"
            busy={write.busy}
            onPress={() => write.run()}
            variant="primary"
            disabled={offline || !text.trim() || !team.projects.some((p) => p.id === project[0])}
          />
        </Card>
      ) : null}
      {!posts ? (
        <Load error={error} retry={refresh} />
      ) : !posts.length ? (
        <Empty title="No project updates yet" hint="New work and shared updates will appear here." />
      ) : (
        <View style={ui.stack}>
          {posts.slice(0, limit).map((post) => {
            const since = seen.current === undefined ? data?.last_visit : seen.current;
            return <ActivityCard key={post.id} post={post} fresh={!!since && post.created_at > since} />;
          })}
          {posts.length > limit ? <Button label="Earlier updates" onPress={() => setLimit(limit + 20)} /> : null}
        </View>
      )}
    </Screen>
  );
}
