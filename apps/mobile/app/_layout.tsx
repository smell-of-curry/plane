/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Stack, DarkTheme, DefaultTheme, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useColorScheme } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AppSession } from "../lib/session";
import { useColors } from "../lib/ui";

export const unstable_settings = { initialRouteName: "(tabs)" };

export default function Root() {
  const c = useColors();
  const theme = useColorScheme() === "dark" ? DarkTheme : DefaultTheme;
  return (
    <SafeAreaProvider>
      <ThemeProvider
        value={{
          ...theme,
          colors: {
            ...theme.colors,
            primary: c.primary,
            background: c.background,
            card: c.surface,
            text: c.ink,
            border: c.line,
          },
        }}
      >
        <StatusBar />
        <AppSession>
          <Stack
            screenOptions={{
              headerBackButtonDisplayMode: "minimal",
              headerTitleStyle: { fontWeight: "600" },
              // The first controls on a board or chat aren't part of its scroll view.
              // Reserve the native bar's height even on iOS with Liquid Glass.
              headerTransparent: false,
              headerStyle: { backgroundColor: c.surface },
              scrollEdgeEffects: { top: "hidden", bottom: "hidden" },
            }}
          >
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
            <Stack.Screen name="profile" options={{ title: "Profile" }} />
            <Stack.Screen name="preferences" options={{ title: "Settings" }} />
            <Stack.Screen name="chat" options={{ title: "Conversation" }} />
            <Stack.Screen name="group" options={{ title: "New group" }} />
            <Stack.Screen name="project" options={{ title: "Modules" }} />
            <Stack.Screen name="pages" options={{ title: "Pages" }} />
            <Stack.Screen name="page" options={{ title: "Page" }} />
            <Stack.Screen name="cycles" options={{ title: "Cycles" }} />
            <Stack.Screen name="board" options={{ title: "Work items" }} />
            <Stack.Screen name="browse" options={{ title: "Work item" }} />
            <Stack.Screen name="item" options={{ title: "Work item" }} />
            <Stack.Screen name="create" options={{ title: "New work item" }} />
            <Stack.Screen name="review" options={{ title: "QA checklist" }} />
          </Stack>
        </AppSession>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
