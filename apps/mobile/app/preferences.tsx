/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Alert, Linking, Switch, View } from "react-native";
import { teamPost } from "../lib/api";
import { origin } from "../lib/deployment";
import { validHour } from "../lib/logic";
import { useAction, useSession } from "../lib/session";
import { UpdateSettings } from "../lib/update-ui";
import { Button, Caption, Card, Field, Row, Screen, Section, ui } from "../lib/ui";

export default function Preferences() {
  const { team, offline, pushStatus, enablePush, logout, demo } = useSession();
  const me = team.people.find((p) => p.id === team.me);
  const [details, setDetails] = useState({
    role: me?.role || "",
    team: me?.team || "",
    timezone: me?.timezone || "UTC",
    focus: me?.focus || "",
    skills: me?.skills || "",
    availability: me?.availability || "",
    backup: me?.backup || "",
  });
  const [notify, setNotify] = useState(team.preferences);
  const profile = useAction(async () => {
    await teamPost("profile/", details);
    Alert.alert("Profile saved");
  });
  const save = useAction(async () => {
    await teamPost("preferences/", notify);
    if (notify.push) await enablePush();
    Alert.alert("Preferences saved");
  });
  const hours =
    validHour(notify.quiet_start) && validHour(notify.quiet_end) && !!notify.quiet_start === !!notify.quiet_end;
  const push = useAction(enablePush);
  if (demo)
    return (
      <Screen>
        <Section title="Local demo" />
        <Card pad>
          <Caption>
            Fictional sample data only. Notifications, profile settings, and account actions are disabled.
          </Caption>
          <Button label="Exit demo" variant="primary" onPress={() => void logout()} />
        </Card>
      </Screen>
    );
  return (
    <Screen keyboard>
      <Caption>{origin.slice(8)}</Caption>
      <Section title="Notifications" />
      <Card>
        {(
          [
            ["push", "Mobile notifications"],
            ["email", "Email"],
            ["digest", "Digest"],
          ] as const
        ).map(([key, label]) => (
          <Row
            key={key}
            title={label}
            right={
              <Switch
                accessibilityLabel={label}
                value={notify[key]}
                onValueChange={(value) => setNotify({ ...notify, [key]: value })}
              />
            }
          />
        ))}
        {team.preferences.push ? (
          <Row
            title="This device"
            subtitle={pushStatus}
            disabled={push.busy}
            onPress={() => (pushStatus.includes("settings") ? void Linking.openSettings() : push.run())}
          />
        ) : null}
        <View style={[ui.inset, ui.stack]}>
          <Caption>Quiet hours in {me?.timezone || "UTC"}. Leave both blank to allow alerts at any time.</Caption>
          <View style={ui.row}>
            {(["quiet_start", "quiet_end"] as const).map((key, i) => (
              <View key={key} style={ui.flex}>
                <Field
                  label={i ? "Until" : "From"}
                  value={notify[key]}
                  onChangeText={(value) => setNotify({ ...notify, [key]: value })}
                  placeholder={i ? "08:00" : "22:00"}
                  maxLength={5}
                  autoCapitalize="none"
                />
              </View>
            ))}
          </View>
          {!hours ? <Caption>Enter both times as HH:MM in 24-hour time.</Caption> : null}
          <Button
            variant="primary"
            label="Save notifications"
            disabled={offline || !hours}
            busy={save.busy}
            onPress={() => save.run()}
          />
        </View>
      </Card>
      <Section title="Your profile" />
      <Card pad>
        {(
          [
            ["role", "Role", 100],
            ["team", "Team", 100],
            ["skills", "Skills", 2000],
            ["focus", "Current focus", 2000],
            ["availability", "Availability", 120],
            ["timezone", "Time zone", 64],
            ["backup", "Backup", 100],
          ] as const
        ).map(([key, label, maxLength]) => (
          <Field
            key={key}
            label={label}
            multiline={maxLength > 200}
            maxLength={maxLength}
            value={details[key]}
            onChangeText={(text) => setDetails({ ...details, [key]: text })}
          />
        ))}
        <Button
          label="Use phone time zone"
          variant="quiet"
          onPress={() => setDetails({ ...details, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
        />
        <Button
          label="Save profile"
          variant="primary"
          busy={profile.busy}
          disabled={offline}
          onPress={() => profile.run()}
        />
      </Card>
      <UpdateSettings offline={offline} />
      <Button
        label="Sign out"
        icon="log-out-outline"
        variant="danger"
        onPress={() =>
          Alert.alert("Sign out?", "This removes drafts on this phone.", [
            { text: "Cancel", style: "cancel" },
            { text: "Sign out", style: "destructive", onPress: () => void logout() },
          ])
        }
      />
    </Screen>
  );
}
