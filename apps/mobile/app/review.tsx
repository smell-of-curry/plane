/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, View } from "react-native";
import { teamPost } from "../lib/api";
import type { Check, PendingFile, Review } from "../lib/contracts";
import { teamRoot } from "../lib/deployment";
import { Attachment, attachments, FileDraft, PickFile, upload } from "../lib/files";
import { checkAction, isId, issueRoute, latestAnswer } from "../lib/logic";
import { Picker } from "../lib/picker";
import { Approvals } from "../lib/approvals";
import { useAction, useRead, useSession } from "../lib/session";
import { Body, Button, Caption, Card, Empty, Field, Load, Row, Screen, Section, ui, useColors } from "../lib/ui";

type Build = NonNullable<Review["build"]>;
export default function QA() {
  const { project, issue } = useLocalSearchParams<{ project: string; issue: string }>();
  const { team, refresh, offline } = useSession(),
    c = useColors(),
    router = useRouter();
  const [history, setHistory] = useState<string[]>([]);
  const allowed = team.projects.some((p) => p.id === project) && isId(issue);
  const endpoint = "qa/" + issue + "/";
  const { data, error, isRefetching } = useRead<Review>(
    teamRoot + endpoint + (history[0] ? "?build=" + history[0] : ""),
    allowed
  );
  const approval = useAction<string>((build_id) => teamPost(endpoint, { action: "approve", build_id }));
  if (!allowed || (data && !data.enabled)) return <Empty title="Review unavailable" />;
  if (!data) return <Load error={error} retry={refresh} />;
  const build = data.build;
  const current = !!build && !build.superseded_at && !build.approved_at;
  const outstanding = build?.checks.filter((check) => !["passed", "exception"].includes(check.status)).length || 0;
  const exceptions = build?.checks.filter((check) => check.status === "exception").length || 0;
  return (
    <Screen keyboard refresh={refresh} busy={isRefetching}>
      <Row title={data.name} subtitle="Open review work item" onPress={() => router.push(issueRoute(project, issue))} />
      {data.history.length > 1 ? (
        <Picker
          label="Preview history"
          selected={history}
          choices={[
            { id: "", name: "Current preview" },
            ...data.history.map((b) => ({
              id: b.id,
              name: b.server + " · " + b.beh.slice(0, 8),
              detail: new Date(b.verified_at).toLocaleString(),
            })),
          ]}
          change={setHistory}
          placeholder="Current preview"
        />
      ) : null}
      {!build ? (
        <Empty title="Waiting for a preview" hint={data.reason} />
      ) : (
        <>
          <Card pad>
            <Body strong>{build.server}</Body>
            <Caption>
              BEH {build.beh.slice(0, 12)} · RES {build.res.slice(0, 12)}
            </Caption>
            {build.available && current && build.join ? (
              <Button
                icon="copy-outline"
                label={build.join}
                onPress={() => void Clipboard.setStringAsync(build.join).then(() => Alert.alert("Join details copied"))}
              />
            ) : null}
            {build.approved_at ? (
              <Caption color={c.positive}>
                Approved by {build.approved_by || "a lead"} · {new Date(build.approved_at).toLocaleString()}
              </Caption>
            ) : null}
            {build.reason ? <Caption color={c.warning}>{build.reason}</Caption> : null}
            {build.change ? <Body>{build.change}</Body> : null}
            {build.risks ? <Caption>{build.risks}</Caption> : null}
          </Card>
          <LeadDecision key={build.id} build={build} issue={issue} manage={data.can_manage} />
          <Section
            title={
              build.checks.length
                ? outstanding + " of " + build.checks.length + " remaining"
                : "Preparing the checklist"
            }
          />
          {build.checks.map((check, index) => (
            <CheckRow
              key={build.id + check.id}
              check={check}
              build={build}
              index={index + 1}
              review={data}
              project={project}
              issue={issue}
              current={current}
            />
          ))}
          {data.can_manage && current ? (
            <Card pad>
              <Body strong>QA signoff</Body>
              <Caption>
                {exceptions ? exceptions + " accepted exceptions. " : ""}Approval applies only to this preview. Release
                decisions stay separate.
              </Caption>
              <Button
                label="Approve QA"
                variant="primary"
                busy={approval.busy}
                disabled={offline || !build.available || !!build.questions || !build.checks.length || outstanding > 0}
                onPress={() =>
                  Alert.alert(
                    "Approve this preview?",
                    build.server + " · " + build.checks.length + " checks · " + exceptions + " exceptions",
                    [
                      { text: "Cancel", style: "cancel" },
                      { text: "Approve QA", onPress: () => approval.run(build.id) },
                    ]
                  )
                }
              />
            </Card>
          ) : null}
          {data.can_release && build.approved_at && !build.superseded_at && build.release ? (
            <Approvals key={build.release.updated_at} release={build.release} build={build.id} issue={issue} />
          ) : null}
        </>
      )}
    </Screen>
  );
}
function LeadDecision({ build, manage, issue }: { build: Build; manage: boolean; issue: string }) {
  const { offline } = useSession();
  const [answer, setAnswer] = useState("");
  const submit = useAction<string>((text) =>
    teamPost("qa/" + issue + "/", { action: "clarify", build_id: build.id, answer: text })
  );
  if (!build.questions) {
    const decision = latestAnswer(build.records);
    if (!decision) return null;
    return (
      <Card pad>
        <Body strong>Answer for testers</Body>
        <Body>{decision.answer}</Body>
        <Caption>
          {decision.actor || "Project lead"} · {new Date(decision.at).toLocaleString()}
        </Caption>
      </Card>
    );
  }
  const current = build.available && !build.superseded_at && !build.approved_at;
  return (
    <Card pad>
      <Body strong>Questions for a lead</Body>
      <Body>{build.questions}</Body>
      {current && manage ? (
        <>
          <Field
            label="Answer for testers"
            multiline
            maxLength={2000}
            value={answer}
            onChangeText={setAnswer}
            editable={!submit.busy}
            placeholder="What should the team expect on this build?"
          />
          <Caption>Recording an answer opens new claims and lets the QA team receive invitations.</Caption>
          <Button
            label="Record answer"
            variant="primary"
            busy={submit.busy}
            disabled={offline || !answer.trim()}
            onPress={() => submit.run(answer.trim())}
          />
        </>
      ) : current ? (
        <Caption>A lead must answer before testers can claim new checks.</Caption>
      ) : null}
    </Card>
  );
}

function CheckRow({
  check,
  index,
  review,
  project,
  issue,
  build,
  current,
}: {
  check: Check;
  index: number;
  review: Review;
  project: string;
  issue: string;
  build: Build;
  current: boolean;
}) {
  const { team, offline } = useSession(),
    c = useColors(),
    router = useRouter();
  const [details, setDetails] = useState(false);
  const [decision, setDecision] = useState<"exception" | "retest" | null>(null);
  const [evidence, setEvidence] = useState<PendingFile>();
  const [asset, setAsset] = useState("");
  const [device, setDevice] = useState(""),
    [version, setVersion] = useState(""),
    [actual, setActual] = useState("");
  const action = checkAction(check, team.me, review.can_test, current && build.available, build.questions);
  const canRecord = !offline && !!device.trim() && !!version.trim();
  const submit = useAction<string>(async (result) => {
    const values: Record<string, string> = { action: result, build_id: build.id, check_id: check.id };
    if (!["claim", "release"].includes(result)) {
      Object.assign(values, { actual: actual.trim(), device: device.trim(), client_version: version.trim() });
      if (evidence) {
        const key = asset || (await upload(project, issue, evidence));
        setAsset(key);
        values.evidence_id = key;
      }
    }
    await teamPost("qa/" + issue + "/", values);
    setActual("");
    setEvidence(undefined);
    setAsset("");
    setDecision(null);
  });
  const outcome = check.status === "passed" ? c.positive : check.status === "failed" ? c.danger : c.secondary;
  const canManage = current && review.can_manage && build.available;
  const canRelease = current && check.status === "claimed" && (check.tester_id === team.me || review.can_manage);
  return (
    <Card pad>
      <Caption color={outcome}>
        {check.status.toUpperCase()}
        {check.tester ? " · " + check.tester : ""}
      </Caption>
      <Body strong>{index + ". " + check.action}</Body>
      <Caption>
        {check.platform} · {check.players === 1 ? "1 player" : check.players + " players"}
        {check.pack && check.pack !== "either" ? " · " + check.pack + " pack" : ""}
        {check.save && check.save !== "either" ? " · " + check.save + " save" : ""}
      </Caption>
      {check.setup ? <Body>{check.setup}</Body> : null}
      <View style={ui.compact}>
        <Caption>Expected</Caption>
        <Body>{check.expected}</Body>
      </View>
      {check.bug ? (
        <Row
          title={check.bug.name}
          subtitle="Open linked bug"
          onPress={() => router.push(issueRoute(project, check.bug!.id))}
        />
      ) : null}
      {action === "claim" && !decision ? (
        <Button
          label="Claim check"
          variant="primary"
          busy={submit.busy}
          disabled={offline}
          onPress={() => submit.run("claim")}
        />
      ) : null}
      {action === "result" || decision ? (
        <View style={ui.stack}>
          {!decision ? (
            <View style={ui.stack}>
              <Field label="Device" value={device} onChangeText={setDevice} maxLength={150} />
              <Field label="Minecraft client version" value={version} onChangeText={setVersion} maxLength={60} />
            </View>
          ) : null}
          <Field
            label={decision ? "Reason" : "What happened?"}
            multiline
            value={actual}
            onChangeText={setActual}
            maxLength={3000}
          />
          {evidence ? (
            <FileDraft
              file={evidence}
              remove={() => {
                setAsset("");
                setEvidence(undefined);
              }}
              disabled={submit.busy}
            />
          ) : (
            <PickFile label="Attach evidence" add={(files) => setEvidence(files[0])} disabled={submit.busy} />
          )}
          {decision ? (
            <View style={ui.wrap}>
              <Button
                small
                label={decision === "exception" ? "Accept exception" : "Request retest"}
                busy={submit.busy}
                variant="primary"
                disabled={offline || !actual.trim()}
                onPress={() => submit.run(decision)}
              />
              <Button small label="Cancel" variant="quiet" onPress={() => setDecision(null)} />
            </View>
          ) : (
            <View style={ui.wrap}>
              <Button
                label="Pass"
                busy={submit.busy}
                disabled={!canRecord}
                variant="primary"
                onPress={() => submit.run("passed")}
              />
              <Button
                label="Fail"
                busy={submit.busy}
                disabled={!canRecord || !actual.trim()}
                variant="danger"
                onPress={() =>
                  Alert.alert("Report failure?", "This may reopen the linked implementation work.", [
                    { text: "Cancel", style: "cancel" },
                    { text: "Report", onPress: () => submit.run("failed") },
                  ])
                }
              />
              <Button
                label="Blocked"
                disabled={offline || !actual.trim() || submit.busy}
                onPress={() => submit.run("blocked")}
              />
            </View>
          )}
        </View>
      ) : null}
      {canRelease ? (
        <Button
          label="Release claim"
          small
          variant="quiet"
          disabled={offline || submit.busy}
          onPress={() => submit.run("release")}
        />
      ) : null}
      {canManage && !decision ? (
        <View style={ui.wrap}>
          {!["passed", "exception"].includes(check.status) ? (
            <Button label="Record exception" small variant="quiet" onPress={() => setDecision("exception")} />
          ) : null}
          {["passed", "exception", "blocked"].includes(check.status) ? (
            <Button label="Request retest" small variant="quiet" onPress={() => setDecision("retest")} />
          ) : null}
        </View>
      ) : null}
      {check.records.length ? (
        <Button
          small
          label={details ? "Hide history" : "History · " + check.records.length}
          variant="quiet"
          onPress={() => setDetails(!details)}
        />
      ) : null}
      {details
        ? check.records.map((record) => (
            <View style={ui.compact} key={record.id}>
              <Caption>
                {record.action} · {record.actor || "System"} · {new Date(record.at).toLocaleString()}
              </Caption>
              {record.details.actual ? <Body>{record.details.actual}</Body> : null}
              {record.file ? (
                <Attachment
                  file={{
                    id: record.file.id,
                    url: attachments(project, issue) + record.file.id + "/",
                    name: record.file.name,
                    type: "",
                    size: 0,
                  }}
                />
              ) : null}
            </View>
          ))
        : null}
    </Card>
  );
}
