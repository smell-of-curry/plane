/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { teamPost } from "../lib/api";
import type { Check, PendingFile, Review } from "../lib/contracts";
import { teamRoot } from "../lib/deployment";
import { Attachment, attachments, FileDraft, PickFile, upload } from "../lib/files";
import {
  canAddContext,
  checkAction,
  contextReady,
  isId,
  issueRoute,
  latestAnswer,
  latestContext,
  latestResult,
  recordNote,
  relativeDate,
  reviewProgress,
} from "../lib/logic";
import { Picker } from "../lib/picker";
import { Approvals } from "../lib/approvals";
import { useAction, useRead, useSession } from "../lib/session";
import { Body, Button, Caption, Card, Empty, Field, Icon, Load, Row, Screen, Section, ui, useColors } from "../lib/ui";

type Build = NonNullable<Review["build"]>;
export default function QA() {
  const { project, issue } = useLocalSearchParams<{ project: string; issue: string }>();
  const { team, refresh } = useSession(),
    router = useRouter();
  const [history, setHistory] = useState<string[]>([]);
  const allowed = team.projects.some((p) => p.id === project) && isId(issue);
  const endpoint = "qa/" + issue + "/";
  const { data, error } = useRead<Review>(teamRoot + endpoint + (history[0] ? "?build=" + history[0] : ""), allowed);
  const approval = useAction<string>((build_id) => teamPost(endpoint, { action: "approve", build_id }));
  if (!allowed || (data && !data.enabled)) return <Empty title="Review unavailable" />;
  if (!data) return <Load error={error} retry={refresh} />;
  const build = data.build;
  return (
    <Screen keyboard refresh={refresh}>
      <Row title={data.name} subtitle="Open review work item" onPress={() => router.push(issueRoute(project, issue))} />
      {data.history.length > 1 ? (
        <Picker
          label="Preview history"
          selected={history}
          choices={[
            { id: "", name: "Current preview" },
            ...data.history
              .slice(1)
              .map((b) => ({ id: b.id, name: b.server, detail: new Date(b.verified_at).toLocaleString() })),
          ]}
          change={setHistory}
          placeholder="Current preview"
        />
      ) : null}
      {build ? (
        <TestPlan key={build.id} issue={issue} project={project} data={data} build={build} approval={approval} />
      ) : (
        <Empty title="Waiting for a preview" hint={data.reason} />
      )}
    </Screen>
  );
}

function TestPlan({
  build,
  issue,
  project,
  data,
  approval,
}: {
  build: Build;
  issue: string;
  project: string;
  data: Review;
  approval: { run: (id: string) => void; busy: boolean };
}) {
  const { team, offline } = useSession();
  const [device, setDevice] = useState("");
  const progress = reviewProgress(build, team.me, data.can_test);
  const selected = progress.devices.includes(device) ? device : "";
  return (
    <>
      <TestingStatus build={build} issue={issue} data={data} progress={progress} />
      <Section
        title="What to test"
        action={
          <Caption>
            {progress.passed} of {build.checks.length} passed
          </Caption>
        }
      />
      {progress.devices.length > 1 ? (
        <View style={ui.wrap}>
          {["", ...progress.devices].map((platform) => (
            <Button
              key={platform}
              label={platform || "All devices"}
              small
              variant={selected === platform ? "primary" : "secondary"}
              onPress={() => setDevice(platform)}
            />
          ))}
        </View>
      ) : null}
      {build.checks.map((check, index) => (
        <CheckRow
          key={check.id}
          check={check}
          build={build}
          index={index + 1}
          review={data}
          project={project}
          issue={issue}
          current={progress.current}
          hidden={!!selected && check.platform !== "Any" && check.platform !== selected}
        />
      ))}
      {canAddContext(data.can_test, build.available, progress.current) ? <UnlistedBug project={project} issue={issue} /> : null}
      {data.can_manage && progress.current && progress.complete && data.can_test ? (
        <Card pad>
          <Body strong>Review results</Body>
          <Caption>
            {progress.exceptions
              ? progress.exceptions + (progress.exceptions === 1 ? " accepted exception. " : " accepted exceptions. ")
              : ""}
            Approval applies only to this preview. Release decisions stay separate.
          </Caption>
          {progress.resourcePending ? <Caption>Approval needs a successful resource pack build.</Caption> : null}
          <Button
            label="Approve testing"
            variant="primary"
            busy={approval.busy}
            disabled={offline || !progress.canApprove}
            onPress={() =>
              Alert.alert(
                "Approve this preview?",
                [
                  build.server,
                  build.checks.length + (build.checks.length === 1 ? " check" : " checks"),
                  progress.exceptions + (progress.exceptions === 1 ? " exception" : " exceptions"),
                ].join(" · "),
                [
                  { text: "Cancel", style: "cancel" },
                  { text: "Approve QA", onPress: () => approval.run(build.id) },
                ]
              )
            }
          />
        </Card>
      ) : null}

      <TechnicalDetails build={build} />
      {data.can_release && build.approved_at && !build.superseded_at && build.release ? (
        <Approvals key={build.release.updated_at} release={build.release} build={build.id} issue={issue} />
      ) : null}
    </>
  );
}

function UnlistedBug({ project, issue }: { project: string; issue: string }) {
  const [shown, setShown] = useState(false);
  const router = useRouter();
  return (
    <Card>
      <Row
        title="Found a bug outside these checks?"
        onPress={() => setShown(!shown)}
        right={<Icon name={shown ? "chevron-down" : "chevron-forward"} size={16} />}
      />
      {shown ? (
        <View style={[ui.inset, ui.stack]}>
          <Body>
            Comment on this work item with the steps, devices and Minecraft version. If a listed check fails, choose
            Report a problem.
          </Body>
          <Button label="Open work item" small onPress={() => router.push(issueRoute(project, issue))} />
        </View>
      ) : null}
    </Card>
  );
}

function TechnicalDetails({ build }: { build: Build }) {
  const [shown, setShown] = useState(false);
  return (
    <Card>
      <Row
        title="Technical details"
        onPress={() => setShown(!shown)}
        right={<Icon name={shown ? "chevron-down" : "chevron-forward"} size={16} />}
      />
      {shown ? (
        <View style={[ui.inset, ui.stack]}>
          <Body strong>{build.server}</Body>
          <Caption>
            BEH {build.beh.slice(0, 12)} · RES {build.res.slice(0, 12)}
          </Caption>
          {build.change ? <Body>{build.change}</Body> : null}
          {build.risks ? <Caption>{build.risks}</Caption> : null}
        </View>
      ) : null}
    </Card>
  );
}

function TestingStatus({
  build,
  data,
  issue,
  progress,
}: {
  build: Build;
  data: Review;
  issue: string;
  progress: ReturnType<typeof reviewProgress>;
}) {
  const c = useColors();
  if (build.superseded_at)
    return (
      <Card pad>
        <Body strong>Earlier preview</Body>
        <Caption>Switch to the current preview to test.</Caption>
      </Card>
    );
  if (build.approved_at)
    return (
      <Card pad>
        <Body strong>Testing approved</Body>
        <Caption color={c.positive}>
          {build.approved_by || "Project lead"} · {new Date(build.approved_at).toLocaleString()}
        </Caption>
      </Card>
    );
  const join = progress.canStart || progress.mine;
  return (
    <>
      {!build.available ? (
        <Card pad>
          <Body strong>Wait for the preview</Body>
          <Caption color={c.warning}>{build.reason || "The server isn’t ready for testing yet."}</Caption>
        </Card>
      ) : null}
      <LeadDecision build={build} issue={issue} manage={data.can_manage && data.can_test} mine={progress.mine} />
      {build.available && !build.questions ? (
        <Caption>
          {!build.checks.length
            ? "Waiting for the checklist."
            : progress.complete
              ? "Ready for a lead to review the results."
              : progress.mine
                ? "Open a check marked Yours to record what happened."
                : progress.canStart
                  ? "Choose a check for your device and read the steps before you start."
                  : "No checks are available for you to start."}
        </Caption>
      ) : null}
      {join && build.join ? (
        <Button
          icon="copy-outline"
          label={"Join in Minecraft · " + build.join}
          onPress={() => void Clipboard.setStringAsync(build.join).then(() => Alert.alert("Join details copied"))}
        />
      ) : null}
    </>
  );
}

function LeadDecision({ build, manage, issue, mine }: { build: Build; manage: boolean; issue: string; mine: boolean }) {
  const [shown, setShown] = useState(false);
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
  const canAnswer = manage && build.available && !build.superseded_at && !build.approved_at;
  const when = build.lead_asked_at && relativeDate(build.lead_asked_at);
  return (
    <Card pad>
      <Body strong>{when ? "Question sent to a lead" : "Waiting for a lead"}</Body>
      <Caption>
        {when ? `Sent · ${when}. ` : ""}
        {mine
          ? "You can finish your checks. New ones need an answer first."
          : "You can read the steps now. A lead needs to answer before testing starts."}
      </Caption>
      <Button
        label={shown ? "Hide question" : canAnswer ? "Review and answer" : "View the question"}
        small
        onPress={() => setShown(!shown)}
      />
      {shown ? <Body>{build.questions}</Body> : null}
      {canAnswer ? <LeadAnswerForm issue={issue} buildId={build.id} shown={shown} /> : null}
    </Card>
  );
}

function LeadAnswerForm({ issue, buildId, shown }: { issue: string; buildId: string; shown: boolean }) {
  const { offline } = useSession();
  const [answer, setAnswer] = useState("");
  const submit = useAction<string>((text) =>
    teamPost("qa/" + issue + "/", { action: "clarify", build_id: buildId, answer: text })
  );
  if (!shown) return null;
  return (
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
      <Caption>Saving this answer opens the checks to testers. Eligible testers may be notified.</Caption>
      <Button
        label="Save answer"
        variant="primary"
        busy={submit.busy}
        disabled={offline || !answer.trim()}
        onPress={() => submit.run(answer.trim())}
      />
    </>
  );
}

const platforms = ["PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch"].map((name) => ({ id: name, name }));

function CheckRow({
  check,
  index,
  review,
  project,
  issue,
  build,
  current,
  hidden,
}: {
  check: Check;
  index: number;
  review: Review;
  project: string;
  issue: string;
  build: Build;
  current: boolean;
  hidden: boolean;
}) {
  const { team, offline } = useSession(),
    c = useColors(),
    router = useRouter();
  const mine = current && check.status === "claimed" && team.me === check.tester_id;
  const [expanded, setExpanded] = useState(mine);
  const [details, setDetails] = useState(false);
  const [decision, setDecision] = useState<"exception" | "retest" | null>(null);
  const [evidence, setEvidence] = useState<PendingFile>();
  const [asset, setAsset] = useState("");
  const [additional, setAdditional] = useState<string[]>([]);
  const [device, setDevice] = useState(""),
    [version, setVersion] = useState(""),
    [actual, setActual] = useState("");
  const action = checkAction(check, team.me, review.can_test, current && build.available, build.questions);
  const canRecord = !offline && !!device.trim() && !!version.trim();
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState("");
  const [clip, setClip] = useState<PendingFile>();
  const [clipKey, setClipKey] = useState("");
  const result = latestResult(check.records);
  const extra = latestContext(check.records);
  const canContext = canAddContext(review.can_test, build.available, current);
  const submit = useAction<string>(async (resultAction) => {
    const values: Record<string, string> = { action: resultAction, build_id: build.id, check_id: check.id };
    if (resultAction === "context") {
      if (note.trim()) values.actual = note.trim();
      if (clip) {
        const key = clipKey || (await upload(project, issue, clip));
        setClipKey(key);
        values.evidence_id = key;
      }
    } else if (!["claim", "release"].includes(resultAction)) {
      Object.assign(values, {
        actual: actual.trim(),
        device: resultAction === "failed" ? [device, ...additional].join(", ") : device,
        client_version: version.trim(),
      });
      if (evidence) {
        const key = asset || (await upload(project, issue, evidence));
        setAsset(key);
        values.evidence_id = key;
      }
    }
    await teamPost("qa/" + issue + "/", values);
    if (resultAction === "context") {
      setNote("");
      setClip(undefined);
      setClipKey("");
      setAdding(false);
      return;
    }
    setActual("");
    setAdditional([]);
    setEvidence(undefined);
    setAsset("");
    setDecision(null);
  });
  if (hidden) return null;
  const outcome =
    check.status === "passed"
      ? c.positive
      : check.status === "failed"
        ? c.danger
        : check.status === "partial"
          ? c.warning
          : c.secondary;
  const canManage = current && review.can_manage && review.can_test && build.available;
  const canRelease =
    current && review.can_test && check.status === "claimed" && (check.tester_id === team.me || review.can_manage);
  return (
    <Card pad>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={ui.row}
      >
        <View style={[ui.flex, ui.compact]}>
          <Body strong>{index + ". " + check.action}</Body>
          <Caption color={outcome}>
            {check.platform === "Any" ? "Any device" : check.platform} ·{" "}
            {check.players === 1 ? "1 player" : check.players + " players"} ·{" "}
            {mine ? "Yours" : checkLabels[check.status]}
            {!mine && check.tester ? " · " + check.tester : ""}
          </Caption>
        </View>
        <Icon name={expanded ? "chevron-down" : "chevron-forward"} color={c.secondary} size={16} />
      </Pressable>
      {expanded ? (
        <>
          <TestSteps check={check} />
          {check.status === "partial" ? (
            <Caption color={c.warning}>Still needs a pass on {check.platform}.</Caption>
          ) : null}
          {result ? <RecordNote title="Last result" record={result} project={project} issue={issue} /> : null}
          {extra ? <RecordNote title="Latest context" record={extra} project={project} issue={issue} /> : null}
          {check.bug ? (
            <Row
              title={check.bug.name}
              subtitle="Open linked bug"
              onPress={() => router.push(issueRoute(project, check.bug!.id))}
            />
          ) : null}
          {action === "claim" && !decision && !adding ? (
            <Button
              label="Start check"
              variant="primary"
              busy={submit.busy}
              disabled={offline}
              onPress={() => submit.run("claim")}
            />
          ) : null}
          {(action === "result" || (decision && canManage)) && !adding ? (
            <View style={ui.stack}>
              {!decision ? (
                <View style={ui.stack}>
                  <Picker
                    label="Device"
                    choices={platforms}
                    selected={[device]}
                    change={([value]) => {
                      setDevice(value);
                      setAdditional((other) => other.filter((p) => p !== value));
                    }}
                  />
                  {device && check.platform !== "Any" && device !== check.platform ? (
                    <Caption color={c.warning}>A pass here is partial. This check still needs {check.platform}.</Caption>
                  ) : null}
                  {device ? (
                    <Picker
                      label="Also affected (failure reports only)"
                      placeholder="No other devices"
                      choices={platforms.filter(({ id }) => id !== device)}
                      selected={additional}
                      change={setAdditional}
                      multiple
                    />
                  ) : null}
                  <Field label="Minecraft version" value={version} onChangeText={setVersion} maxLength={60} />
                </View>
              ) : null}
              <Field
                label={decision ? "Reason" : "What happened? (optional for a pass)"}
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
                    label="Report a problem"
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
                    label="Can’t test"
                    disabled={offline || !actual.trim() || submit.busy}
                    onPress={() => submit.run("blocked")}
                  />
                </View>
              )}
            </View>
          ) : null}
          {canRelease && !adding ? (
            <Button
              label="Release check"
              small
              variant="quiet"
              disabled={offline || submit.busy}
              onPress={() => submit.run("release")}
            />
          ) : null}
          {canContext && !adding && !decision ? (
            <Button label="Add context" small variant="quiet" disabled={offline || submit.busy} onPress={() => setAdding(true)} />
          ) : null}
          {adding && canContext ? (
            <View style={ui.stack}>
              <Caption>Add notes or a file without changing the result or taking the check.</Caption>
              <Field label="Notes" multiline value={note} onChangeText={setNote} maxLength={3000} />
              {clip ? (
                <FileDraft
                  file={clip}
                  remove={() => {
                    setClipKey("");
                    setClip(undefined);
                  }}
                  disabled={submit.busy}
                />
              ) : (
                <PickFile label="Attach evidence" add={(files) => setClip(files[0])} disabled={submit.busy} />
              )}
              <View style={ui.wrap}>
                <Button
                  label="Add context"
                  variant="primary"
                  busy={submit.busy}
                  disabled={offline || !contextReady(note, clip)}
                  onPress={() => submit.run("context")}
                />
                <Button small label="Cancel" variant="quiet" onPress={() => setAdding(false)} />
              </View>
            </View>
          ) : null}
          {canManage && !decision && !adding ? (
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
                <RecordNote key={record.id} record={record} project={project} issue={issue} />
              ))
            : null}
        </>
      ) : null}
    </Card>
  );
}

const checkLabels: Record<Check["status"], string> = {
  untested: "Not started",
  claimed: "In progress",
  partial: "Partial",
  passed: "Passed",
  failed: "Failed",
  blocked: "Blocked",
  retest: "Needs retesting",
  exception: "Exception accepted",
};

function RecordNote({
  title,
  record,
  project,
  issue,
}: {
  title?: string;
  record: Check["records"][number];
  project: string;
  issue: string;
}) {
  const carried = record.action === "carried";
  const label = carried ? "Passed on earlier preview" : checkLabels[record.action as Check["status"]] || record.action;
  const when = carried ? recordNote(record.details, "source_at") || record.at : record.at;
  const meta = [
    label,
    record.actor || "System",
    new Date(when).toLocaleString(),
    recordNote(record.details, "device"),
    recordNote(record.details, "device_model"),
    recordNote(record.details, "client_version"),
  ]
    .filter(Boolean)
    .join(" · ");
  const notes = recordNote(record.details, "actual") || recordNote(record.details, "context");
  return (
    <View style={ui.compact}>
      {title ? <Caption>{title}</Caption> : null}
      <Caption>{meta}</Caption>
      {notes ? <Body>{notes}</Body> : null}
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
  );
}

function TestSteps({ check }: { check: Check }) {
  const setup = [
    check.pack === "fresh"
      ? "Download a fresh resource pack."
      : check.pack === "cached"
        ? "Keep your existing resource pack."
        : "",
    check.save === "fresh"
      ? "Use a fresh save."
      : check.save === "isolated copy"
        ? "Use a separate copy of a save."
        : "",
    check.setup,
  ]
    .filter(Boolean)
    .join(" ");
  const match = check.expected.match(/^([\s\S]+?[.!?])\s+On failure,\s+([\s\S]+)$/i);
  return (
    <>
      {setup ? (
        <View style={ui.compact}>
          <Caption>Before you start</Caption>
          <Body>{setup}</Body>
        </View>
      ) : null}
      <View style={ui.compact}>
        <Caption>What to do</Caption>
        <Body>{check.action}</Body>
      </View>
      <View style={ui.compact}>
        <Caption>What you should see</Caption>
        <Body>{match?.[1] || check.expected}</Body>
      </View>
      {match ? (
        <View style={ui.compact}>
          <Caption>If it goes wrong</Caption>
          <Body>{match[2].replace(/^./, (first) => first.toUpperCase())}</Body>
        </View>
      ) : null}
    </>
  );
}
