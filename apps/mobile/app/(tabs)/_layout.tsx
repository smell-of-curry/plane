/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { NativeTabs } from "expo-router/native-tabs";
import { Platform } from "react-native";
import { unreadWork } from "../../lib/attention";
import { useSession } from "../../lib/session";
import { useColors } from "../../lib/ui";

export default function Tabs() {
  const c = useColors(),
    { team } = useSession();
  const messages = team.rooms.reduce((n, r) => n + (r.muted ? 0 : r.unread), 0);
  const needsYou = unreadWork(team);
  return (
    <>
      {Platform.OS === "web" ? (
        <style>{`
    [role="tablist"][aria-label="Main"] {
      top:auto; bottom:8px; width:min(480px, 96vw); max-width:96vw; height:58px;
      background:${c.surface}; border:1px solid ${c.line}; border-radius:20px;
      --expo-router-tabs-text-color:${c.secondary}; --expo-router-tabs-active-background-color:${c.tint};
      --expo-router-tabs-font-size:13px; --expo-router-tabs-font-weight:600;
    }
    [role="tablist"][aria-label="Main"] [role="tab"] {flex:1; padding:0 3px;}
  `}</style>
      ) : null}
      <NativeTabs tintColor={c.primary}>
        <NativeTabs.Trigger disableAutomaticContentInsets={Platform.OS === "ios"} name="index">
          <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: "house", selected: "house.fill" }} md="home" />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger disableAutomaticContentInsets={Platform.OS === "ios"} name="work">
          <NativeTabs.Trigger.Label>Your work</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon
            sf={{ default: "checkmark.circle", selected: "checkmark.circle.fill" }}
            md="task_alt"
          />
          {needsYou > 0 ? <NativeTabs.Trigger.Badge>{String(needsYou)}</NativeTabs.Trigger.Badge> : null}
        </NativeTabs.Trigger>
        <NativeTabs.Trigger disableAutomaticContentInsets={Platform.OS === "ios"} name="projects">
          <NativeTabs.Trigger.Label>Projects</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon
            sf={{ default: "rectangle.split.3x1", selected: "rectangle.split.3x1.fill" }}
            md="view_kanban"
          />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger disableAutomaticContentInsets={Platform.OS === "ios"} name="people">
          <NativeTabs.Trigger.Label>People</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: "person.2", selected: "person.2.fill" }} md="people" />
          {messages > 0 ? (
            <NativeTabs.Trigger.Badge>{messages > 99 ? "99+" : String(messages)}</NativeTabs.Trigger.Badge>
          ) : null}
        </NativeTabs.Trigger>
      </NativeTabs>
    </>
  );
}
