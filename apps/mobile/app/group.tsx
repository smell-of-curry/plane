/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ensureRoom, teamPost } from "../lib/api";
import type { Room } from "../lib/contracts";
import { roomRoute } from "../lib/logic";
import { loadPersonInfo } from "../lib/overview";
import { Picker } from "../lib/picker";
import { useAction, useSession } from "../lib/session";
import { Avatar, Button, Caption, Card, Empty, Field, Row, Screen, Section } from "../lib/ui";

export default function Group() {
  const { room } = useLocalSearchParams<{ room?: string }>();
  const { team, offline } = useSession(),
    router = useRouter();
  const current = team.rooms.find((r) => r.id === room && r.kind === "group");
  const [name, setName] = useState(current?.name || "");
  const [members, setMembers] = useState(current?.members.filter((id) => id !== team.me) || []);
  const choices = team.people
    .filter((p) => p.id !== team.me && (!current?.project_id || p.projects.includes(current.project_id)))
    .map((p) => ({ ...p, detail: loadPersonInfo(p) }));
  const save = useAction(async () => {
    if (current) {
      await teamPost<Room>("rooms/" + current.id + "/", { name: name.trim(), members });
      router.back();
    } else {
      const created = await ensureRoom({ kind: "group", name: name.trim(), members });
      router.replace(roomRoute(created.id));
    }
  });
  if (room && !current) return <Empty title="Group unavailable" />;
  if (current && !current.can_manage) return <Empty title="Only the group owner can edit membership." />;
  return (
    <Screen keyboard>
      <Stack.Screen options={{ title: current ? "Edit group" : "New group" }} />
      <Field
        label="Group name"
        placeholder="Give the conversation a name"
        maxLength={140}
        value={name}
        onChangeText={setName}
      />
      <Card>
        <Picker
          multiple
          label="Participants"
          choices={choices}
          selected={members}
          change={setMembers}
          placeholder="People and agents"
        />
      </Card>
      <Section title={"Members · " + (members.length + 1)} />
      <Card>
        {team.people
          .filter((p) => p.id === team.me || members.includes(p.id))
          .map((p) => (
            <Row
              key={p.id}
              title={p.name + (p.id === team.me ? " (you)" : "")}
              left={<Avatar person={p} />}
              subtitle={loadPersonInfo(p)}
            />
          ))}
      </Card>
      <Caption>
        {current ? "Only the group owner can edit membership. " : ""}New participants can read the conversation history.
      </Caption>
      <Button
        label={current ? "Save group" : "Start group"}
        variant="primary"
        busy={save.busy}
        onPress={() => save.run()}
        disabled={offline || !name.trim() || !members.length || members.some((id) => !choices.some((p) => p.id === id))}
      />
    </Screen>
  );
}
