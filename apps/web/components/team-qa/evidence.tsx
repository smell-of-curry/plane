/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useTranslation } from "@plane/i18n";
import { API_BASE_URL } from "@plane/constants";
import { getFileURL } from "@plane/utils";
import { AttachmentLink } from "@/components/issues/attachment/preview";
import { qaPath } from "./client";
import { lineClass, linkClass } from "./fields";
import { compact, displayDate } from "./helpers";
import type { Build, Entry, Pull } from "./types";

export function Pulls({ prs }: { prs: Pull[] }) {
  if (!prs.length) return null;
  const dependencies = prs.filter((pr) => ["showdown", "sdk", "data"].includes(pr.role));
  return (
    <ul className="divide-y divide-subtle rounded-md border border-subtle px-3">
      {!!dependencies.length && (
        <li className="py-2 text-body-xs-regular text-secondary">
          Merge {dependencies.map((pr) => pr.repo).join(", ")} before the BEH change. Verify the BEH pins against the
          merged revisions.
        </li>
      )}
      {prs.map((pr) => (
        <li key={pr.url} className="py-2">
          <div className={lineClass}>
            <a href={pr.url} className={linkClass} target="_blank" rel="noreferrer">
              {pr.repo} #{pr.number}
            </a>
            <span>
              {pr.state} · {pr.author}
            </span>
            <span>
              CI {pr.ci} · {pr.review}
            </span>
          </div>
          <details>
            <summary className="cursor-pointer text-body-xs-regular break-all text-secondary">
              {pr.branch} · {compact(pr.head)}
            </summary>
            <code className="block break-all">{pr.head}</code>
            {pr.checks?.map((check) => (
              <p key={check.name}>
                {check.name} · {check.status}
              </p>
            ))}
            {pr.incomplete && <p>Some Forgejo checks or reviews could not be read.</p>}
          </details>
        </li>
      ))}
    </ul>
  );
}

function Automated({ build, path, run = build.run }: { build: Build; path: string; run?: Build["run"] }) {
  if (!run?.id || !run?.counts) {
    return <p className="text-secondary">No automated results linked to this deployment.</p>;
  }
  return (
    <details>
      <summary className="cursor-pointer text-body-sm-medium text-primary">
        Bot tests · {run.counts.passed} passed · {run.counts.failed} failed · {run.counts.skipped} skipped
      </summary>
      <div className="space-y-2 pt-2 text-secondary">
        <p>
          {run.id} · {run.status} · {displayDate(run.started ?? null)}
        </p>
        {build.pins?.sdk && run.sha !== build.pins.sdk && (
          <p>This bot differs from the SDK pinned by BEH. Repeat the run with the pinned bot.</p>
        )}
        <p>
          {run.coverage === "time only"
            ? "This run started after deployment. The manager did not report per-run pack revisions."
            : "The manager reported matching pack revisions for this run."}{" "}
          Retail checks are recorded separately.
        </p>
        {run.sha && (
          <p className="break-all">
            Bot {run.sha} · {run.pin}
          </p>
        )}
        {run.gaps?.map((item) => (
          <p key={item.name}>
            {item.name} · {item.status}
          </p>
        ))}
        <div className={lineClass}>
          {run.artifacts?.map((file) => (
            <AttachmentLink
              key={file.index}
              name={`${file.kind} ${file.index + 1}`}
              kind={file.kind === "screenshot" ? "image" : "video"}
              className={linkClass}
              href={`${API_BASE_URL}${path}builds/${build.id}/runs/${run.id}/artifacts/${file.index}/`}
            />
          ))}
        </div>
      </div>
    </details>
  );
}

export function Preview({ build, slug, issueId }: { build: Build; slug: string; issueId: string }) {
  return (
    <div className="space-y-2 rounded-lg border border-subtle bg-surface-1 p-3">
      {build.available && <p className="text-body-sm-medium text-primary">{build.join}</p>}
      <details>
        <summary className="cursor-pointer text-body-sm-regular text-secondary">
          {build.server} · BEH {compact(build.beh)} · RES {compact(build.res)}
          {build.resource_source === "release" && " (released pack)"}
        </summary>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 py-2 text-body-xs-regular">
          <dt>Deployed</dt>
          <dd>{displayDate(build.deployed)}</dd>
          <dt>Verified</dt>
          <dd>{displayDate(build.verified_at)}</dd>
          {build.game_version && (
            <>
              <dt>Server</dt>
              <dd>{build.game_version}</dd>
            </>
          )}
          <dt>BEH</dt>
          <dd className="font-mono break-all">{build.beh}</dd>
          <dt>RES</dt>
          <dd className="font-mono break-all">{build.res}</dd>
          {["data", "showdown", "sdk"].map((name) => (
            <div key={name} className="contents">
              <dt>{name}</dt>
              <dd className="font-mono break-all">{build.pins?.[name] || "Unknown"}</dd>
            </div>
          ))}
        </dl>
      </details>
      <Automated build={build} path={qaPath(slug, issueId)} />
      {!!build.previous_runs?.length && (
        <details className="space-y-2">
          <summary className="cursor-pointer text-secondary">Previous automated runs</summary>
          {build.previous_runs.map((run) => (
            <Automated key={run.id} build={build} path={qaPath(slug, issueId)} run={run} />
          ))}
        </details>
      )}
    </div>
  );
}

export function EvidenceEntry({ row, label }: { row: Entry; label?: string }) {
  const { t } = useTranslation();
  const carried = row.action === "carried";
  const at = carried && typeof row.details.source_at === "string" ? row.details.source_at : row.at;
  const metadata = [
    row.details.device,
    row.details.device_model,
    row.details.client_version ?? row.details.client,
    row.details.scenario,
    row.details.stage,
  ].filter((value) => typeof value === "string" && value);
  return (
    <div className="space-y-1 text-secondary">
      <p className="text-body-xs-regular">
        <span className="text-body-xs-medium text-primary">{row.actor || "System"}</span>
        {" · "}
        {carried ? t("team_qa.carried") : label || row.action} · <time dateTime={at}>{displayDate(at)}</time>
        {!!metadata.length && <> · {metadata.join(" · ")}</>}
      </p>
      {["actual", "context", "questions", "answer", "detail", "version", "change", "risks"].map((key) => {
        const value = row.details[key];
        return typeof value === "string" && value ? (
          <p key={key} className="whitespace-pre-wrap">
            {value}
          </p>
        ) : null;
      })}
      {row.file && <AttachmentLink name={row.file.name} href={getFileURL(row.file.url)} className={linkClass} />}
    </div>
  );
}

export function History({ entries, inline }: { entries: Entry[]; inline?: boolean }) {
  const { t } = useTranslation();
  if (!entries.length) return null;
  const list = (
    <ol className="divide-y divide-subtle text-body-xs-regular text-secondary">
      {entries.map((row) => (
        <li className="py-2" key={row.id}>
          <EvidenceEntry row={row} />
        </li>
      ))}
    </ol>
  );
  return inline ? (
    list
  ) : (
    <details>
      <summary className="cursor-pointer text-body-xs-medium text-secondary">
        {t("history")} ({entries.length})
      </summary>
      {list}
    </details>
  );
}
