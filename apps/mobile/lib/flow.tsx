/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, View } from "react-native";
import { request } from "./api";
import type { Brief, Flow } from "./contracts";
import { teamRoot } from "./deployment";
import { issueRoute } from "./logic";
import { useAction, useRead, useSession } from "./session";
import { Body, Button, Caption, Card, Field, Row, Section, ui, useColors } from "./ui";

const fields = [
  ["outcome", "Outcome", 2000],
  ["requirements", "Requirements", 8000],
  ["acceptance", "Acceptance criteria", 4000],
  ["decisions", "Decisions", 4000],
  ["questions", "Open questions", 2000],
  ["sources", "Sources", 2000],
] as const;
export function Workflow({ project, issue }: { project: string; issue: string }) {
  const router = useRouter(),
    { offline } = useSession(),
    c = useColors();
  const path = teamRoot + "flow/projects/" + project + "/issues/" + issue + "/";
  const { data } = useRead<Flow>(path);
  const [draft, setDraft] = useState<Brief>();
  const save = useAction(async () => {
    if (!draft) return;
    await request(path, { method: "PATCH", body: draft });
    setDraft(undefined);
  });
  const control = useAction<string>((action) => request(path, { body: { action } }));
  if (!data) return null;
  const { step, brief, plan } = data;
  const stopped = step && ["manual", "cancelled", "delivered"].includes(step.status);
  const resume = step && ["paused", "failed"].includes(step.status);
  function confirm(action: string, title: string) {
    Alert.alert(
      title + "?",
      action === "takeover"
        ? "This stops agent work and assigns the item to you."
        : "This changes automatic work on the linked item.",
      [
        { text: "Cancel", style: "cancel" },
        { text: title, onPress: () => control.run(action) },
      ]
    );
  }
  return (
    <>
      {step ? (
        <Card pad>
          <Body strong>
            {step.module_name} · {step.status}
          </Body>
          {step.agent ? <Caption>{step.agent}</Caption> : null}
          {step.summary ? <Body>{step.summary}</Body> : null}
          {step.blockers.map((value, i) => (
            <Caption key={i} color={c.warning}>
              {typeof value === "string" ? value : value.text || value.title || "Waiting for a prerequisite"}
            </Caption>
          ))}
          {plan ? (
            <Row
              title={plan.name}
              subtitle={plan.brief.outcome || "Open planning brief"}
              onPress={() => router.push(issueRoute(project, plan.id))}
            />
          ) : null}
          {data.can_control && !!step.role && !stopped ? (
            <View style={ui.wrap}>
              <Button
                small
                label={resume ? "Resume agent" : "Pause agent"}
                disabled={offline || control.busy}
                onPress={() => confirm(resume ? "resume" : "pause", resume ? "Resume agent" : "Pause agent")}
              />
              <Button
                small
                label="Take over"
                disabled={offline || control.busy}
                onPress={() => confirm("takeover", "Take over")}
              />
            </View>
          ) : null}
        </Card>
      ) : null}
      <Section
        title="Brief"
        action={
          data.can_edit && !draft ? (
            <Button small label={brief.version ? "Edit" : "Add"} onPress={() => setDraft(brief)} />
          ) : null
        }
      />
      {draft ? (
        <Card pad>
          {draft.version !== brief.version ? (
            <Caption color={c.warning}>
              Another editor saved a newer version. Copy your changes before canceling.
            </Caption>
          ) : null}
          {fields.map(([key, label, maxLength]) => (
            <Field
              key={key}
              multiline
              label={label}
              maxLength={maxLength}
              value={draft[key]}
              onChangeText={(value) => setDraft({ ...draft, [key]: value })}
            />
          ))}
          <Button
            variant="primary"
            label="Save brief"
            busy={save.busy}
            disabled={offline || draft.version !== brief.version}
            onPress={() => save.run()}
          />
          <Button variant="quiet" label="Cancel" onPress={() => setDraft(undefined)} />
        </Card>
      ) : brief.version ? (
        <Card pad>
          {fields.map(([key, label]) =>
            brief[key] ? (
              <View style={ui.compact} key={key}>
                <Caption>{label}</Caption>
                <Body>{brief[key]}</Body>
              </View>
            ) : null
          )}
        </Card>
      ) : (
        <Caption>No brief yet.</Caption>
      )}
    </>
  );
}
