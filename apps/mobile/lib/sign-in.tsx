/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as SecureStore from "expo-secure-store";
import { useState } from "react";
import { Image, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { checkEmail, failure, pendingLogoutKey, signIn, signOut } from "./api";
import type { Team } from "./contracts";
import { origin } from "./deployment";
import { Body, Button, Caption, Field, Heading, Screen, ui, useColors } from "./ui";

export function SignIn({ onSuccess, onDemo }: { onSuccess: (team: Team) => void; onDemo: () => void }) {
  const c = useColors();
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState<"password" | "code" | null>(null);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const address = email.trim().toLowerCase();
  const canSubmit = !!address && (mode ? !!secret : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address));
  async function proceed() {
    if (busy || !canSubmit) return;
    setBusy(true);
    setError("");
    try {
      if (!mode) {
        if (await SecureStore.getItemAsync(pendingLogoutKey)) await signOut();
        setMode(await checkEmail(address));
      } else {
        const team = await signIn(address, mode === "code" ? secret.trim() : secret, mode);
        setSecret("");
        onSuccess(team);
      }
    } catch (err) {
      setError(failure(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.background }}>
      <Screen keyboard>
        <View style={[ui.stack, { maxWidth: 440, width: "100%", marginHorizontal: "auto", marginTop: 45 }]}>
          <Image
            source={require("../assets/plane.png")}
            style={{ width: 66, height: 66, borderRadius: 16 }}
            accessibilityLabel="Plane"
          />
          <Heading title="Sign in to Plane" subtitle={origin.slice(8)} />
          {mode ? (
            <View style={ui.stack}>
              <Body>{mode === "code" ? "Enter the sign-in code sent to " + address : address}</Body>
              <Field
                key={mode}
                label={mode === "code" ? "Email code" : "Password"}
                value={secret}
                onChangeText={setSecret}
                autoCapitalize="none"
                autoComplete={mode === "code" ? "one-time-code" : "current-password"}
                secureTextEntry={mode === "password"}
                editable={!busy}
                returnKeyType="go"
                onSubmitEditing={proceed}
              />
            </View>
          ) : (
            <Field
              label="Work email"
              placeholder="name@example.com"
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              editable={!busy}
              autoComplete="email"
              autoCapitalize="none"
              returnKeyType="next"
              onSubmitEditing={proceed}
            />
          )}
          {error ? <Caption color={c.danger}>{error}</Caption> : null}
          <Button
            variant="primary"
            label={mode ? "Sign in" : "Continue"}
            busy={busy}
            disabled={!canSubmit}
            onPress={proceed}
          />
          <Button variant="quiet" label="Try a demo" disabled={busy} onPress={onDemo} />
          <Caption>Explore a local sample workspace. No account or network changes.</Caption>
          {mode ? (
            <Button
              variant="quiet"
              label={mode === "code" ? "Use another email or request a new code" : "Use another email"}
              disabled={busy}
              onPress={() => {
                setMode(null);
                setSecret("");
                setError("");
              }}
            />
          ) : null}
        </View>
      </Screen>
    </SafeAreaView>
  );
}
