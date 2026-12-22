/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useLocalSearchParams, useRouter } from "expo-router";
import { Editor } from "../lib/editor";
import { isId, issueRoute } from "../lib/logic";
import { useSession } from "../lib/session";
import { Empty, Screen, Section } from "../lib/ui";

export default function Create() {
  const { project, state, module } = useLocalSearchParams<{ project: string; state?: string; module?: string }>();
  const router = useRouter(),
    { team } = useSession();
  const info = team.projects.find((p) => p.id === project);
  if (!info) return <Empty title="Project unavailable" />;
  return (
    <Screen keyboard>
      <Section title={info.name} />
      <Editor
        project={project}
        state={isId(state) ? state : undefined}
        moduleId={isId(module) ? module : undefined}
        onSave={(id) => router.replace(issueRoute(project, id))}
        cancel={() => router.back()}
      />
    </Screen>
  );
}
