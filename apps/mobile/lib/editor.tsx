/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Alert } from "react-native";
import { failure, request } from "./api";
import type { Issue, Module, State } from "./contracts";
import { itemRoot, projectRoot } from "./deployment";
import { description } from "./logic";
import { Picker } from "./picker";
import { useAction, useRead, useSession } from "./session";
import { Button, Caption, Card, Field, Load } from "./ui";

export function Editor({
  project,
  item,
  state,
  moduleId,
  onSave,
  cancel,
}: {
  project: string;
  item?: Issue;
  state?: string;
  moduleId?: string;
  onSave: (id: string) => void;
  cancel: () => void;
}) {
  const { team, offline, refresh } = useSession();
  const [name, setName] = useState(item?.name || "");
  const [details, setDetails] = useState("");
  const [selected, setSelected] = useState(item?.state_id || state || "");
  const [priority, setPriority] = useState(item?.priority || "none");
  const [assignees, setAssignees] = useState(item?.assignee_ids || []);
  const states = useRead<State[]>(projectRoot(project) + "states/");
  const modules = useRead<Module[]>(projectRoot(project) + "modules/", !!moduleId);
  const selectedModule = moduleId ? modules.data?.find((m) => m.id === moduleId) : undefined;
  const choices = team.people
    .filter((p) => p.projects.includes(project))
    .map((p) => ({ id: p.id, name: p.name, detail: p.role }));
  const save = useAction(async () => {
    const body: Record<string, unknown> = {};
    if (name.trim() !== item?.name) body.name = name.trim();
    if (priority !== item?.priority) body.priority = priority;
    if (selected && selected !== item?.state_id) body.state_id = selected;
    if (assignees.join() !== (item?.assignee_ids || []).join()) body.assignee_ids = assignees;
    if (!item && details.trim()) body.description_html = description(details);
    if (item) {
      if (Object.keys(body).length) await request(itemRoot(project, item.id), { method: "PATCH", body });
      onSave(item.id);
    } else {
      const result = await request<Issue>(projectRoot(project) + "issues/", { body });
      if (selectedModule) {
        // The create endpoint does not accept module_ids. Never repeat a successful
        // creation if the separate membership operation fails.
        try {
          await request(projectRoot(project) + "modules/" + selectedModule.id + "/issues/", {
            body: { issues: [result.id] },
          });
        } catch (error) {
          Alert.alert(
            "Work item created",
            "Couldn’t confirm it was added to " + selectedModule.name + ". " + failure(error)
          );
        }
      }
      onSave(result.id);
    }
  });
  return (
    <Card pad>
      {moduleId ? (
        !modules.data ? (
          <Load error={modules.error} retry={refresh} />
        ) : (
          <Caption>
            {selectedModule
              ? "Module · " + selectedModule.name
              : "Module unavailable. Go back and select a different module."}
          </Caption>
        )
      ) : null}
      <Field value={name} onChangeText={setName} label="Title" placeholder="What needs to happen?" maxLength={255} />
      {!item ? (
        <Field multiline label="Description" autoCorrect value={details} onChangeText={setDetails} maxLength={12000} />
      ) : null}
      {states.data ? (
        <Picker
          label="State"
          selected={[selected]}
          choices={states.data.filter((s) => s.group !== "triage")}
          change={(v) => setSelected(v[0])}
          placeholder="Project default"
        />
      ) : (
        <Load error={states.error} retry={refresh} />
      )}
      <Picker
        label="Priority"
        selected={[priority]}
        choices={["none", "low", "medium", "high", "urgent"].map((id) => ({
          id,
          name: id.charAt(0).toUpperCase() + id.slice(1),
        }))}
        change={(v) => setPriority(v[0])}
      />
      {choices.length ? (
        <Picker
          multiple
          label="Assignees"
          selected={assignees}
          choices={choices}
          change={setAssignees}
          placeholder="Unassigned"
        />
      ) : (
        <Caption>Assignment requires a visible project roster.</Caption>
      )}
      <Button
        label={item ? "Save changes" : "Create work item"}
        variant="primary"
        busy={save.busy}
        disabled={offline || !name.trim() || (!!moduleId && !selectedModule)}
        onPress={() => save.run()}
      />
      <Button label="Cancel" variant="quiet" onPress={cancel} disabled={save.busy} />
    </Card>
  );
}
