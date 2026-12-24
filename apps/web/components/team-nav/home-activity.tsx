/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Button } from "@makeplane/propel/components/button";
import { ChevronDownOutline } from "@makeplane/propel/icons";
import { calculateTimeAgo, getFileURL } from "@plane/utils";
import { TeamWorkBoard } from "../team/work-board";
import { teamNavService, teamErrorDetail } from "./api";
import { TEAM_REFRESH_EVENT, peopleHref, personName, projectName, teamFeedKey } from "./helpers";
import { useTeamIndex } from "./use-team-index";
import type { TTeamFeed } from "./types";

type Props = {
  workspaceSlug: string;
};

export function TeamHomeActivity({ workspaceSlug }: Props) {
  const { data: index, workError } = useTeamIndex(workspaceSlug);
  const { data, error, mutate } = useSWR<TTeamFeed>(
    teamFeedKey(workspaceSlug),
    () => teamNavService.getFeed(workspaceSlug),
    {
      revalidateOnFocus: false, // TeamLive coalesces focus and stream recovery.
      revalidateOnReconnect: true,
    }
  );
  const [text, setText] = useState("");
  const [projectId, setProjectId] = useState("");
  const [posting, setPosting] = useState(false);
  const [formError, setFormError] = useState("");

  const [cutoff, setCutoff] = useState<string | null | undefined>();
  const [limit, setLimit] = useState(8);
  useEffect(() => {
    const refresh = () => {
      void mutate();
    };
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => {
      window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
    };
  }, [mutate]);

  useEffect(() => {
    if (!data || cutoff !== undefined) return;
    setCutoff(data.last_visit);
    void teamNavService.markFeedSeen(workspaceSlug).catch(() => undefined);
  }, [workspaceSlug, data, cutoff]);

  useEffect(() => {
    if (!projectId && index?.projects.length === 1) setProjectId(index.projects[0].id);
  }, [index?.projects, projectId]);

  const people = index?.people ?? [];
  const projects = index?.projects ?? [];
  const posts = data?.posts ?? [];
  const newPosts = cutoff ? posts.filter((post) => Date.parse(post.created_at) > Date.parse(cutoff)).length : 0;

  const submit = async () => {
    const body = text.trim();
    if (!body || !projectId) return;
    setPosting(true);
    setFormError("");
    try {
      await teamNavService.postFeed(workspaceSlug, { text: body, project_id: projectId });
      setText("");
      await mutate();
    } catch (submitError) {
      setFormError(teamErrorDetail(submitError));
    } finally {
      setPosting(false);
    }
  };

  return (
    <section className="mb-8 flex flex-col gap-4" aria-label="Team activity">
      {projects.length > 0 && (
        <div className="rounded-lg border border-subtle bg-layer-1 p-3">
          <label className="sr-only" htmlFor="team-focus-composer">
            Share a focus update
          </label>
          <textarea
            id="team-focus-composer"
            maxLength={2000}
            className="min-h-16 w-full resize-y rounded-md border border-subtle bg-surface-1 px-3 py-2 text-body-sm-regular text-primary outline-none focus-visible:ring-2 focus-visible:ring-accent-strong"
            placeholder="What are you focused on?"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative w-full sm:w-auto sm:max-w-[min(100%,20rem)]">
              <select
                className="[field-sizing:content] h-8 w-full appearance-none truncate rounded-md border border-subtle bg-surface-1 py-0 pr-8 pl-2.5 text-body-sm-regular text-primary outline-none focus-visible:ring-2 focus-visible:ring-accent-strong sm:w-auto sm:max-w-full"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                aria-label="Choose audience"
              >
                {projects.length > 1 && <option value="">Choose audience</option>}
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.identifier} · {project.name}
                  </option>
                ))}
              </select>
              <ChevronDownOutline
                className="pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 text-tertiary"
                aria-hidden
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              stretch="auto"
              label="Post"
              loading={posting}
              disabled={!text.trim() || !projectId}
              onClick={() => void submit()}
            />
          </div>
          {formError && <p className="mt-2 text-body-xs-regular text-danger-primary">{formError}</p>}
        </div>
      )}

      {workError && <p role="alert" className="text-body-sm-regular text-danger-primary">{teamErrorDetail(workError)}</p>}
      {index && index.people.some((person) => person.work !== undefined) && <TeamWorkBoard slug={workspaceSlug} index={index} />}

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-h6-medium text-primary">Activity</h2>
          {newPosts > 0 && (
            <span className="text-body-xs-medium text-accent-primary">{newPosts} since your last visit</span>
          )}
        </div>
        {error && <p className="text-body-sm-regular text-danger-primary">{teamErrorDetail(error)}</p>}
        {posts.length === 0 && !error && <p className="text-body-sm-regular text-placeholder">No team activity yet.</p>}
        {posts.slice(0, limit).map((post, position) => {
          const author = people.find((person) => person.id === post.author_id);
          const href =
            post.room_id && post.message_id != null
              ? peopleHref(workspaceSlug, post.room_id, post.message_id)
              : post.item
                ? `/${workspaceSlug}/browse/${post.item.identifier}/`
                : undefined;
          return (
            <article key={post.id} className="flex gap-3 rounded-lg border border-subtle bg-surface-1 p-3">
              <Avatar size="sm" src={getFileURL(author?.avatar ?? "")} alt={author?.name ?? "Member"} />
              <div className="min-w-0 flex-1 wrap-anywhere">
                <div className="flex flex-wrap items-baseline gap-x-2 text-body-xs-regular text-tertiary">
                  {author ? (
                    <Link
                      className="text-body-sm-medium text-primary hover:underline"
                      href={`/${workspaceSlug}/people/?user=${author.id}`}
                    >
                      {personName(people, post.author_id)}
                    </Link>
                  ) : (
                    <span>Workspace</span>
                  )}
                  {position < newPosts && (
                    <span aria-label="New" className="size-1.5 self-center rounded-full bg-accent-primary" />
                  )}
                  <span>{projectName(projects, post.project_id)}</span>
                  <time dateTime={post.created_at} title={new Date(post.created_at).toLocaleString()}>
                    {calculateTimeAgo(post.created_at)}
                  </time>
                  {post.message_count && post.message_count > 1 ? <span>{post.message_count} messages</span> : null}
                </div>
                <p className="mt-1 text-body-sm-regular whitespace-pre-wrap text-secondary">{post.text}</p>
                {href && (
                  <Link href={href} className="mt-1 inline-block text-body-xs-medium text-accent-primary">
                    {post.room_id
                      ? "Open conversation"
                      : post.item
                        ? `${post.item.identifier} · ${post.item.name}`
                        : "Open"}
                  </Link>
                )}
              </div>
            </article>
          );
        })}
        {limit < posts.length && (
          <Button
            label="Show older activity"
            variant="ghost"
            size="sm"
            stretch="auto"
            onClick={() => setLimit(limit + 12)}
          />
        )}
      </div>
    </section>
  );
}
