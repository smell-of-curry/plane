/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Alert } from "react-native";
import { PlaneError, failure, request } from "./api";
import type { Issue, Module, State } from "./contracts";
import {
  archivedCyclesPath,
  cycleArchived,
  cycleAssignBody,
  cycleChoices,
  cycleCompleted,
  cycleIssuePath,
  cycleIssuesPath,
  cyclesPath,
  issueCycleId,
  mergeCycles,
  planCycleChange,
  readCycles,
} from "./cycles";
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
  const [cycle, setCycle] = useState(issueCycleId(item));
  const states = useRead<State[]>(projectRoot(project) + "states/");
  const modules = useRead<Module[]>(projectRoot(project) + "modules/", !!moduleId);
  const root = projectRoot(project);
  const cycleRows = useRead<unknown>(cyclesPath(root), !!item);
  const archivedRows = useRead<unknown>(archivedCyclesPath(root), !!item);
  const activeCycles = cycleRows.data !== undefined ? readCycles(cycleRows.data, project) : undefined;
  const cycles = item
    ? mergeCycles(
        activeCycles,
        archivedRows.data !== undefined
          ? readCycles(archivedRows.data, project) || []
          : archivedRows.error
            ? []
            : undefined
      )
    : undefined;
  const cycleError =
    cycleRows.error ||
    (cycleRows.data !== undefined && !activeCycles ? new PlaneError(502, "Plane returned an unexpected page.") : undefined);
  const currentCycle = cycles?.find((entry) => entry.id === issueCycleId(item));
  const cyclePlan = item ? planCycleChange(issueCycleId(item), cycle, cycles) : { kind: "none" as const };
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
      const change = planCycleChange(issueCycleId(item), cycle, cycles);
      if (change.kind === "blocked") throw new PlaneError(400, "Choose an active cycle, or clear the current cycle.");
      const fieldsSaved = Object.keys(body).length > 0;
      if (fieldsSaved) await request(itemRoot(project, item.id), { method: "PATCH", body });
      // Cycle membership is a separate write. Keep a successful field save if it fails.
      if (change.kind !== "none") {
        try {
          if (change.kind === "set")
            await request(cycleIssuesPath(root, change.cycle), { body: cycleAssignBody(item.id) });
          else
            await request(cycleIssuePath(root, change.cycle, item.id), {
              method: "DELETE",
            });
        } catch (error) {
          if (!fieldsSaved) throw error;
          Alert.alert("Work item saved", "Couldn’t confirm the cycle change. " + failure(error));
        }
      }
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
      {item ? (
        !cycles ? (
          <Load error={cycleError} retry={refresh} />
        ) : (
          <>
            <Picker
              label="Cycle"
              selected={[cycle]}
              choices={cycleChoices(cycles, issueCycleId(item))}
              change={(v) => setCycle(v[0] || "")}
              placeholder="No cycle"
            />
            {currentCycle && cycleArchived(currentCycle) ? (
              <Caption>Archived cycle. Clear it or leave it unchanged.</Caption>
            ) : currentCycle && cycleCompleted(currentCycle) ? (
              <Caption>Completed cycle. New work items cannot be added.</Caption>
            ) : archivedRows.error ? (
              <Caption>Archived cycles could not be loaded.</Caption>
            ) : null}
          </>
        )
      ) : null}
      <Button
        label={item ? "Save changes" : "Create work item"}
        variant="primary"
        busy={save.busy}
        disabled={
          offline ||
          !name.trim() ||
          (!!moduleId && !selectedModule) ||
          (!!item && cyclePlan.kind !== "none" && (!cycles || cyclePlan.kind === "blocked"))
        }
        onPress={() => save.run()}
      />
      <Button label="Cancel" variant="quiet" onPress={cancel} disabled={save.busy} />
    </Card>
  );
}
