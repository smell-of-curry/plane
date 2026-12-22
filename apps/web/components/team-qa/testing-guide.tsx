/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { ClockOutline, InfoOutline, TickOutline } from "@makeplane/propel/icons";
import { cn } from "@plane/utils";
import { ActionButton, Field, inputClass, lineClass } from "./fields";
import { answerForTesters, canEditChecks, displayDate, formFields, ownsCheck, testingState } from "./helpers";
import type { Panel } from "./types";

function LeadQuestion({ panel }: { panel: Panel }) {
  const { review, build, busy, send } = panel;
  if (!build.questions || build.approved_at || build.superseded_at) return null;
  const canAnswer = review.can_manage && canEditChecks(review, build);
  return (
    <details className="mt-2 min-w-0">
      <summary className="w-fit cursor-pointer text-body-sm-medium text-accent-primary hover:underline">
        {canAnswer ? "Review and answer" : "View the question"}
      </summary>
      <p className="my-2 max-w-prose whitespace-pre-wrap">{build.questions}</p>
      {canAnswer && (
        <form
          className="max-w-prose space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send("clarify", formFields(event.currentTarget));
          }}
        >
          <Field title="Answer for testers">
            <textarea
              aria-label="Answer for testers"
              name="answer"
              className={inputClass}
              required
              maxLength={2000}
              rows={3}
              placeholder="Explain what should happen and what the team should try."
            />
          </Field>
          <p className="text-body-xs-regular text-secondary">
            Saving this answer opens the checks to testers. Eligible testers may be notified.
          </p>
          <ActionButton label="Save answer" submit primary disabled={busy} />
        </form>
      )}
    </details>
  );
}

function nextStep(panel: Panel, state: ReturnType<typeof testingState>): [string, string] {
  const { review, build } = panel;
  switch (state) {
    case "past":
      return ["Earlier preview", "These results are for an older version. Switch to the current preview to test."];
    case "approved":
      return ["Testing approved", [build.approved_by, displayDate(build.approved_at)].filter(Boolean).join(" · ")];
    case "paused":
      return ["Testing paused", "A lead needs to resume testing before you continue."];
    case "unavailable":
      return ["Wait for the preview", build.reason || review.reason || "The server is not ready for testing yet."];
    case "empty":
      return [
        "Waiting for checks",
        review.can_manage ? "You can add a check while the list is being prepared." : "There are no steps to try yet.",
      ];
    case "question":
      return [
        build.lead_asked_at ? "Question sent to a lead" : "Waiting for a lead",
        build.checks.some((item) => ownsCheck(item, review.me))
          ? "You can finish your checks. New ones need an answer first."
          : build.lead_asked_at
            ? `Sent ${displayDate(build.lead_asked_at)}. Read the steps now and wait for an answer before testing.`
            : "You can read the steps now. A lead needs to answer before testing starts.",
      ];
    case "complete":
      return ["Ready for review", "A lead needs to review the results and any exceptions before approval."];
    case "readonly":
      return ["View only", "You can read the steps and results. Ask a project lead if you need to record a result."];
    case "mine":
      return ["Continue your checks", "Open a check marked “Yours” and record what happened."];
    case "taken":
      return ["No checks to start", "The remaining checks are in progress or waiting for a fix."];
    case "ready":
      return ["Ready to test", "Pick a check for your device, read the steps and select “Start check”."];
  }
}

function AnswerForTesters({ build }: Pick<Panel, "build">) {
  const decision = !build.questions && answerForTesters(build.records);
  if (!decision) return null;
  return (
    <div className="mt-2 border-t border-subtle pt-2">
      <p className="text-body-xs-medium text-secondary">
        From {decision.actor || "the project lead"} · {displayDate(decision.at)}
      </p>
      <p className="mt-1 whitespace-pre-wrap">{decision.answer}</p>
    </div>
  );
}

function PreviewDirections({ panel, state }: { panel: Panel; state: ReturnType<typeof testingState> }) {
  const { build, review, busy, send } = panel;
  const showJoin =
    state === "ready" ||
    state === "mine" ||
    (state === "question" && build.checks.some((item) => ownsCheck(item, review.me)));
  if (showJoin && build.join)
    return <p className="mt-1.5 text-body-sm-medium text-primary">Join in Minecraft · {build.join}</p>;
  if (state !== "unavailable" || !review.can_test || !review.tracking) return null;
  return (
    <div className="mt-2">
      <ActionButton label="Check preview" disabled={busy} onClick={() => void send("sync")} />
    </div>
  );
}

export function TestingGuide({ panel }: { panel: Panel }) {
  const { review, build } = panel;
  const state = testingState(review, build);
  const [title, message] = nextStep(panel, state);
  const waiting = ["question", "paused", "unavailable", "empty"].includes(state);
  const StatusIcon = waiting ? ClockOutline : state === "approved" ? TickOutline : InfoOutline;
  return (
    <div className="min-w-0 rounded-lg border border-subtle bg-surface-2 px-3 py-2.5">
      <div className="flex items-start gap-2.5">
        <StatusIcon
          aria-hidden
          className={cn("mt-0.5 size-4 shrink-0", waiting ? "text-secondary" : "text-accent-primary")}
        />
        <div className="min-w-0 flex-1">
          <div className={cn(lineClass, "justify-between")}>
            <span className="text-body-sm-semibold text-primary" role="status">
              {title}
            </span>
            {waiting && state !== "question" && build.server && (
              <span className="text-body-xs-medium text-secondary">{build.server}</span>
            )}
          </div>
          <p className="mt-0.5 text-body-sm-regular text-secondary">{message}</p>
          <PreviewDirections panel={panel} state={state} />
          <LeadQuestion panel={panel} />
          <AnswerForTesters build={build} />
        </div>
      </div>
    </div>
  );
}
