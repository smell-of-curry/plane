/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { Alert, Linking, Platform, View } from "react-native";
import { origin, slug } from "./deployment";
import { useSession } from "./session";
import { Body, Button, Caption, Card, ui } from "./ui";

const ALLOW = "Allow alerts on this phone";
const SETTINGS = "Allow notifications in device settings";
const storeOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const dismissKey = (me: string) => ["plane", "pushPrompt", slug, me].join(".");

function productionPhone() {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return false;
  if (Platform.OS === "android" && !Constants.expoConfig?.extra?.plane?.androidPush) return false;
  // CI simulator builds point at the local fixture host.
  if (origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost")) return false;
  return true;
}

export function DeviceAlerts() {
  const { team, active, offline, pushStatus, enablePush, demo } = useSession();
  const me = team.me;
  const [hiddenFor, setHiddenFor] = useState<string | null>(null);
  const [readyFor, setReadyFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const current = useRef(me);
  current.current = me;

  useEffect(() => {
    if (demo || !productionPhone() || !me) return;
    let live = true;
    setReadyFor(null);
    setHiddenFor(null);
    setBusy(false);
    locked.current = false;
    async function readDismissal() {
      const value = await SecureStore.getItemAsync(dismissKey(me)).catch(() => null);
      if (!live || current.current !== me) return;
      if (value === "1") setHiddenFor(me);
      setReadyFor(me);
    }
    void readDismissal();
    return () => {
      live = false;
    };
  }, [demo, me]);

  const needs = pushStatus === ALLOW || pushStatus === SETTINGS;
  if (
    demo ||
    !active ||
    offline ||
    !team.preferences.push ||
    !productionPhone() ||
    !needs ||
    readyFor !== me ||
    hiddenFor === me
  )
    return null;

  const settings = pushStatus === SETTINGS;
  async function allow() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    const owner = me;
    try {
      if (settings) await Linking.openSettings();
      else await enablePush();
    } catch {
      Alert.alert(
        "Couldn’t open notification settings",
        "Use your phone’s Settings app to allow notifications for Plane."
      );
    } finally {
      if (current.current === owner) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  async function later() {
    if (locked.current) return;
    locked.current = true;
    const owner = me;
    setHiddenFor(owner);
    try {
      await SecureStore.setItemAsync(dismissKey(owner), "1", storeOptions);
    } catch {
      // Keep this session hidden even if the phone cannot persist the choice.
    } finally {
      if (current.current === owner) locked.current = false;
    }
  }

  return (
    <Card pad>
      <View accessibilityLiveRegion="polite" style={ui.stack}>
        <Body strong>Mobile notifications</Body>
        <Caption>{pushStatus}</Caption>
        <View style={ui.wrap}>
          <Button
            small
            variant="primary"
            label={settings ? "Open settings" : "Allow alerts"}
            busy={busy}
            disabled={busy}
            onPress={() => void allow()}
          />
          <Button small variant="quiet" label="Not now" disabled={busy} onPress={() => void later()} />
        </View>
      </View>
    </Card>
  );
}
