/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useState } from "react";
import { Offline, SettingsButton, useConversation } from "../../lib/overview";
import { useSession } from "../../lib/session";
import { Card, Empty, Field, Heading, Icon, IconButton, Row, Screen } from "../../lib/ui";

export default function Projects() {
  const { team, refresh } = useSession(),
    router = useRouter();
  const [search, setSearch] = useState("");
  const chat = useConversation();
  const projects = team.projects
    .filter((p) => (p.name + " " + p.identifier).toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Screen tab refresh={refresh}>
      <Heading title="Projects" right={<SettingsButton />} />
      <Offline />
      <Field value={search} onChangeText={setSearch} placeholder="Find a project" clearButtonMode="while-editing" />
      {projects.length ? (
        <Card>
          {projects.map((project) => (
            <Row
              key={project.id}
              title={project.name}
              subtitle={project.identifier}
              left={<Icon name="grid-outline" />}
              onPress={() => router.push("/project?project=" + project.id)}
              right={
                <IconButton
                  icon="chatbubbles-outline"
                  label={"Open " + project.name + " team chat"}
                  disabled={chat.busy}
                  onPress={() => chat.run({ kind: "project", project_id: project.id })}
                />
              }
            />
          ))}
        </Card>
      ) : (
        <Empty title="No matching projects" />
      )}
    </Screen>
  );
}
