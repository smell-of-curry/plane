/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { reviewHint, reviewSections, unreadWork, type TestingLink } from "../../lib/attention";
import { teamPost } from "../../lib/api";
import type { Profile, ReviewSummary } from "../../lib/contracts";
import { teamRoot } from "../../lib/deployment";
import { issueRoute, roomRoute } from "../../lib/logic";
import { Offline, SettingsButton, WorkRow } from "../../lib/overview";
import { useAction, useRead, useSession } from "../../lib/session";
import { Button, Card, Empty, Heading, Icon, IconButton, Load, Row, Screen, Section } from "../../lib/ui";

export default function Work() {
  const { team, refresh, offline } = useSession(),
    router = useRouter();
  const profile = useRead<Profile>(teamRoot + "profile/" + team.me + "/");
  const reviews = useRead<ReviewSummary[]>(teamRoot + "qa/");
  const links = useRead<TestingLink[]>(teamRoot + "qa/needs-testing/");
  const { testing, other } = reviewSections(team.projects, reviews.data ?? [], links.data);
  const clear = useAction(() => teamPost("notifications/read/", {}));
  const hasUnread = unreadWork(team) > 0 || team.rooms.some((room) => room.unread > 0 && !room.muted);
  const acknowledge = useAction<string>((id) => teamPost("alerts/" + id + "/", {}));
  const assigned = profile.data?.work.filter((item) => team.projects.some((p) => p.id === item.project_id));
  return (
    <Screen tab refresh={refresh}>
      <Heading title="Your work" right={<SettingsButton />} />
      <Offline />
      {hasUnread ? (
        <Button
          label="Mark all as read"
          icon="checkmark-done-outline"
          variant="quiet"
          small
          busy={clear.busy}
          disabled={offline || acknowledge.busy}
          onPress={() => clear.run()}
        />
      ) : null}
      {testing.length > 0 ? <ReviewRows title="Needs Testing" rows={testing} testing /> : null}
      {team.requests.length ? (
        <>
          <Section title="Waiting for you" />
          <Card>
            {team.requests.map((request) => {
              const author = team.people.find((p) => p.id === request.author_id);
              return (
                <Row
                  key={request.id}
                  title={request.text || "Open request"}
                  subtitle={(author?.name || "Teammate") + " · " + request.kind}
                  left={<Icon name="chatbubble-ellipses-outline" />}
                  onPress={() => router.push(roomRoute(request.room_id, request.message_id))}
                />
              );
            })}
          </Card>
        </>
      ) : null}
      {team.alerts?.length ? (
        <>
          <Section title="Notifications" />
          <Card>
            {team.alerts.map((alert) => (
              <Row
                key={alert.id}
                title={alert.text}
                subtitle={alert.kind === "qa" ? "Review and QA" : alert.kind}
                onPress={() => router.push(issueRoute(alert.project_id, alert.issue_id, alert.kind === "qa"))}
                right={
                  <IconButton
                    icon="checkmark"
                    label="Mark as read"
                    disabled={offline || acknowledge.busy || clear.busy}
                    onPress={() => acknowledge.run(alert.id)}
                  />
                }
              />
            ))}
          </Card>
        </>
      ) : null}
      <Section title="Assigned to you" />
      {!assigned ? (
        <Load error={profile.error} retry={refresh} />
      ) : assigned.length ? (
        <Card>
          {assigned.map((item) => (
            <WorkRow key={item.id} item={item} />
          ))}
        </Card>
      ) : (
        <Empty title="No active assignments" icon="checkmark-circle-outline" />
      )}
      {other.length > 0 ? <ReviewRows title="QA and approvals" rows={other} /> : null}
      {!reviews.data ? (
        <Load error={reviews.error} retry={refresh} />
      ) : !testing.length && !other.length ? (
        <Empty title="No pending reviews" />
      ) : null}
    </Screen>
  );
}

function ReviewRows({ title, rows, testing = false }: { title: string; rows: ReviewSummary[]; testing?: boolean }) {
  const router = useRouter();
  return (
    <>
      <Section title={title} />
      <Card>
        {rows.map((row) => (
          <Row
            key={row.id}
            title={row.name}
            subtitle={reviewHint(row, testing)}
            onPress={() => router.push(issueRoute(row.project_id, row.id, true))}
          />
        ))}
      </Card>
    </>
  );
}
