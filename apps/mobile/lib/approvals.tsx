/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Alert, View } from "react-native";
import { teamPost } from "./api";
import type { Release } from "./contracts";
import { useAction, useSession } from "./session";
import { Body, Button, Caption, Card, Field, Section, ui, useColors } from "./ui";

const decisions = [
  { action: "merge approved", label: "Record merge approval" },
  { action: "release approved", label: "Record release approval" },
] as const;

export function Approvals({ issue, build, release }: { issue: string; build: string; release: Release }) {
  const c = useColors(),
    { offline } = useSession();
  const [detail, setDetail] = useState("");
  const approve = useAction<string>(async (action) => {
    await teamPost("qa/" + issue + "/", {
      action,
      build_id: build,
      version_at: release.updated_at,
      detail: detail.trim(),
    });
    setDetail("");
  });
  const replaced = release.changes.some((change) => change.superseded);
  return (
    <>
      <Section title={"Release " + release.version} />
      <Card pad>
        <Body strong>{release.target}</Body>
        <Caption>Baseline · {release.baseline}</Caption>
        {release.notes ? <Body>{release.notes}</Body> : null}
        {release.changes.map((change) => (
          <View style={ui.compact} key={change.id}>
            <Body strong>{change.feature}</Body>
            <Body>{change.change}</Body>
            {change.risks ? <Caption>{change.risks}</Caption> : null}
            {change.exceptions ? <Caption color={c.warning}>Exceptions · {change.exceptions}</Caption> : null}
            {change.superseded ? <Caption color={c.warning}>A newer build exists.</Caption> : null}
            {change.prs.map((pr) => (
              <Caption key={pr.repo + pr.number}>{pr.repo + " #" + pr.number + " · " + pr.head.slice(0, 10)}</Caption>
            ))}
          </View>
        ))}
        {release.milestones.map((event, index) => (
          <View key={event.at + index} style={ui.compact}>
            <Body strong>
              {event.action}
              {event.current ? "" : " · Earlier draft"}
            </Body>
            <Caption>
              {event.by || "Lead"} · {new Date(event.at).toLocaleString()}
            </Caption>
            <Body>{event.detail}</Body>
          </View>
        ))}
        <Caption>
          These actions record decisions in Plane. Merging, deployment and publication are separate steps.
        </Caption>
        <Field
          label="Target and supporting evidence"
          multiline
          value={detail}
          onChangeText={setDetail}
          maxLength={1000}
        />
        {decisions.map(({ action, label }) => {
          const done = release.milestones.some((entry) => entry.action === action && entry.current);
          return done ? null : (
            <Button
              key={action}
              label={label}
              busy={approve.busy}
              disabled={offline || !detail.trim() || (replaced && action === "release approved")}
              onPress={() =>
                Alert.alert(label + "?", release.version + " · " + release.target + "\n\n" + detail.trim(), [
                  { text: "Cancel", style: "cancel" },
                  { text: "Confirm", onPress: () => approve.run(action) },
                ])
              }
            />
          );
        })}
      </Card>
    </>
  );
}
