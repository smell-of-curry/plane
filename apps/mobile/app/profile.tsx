/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useLocalSearchParams, useRouter } from "expo-router";
import { Alert, View } from "react-native";
import { teamPost } from "../lib/api";
import type { Profile } from "../lib/contracts";
import { teamRoot } from "../lib/deployment";
import { isId } from "../lib/logic";
import { ActivityCard, loadPersonInfo, useConversation, WorkRow } from "../lib/overview";
import { useAction, useRead, useSession } from "../lib/session";
import { Avatar, Body, Button, Caption, Card, Empty, Load, Row, Screen, Section, ui } from "../lib/ui";

export default function Person() {
  const { user } = useLocalSearchParams<{ user: string }>();
  const { team, refresh, offline } = useSession(),
    router = useRouter();
  const chat = useConversation();
  const person = team.people.find((p) => p.id === user);
  const { data, error, isRefetching } = useRead<Profile>(teamRoot + "profile/" + user + "/", isId(user) && !!person);
  const pause = useAction<boolean>((paused) => teamPost("agents/" + user + "/", { paused }));
  if (!person) return <Empty title="Member unavailable" />;
  const projects = team.projects.filter((p) => person.projects.includes(p.id));
  const owner = team.people.find((member) => member.id === person.owner);
  const self = team.me === person.id;
  return (
    <Screen refresh={refresh} busy={isRefetching}>
      <Card pad>
        <View style={ui.row}>
          <Avatar person={person} size={57} />
          <View style={ui.flex}>
            <Body strong>{person.name}</Body>
            <Caption>{loadPersonInfo(person)}</Caption>
          </View>
        </View>
        {person.focus ? <Body>{person.focus}</Body> : null}
        {person.skills ? <Caption>{person.skills}</Caption> : null}
        <Caption>
          {person.timezone}
          {person.backup ? " · Backup " + person.backup : ""}
        </Caption>
        {person.automated ? (
          <View style={ui.compact}>
            <Caption>Managed by {owner?.name || "workspace admins"}</Caption>
            <Body>{person.permissions ? person.permissions.split(",").join(" · ") : "No active permissions"}</Body>
          </View>
        ) : null}
        {self ? (
          <Button label="Edit your profile" icon="person-circle-outline" onPress={() => router.push("/preferences")} />
        ) : (
          <Button
            variant="primary"
            label="Message"
            icon="chatbubble-outline"
            busy={chat.busy}
            disabled={offline}
            onPress={() => chat.run({ kind: "direct", members: [person.id] })}
          />
        )}
        {person.automated && team.admin ? (
          <Button
            label={person.paused ? "Resume agent" : "Pause agent"}
            busy={pause.busy}
            disabled={offline}
            onPress={() =>
              Alert.alert(
                (person.paused ? "Resume " : "Pause ") + person.name + "?",
                "This affects the agent across the workspace.",
                [
                  { text: "Cancel", style: "cancel" },
                  { text: "Confirm", onPress: () => pause.run(!person.paused) },
                ]
              )
            }
          />
        ) : null}
      </Card>
      {projects.length ? (
        <>
          <Section title="Shared projects" />
          <Card>
            {projects.map((p) => (
              <Row key={p.id} title={p.name} onPress={() => router.push("/project?project=" + p.id)} />
            ))}
          </Card>
        </>
      ) : null}
      {!data ? (
        <Load error={error} retry={refresh} />
      ) : (
        <>
          <Section title="Current work" />
          {data.work.length ? (
            <Card>
              {data.work
                .filter((item) => team.projects.some((p) => p.id === item.project_id))
                .map((item) => (
                  <WorkRow key={item.id} item={item} />
                ))}
            </Card>
          ) : (
            <Caption>No current assignments in shared projects.</Caption>
          )}
          {data.activity.length ? <Section title="Recent activity" /> : null}
          {data.activity.map((post) => (
            <ActivityCard key={post.id} post={post} />
          ))}
        </>
      )}
    </Screen>
  );
}
