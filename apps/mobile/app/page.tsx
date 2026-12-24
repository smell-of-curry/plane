/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Linking } from "react-native";
import { apiRoot, origin, slug } from "../lib/deployment";
import { externalRoute, isId } from "../lib/logic";
import { projectPagesPath, safeOpenUrl, type ProjectPage } from "../lib/links";
import { useRead, useSession } from "../lib/session";
import { Caption, Card, Empty, IconButton, Load, Screen } from "../lib/ui";
import { PageReader } from "../lib/page-reader";
import { LivePageEditor } from "../lib/live-page-editor";

export default function Page() {
  const { project, page } = useLocalSearchParams<{project: string; page: string}>();
  const { team } = useSession();
  if (!isId(project) || !isId(page) || !team.projects.some((row) => row.id === project))
    return <Empty title="Page unavailable" />;
  return <PageDetail key={page} project={project} page={page} />;
}

function PageDetail({ project, page }: { project: string; page: string }) {
  const { team, demo, offline, refresh } = useSession();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const path = projectPagesPath(slug, project) + page + "/";
  const { data, error } = useRead<ProjectPage & {description_html: string}>(path + "?track_visit=false");
  const access = useRead<{read_only: boolean; project_id: string}>(apiRoot + "pages/" + page + "/live-access/?action=view", !!data && !demo);
  const name = data?.name || "Untitled";
  const canEdit = !demo && !data?.is_locked && !data?.archived_at && access.data?.read_only === false && access.data.project_id === project;
  function open(raw: string) {
    try {
      const url = new URL(raw, origin);
      if (url.origin === origin) {
        const route = externalRoute(url.href, {origin, slug}, "");
        if (route !== "/") return router.push(route);
      }
      const href = safeOpenUrl(url.href);
      if (href && !demo) void Linking.openURL(href).catch(() => Alert.alert("Couldn’t open link"));
    } catch {
      Alert.alert("Invalid link");
    }
  }
  if (!data) return <Load error={error} retry={refresh} />;
  if (data.id !== page || data.node_type === "folder") return <Empty title="Page unavailable" />;
  if (editing && canEdit) return <LivePageEditor project={project} page={page} path={path} user={team.me} onClose={() => setEditing(false)} />;
  return (
    <Screen refresh={refresh}>
      <Stack.Screen options={{
        title: name,
        headerRight: () => canEdit ? <IconButton label="Edit page" icon="pencil-outline" disabled={offline} onPress={() => setEditing(true)} /> : null,
      }} />
      <Caption>{data.archived_at ? "Archived" : data.is_locked ? "Locked" : demo || access.data?.read_only ? "Read only" : data.access ? "Private page" : "Project page"}</Caption>
      <Card pad>
        <PageReader html={data.description_html || ""} onLink={open} />
      </Card>
    </Screen>
  );
}
