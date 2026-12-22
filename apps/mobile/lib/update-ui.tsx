/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import { Alert, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "./session";
import { Button, Caption, Card, Row, Section, ui, useColors } from "./ui";
import {
  checkForUpdates,
  clearUpdates,
  dismissUpdate,
  installedVersionLabel,
  startUpdate,
  subscribeUpdates,
  updateStatus,
  type UpdateStatus,
} from "./update-client";

function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatus>(updateStatus);
  useEffect(() => subscribeUpdates(() => setStatus(updateStatus())), []);
  return status;
}

function progressLabel(status: UpdateStatus) {
  if (status.kind === "checking") return "Checking for updates…";
  if (status.kind === "current") return "This phone has the current Android build.";
  if (status.kind === "available")
    return "Version " + status.release.version + " (" + status.release.build + ") is ready to install.";
  if (status.kind === "downloading") {
    const percent = status.release.size ? Math.min(100, Math.round((status.received / status.release.size) * 100)) : 0;
    return "Downloading " + percent + "%";
  }
  if (status.kind === "verifying") return "Checking the download…";
  if (status.kind === "installing") return "Confirm the install on this phone.";
  if (status.kind === "error") return status.message;
  return "";
}

export function AppUpdate({ active, offline }: { active: boolean; offline: boolean }) {
  const { demo } = useSession();
  const status = useUpdateStatus();
  const offered = useRef(0);
  const c = useColors(),
    insets = useSafeAreaInsets();
  useEffect(() => {
    if (demo || Platform.OS !== "android") return;
    return () => clearUpdates();
  }, [demo]);
  useEffect(() => {
    if (demo || Platform.OS !== "android" || !active || offline) return;
    void checkForUpdates(false);
  }, [active, demo, offline]);
  useEffect(() => {
    if (demo || Platform.OS !== "android" || status.kind !== "available") return;
    const release = status.release;
    if (offered.current === release.build) return;
    offered.current = release.build;
    Alert.alert(
      "Update available",
      (release.notes || "A newer Plane build is available.") + "\n\nVersion " + release.version,
      [
        { text: "Later", style: "cancel", onPress: () => dismissUpdate() },
        { text: "Update", onPress: () => void startUpdate() },
      ]
    );
  }, [demo, status]);
  if (demo || Platform.OS !== "android") return null;
  if (
    status.kind !== "downloading" &&
    status.kind !== "verifying" &&
    status.kind !== "installing" &&
    status.kind !== "error"
  )
    return null;
  return (
    <View
      style={[
        ui.card,
        {
          position: "absolute",
          left: 16,
          right: 16,
          bottom: insets.bottom + 16,
          zIndex: 40,
          elevation: 10,
          backgroundColor: c.surface,
          borderColor: c.line,
          padding: 12,
          gap: 8,
        },
      ]}
    >
      <Caption>{progressLabel(status)}</Caption>
      {status.kind === "error" ? (
        <View style={ui.row}>
          <Button small label="Dismiss" variant="quiet" onPress={() => dismissUpdate()} />
          {status.release ? <Button small label="Retry" variant="primary" onPress={() => void startUpdate()} /> : null}
        </View>
      ) : null}
    </View>
  );
}

export function UpdateSettings() {
  const { demo, offline } = useSession();
  const status = useUpdateStatus();
  const android = Platform.OS === "android" && !demo;
  const busy = status.kind === "checking" || status.kind === "downloading" || status.kind === "verifying";
  if (demo) return null;
  return (
    <>
      <Section title="App" />
      <Card>
        <Row title="Version" subtitle={installedVersionLabel()} />
        {android ? (
          <View style={[ui.inset, ui.stack]}>
            {progressLabel(status) ? <Caption>{progressLabel(status)}</Caption> : null}
            {status.kind === "available" && status.release.notes ? <Caption>{status.release.notes}</Caption> : null}
            <Button
              label="Check for updates"
              disabled={offline || busy}
              busy={status.kind === "checking"}
              onPress={() => void checkForUpdates(true)}
            />
            {status.kind === "available" || (status.kind === "error" && status.release) ? (
              <Button
                label="Update"
                variant="primary"
                disabled={offline || busy}
                busy={status.kind === "downloading" || status.kind === "verifying"}
                onPress={() => void startUpdate()}
              />
            ) : null}
          </View>
        ) : (
          <View style={ui.inset}>
            <Caption>
              Open TestFlight and choose Plane to update. Turn on Automatic Updates there to get new builds.
            </Caption>
          </View>
        )}
      </Card>
    </>
  );
}
