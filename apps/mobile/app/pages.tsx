/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { request } from "../lib/api";
import { slug } from "../lib/deployment";
import { description, isId } from "../lib/logic";
import { pageRoute, projectPagesPath, type ProjectPage } from "../lib/links";
import { PageTree } from "../lib/page-tree";
import { useAction, useSession } from "../lib/session";
import { Button, Caption, Card, Empty, Field, Screen, ui } from "../lib/ui";

export default function Pages() {
  const { project } = useLocalSearchParams<{project:string}>();
  const { team, offline, demo } = useSession();
  const router = useRouter();
  const [creating, setCreating] = useState<{parent?:ProjectPage}>();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  function open(row: ProjectPage) {
    const route = pageRoute(project, row.id);
    if (route) router.push(route);
  }
  const save = useAction(async () => {
    const page = await request<ProjectPage>(projectPagesPath(slug, project), { body: {
      name: title.trim(), parent: creating?.parent?.id || null, access: creating?.parent?.access ?? 0,
      description_html: description(notes),
    }});
    setCreating(undefined);
    setTitle("");
    setNotes("");
    open(page);
  });
  const info = team.projects.find((p) => p.id === project);
  if (!info || !isId(project)) return <Empty title="Project unavailable" />;
  return (
    <SafeAreaView edges={["left", "right", "bottom"]} style={ui.flex}>
      <Stack.Screen options={{title: creating ? "New page" : "Pages"}} />
      {creating ? <Screen keyboard>
        <Card pad>
          <Caption>{creating.parent?.name || info.name} · {creating.parent?.access ? "Private" : "Shared with project"}</Caption>
          <Field label="Title" autoFocus value={title} onChangeText={setTitle} maxLength={255} placeholder="Page title" />
          <Field label="Notes" multiline value={notes} onChangeText={setNotes} maxLength={30000} placeholder="Write the plan or testing instructions" />
          <Button label="Create page" variant="primary" disabled={offline || !title.trim()} busy={save.busy} onPress={() => save.run()} />
          <Button label="Cancel" variant="quiet" disabled={save.busy} onPress={() => setCreating(undefined)} />
        </Card>
      </Screen> : <PageTree project={project} onPage={open} onCreate={demo || offline ? undefined : (parent) => setCreating({parent})} />}
    </SafeAreaView>
  );
}
