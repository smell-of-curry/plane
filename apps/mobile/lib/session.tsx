/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useNetInfo } from "@react-native-community/netinfo";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { useGlobalSearchParams, useIsFocused, useRouter } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Alert, AppState, Platform, Pressable, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  PlaneError,
  denied,
  endClientSession,
  failure,
  listen,
  pendingLogoutKey,
  request,
  sessionGeneration,
  signOut,
  teamIndex,
  teamPost,
} from "./api";
import type { Team } from "./contracts";
import { slug } from "./deployment";
import { forgetDrafts } from "./drafts";
import { foregroundChange, pushRoute } from "./logic";
import { clearPreviews } from "./media-cache";
import { createPushRegistration, serializeDevice } from "./push-registration";
import { SignIn } from "./sign-in";
import { demoTeam, demoFixture, setDemoMode } from "./demo";
import { AppUpdate } from "./update-ui";
import { clearUpdates } from "./update-client";
import { Body, Button, Icon, IconButton, Load, ui, useColors } from "./ui";

type SessionContext = {
  team: Team;
  active: boolean;
  offline: boolean;
  pushStatus: string;
  enablePush: () => Promise<void>;
  refresh: () => Promise<void>;
  refreshTeam: () => Promise<void>;
  logout: () => Promise<void>;
  demo: boolean;
};
const Session = createContext<SessionContext | null>(null);
const INDEX = ["team"];
const PUSH_KEY = "plane.push";
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: false,
    shouldShowList: true,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 300_000,
      networkMode: "always",
      retry: (attempt, error) => attempt < 1 && !denied(error),
    },
    mutations: { networkMode: "always", retry: false },
  },
});
export function useSession() {
  const value = useContext(Session);
  if (!value) throw Error("Session unavailable");
  return value;
}
export function useRead<T>(path: string, enabled = true) {
  const { team, demo } = useSession();
  const focused = useIsFocused();
  const result = useQuery<T>({
    queryKey: ["read", team.me, path],
    queryFn: ({ signal }) => request<T>(path, { signal }),
    enabled: enabled && focused && !demo,
  });
  if (demo) return { data: demoFixture<T>(path), error: undefined };
  // Subscribe to the displayed fields only. Fetch status changes during a silent
  // refresh should not redraw every section on this screen.
  return { data: denied(result.error) ? undefined : result.data, error: result.error };
}

export function useAction<T = void>(
  action: (arg: T) => Promise<unknown>,
  options: { onError?: (error: unknown) => void; refresh?: boolean; allowDemoChat?: boolean } = {}
) {
  const { refresh, demo } = useSession();
  const locked = useRef(false);
  const mutation = useMutation({
    mutationFn: async (arg: T) => {
      if (demo && !options.allowDemoChat) {
        Alert.alert("Demo mode", "This action is unavailable in the local demo. No changes were sent.");
        locked.current = false;
        return;
      }
      const version = sessionGeneration();
      try {
        await action(arg);
        if (version === sessionGeneration() && options.refresh !== false) refresh();
      } catch (error) {
        if (version === sessionGeneration()) {
          if (options.onError) options.onError(error);
          else Alert.alert("Couldn’t save", failure(error));
          if (denied(error) || (error instanceof PlaneError && error.status === 409)) refresh();
        }
      } finally {
        locked.current = false;
      }
    },
  });
  const { mutate } = mutation;
  const run = useCallback(
    (arg: T) => {
      if (locked.current) return;
      locked.current = true;
      mutate(arg);
    },
    [mutate]
  );
  return { busy: mutation.isPending, run };
}

function unregisterPush() {
  return serializeDevice(async () => {
    const token = await SecureStore.getItemAsync(PUSH_KEY);
    if (!token) return;
    await teamPost("device/", { token, remove: true });
    await SecureStore.deleteItemAsync(PUSH_KEY);
  });
}

function LiveSession({ team, children, onLogout }: { team: Team; children: ReactNode; onLogout: () => Promise<void> }) {
  const client = useQueryClient(),
    router = useRouter();
  const [active, setActive] = useState(AppState.currentState === "active");
  const { isConnected, isInternetReachable } = useNetInfo();
  const offline = isConnected === false || isInternetReachable === false;
  const [pushStatus, setPushStatus] = useState("Not connected");
  const push = useRef<ReturnType<typeof createPushRegistration> | null>(null);
  useEffect(() => {
    const registration = createPushRegistration({
      sessionGeneration,
      getPermissions: () => Notifications.getPermissionsAsync(),
      requestPermissions: () => Notifications.requestPermissionsAsync(),
      getNativeToken: () => Notifications.getDevicePushTokenAsync(),
      getExpoPushToken: async (devicePushToken) => {
        const projectId = Constants.easConfig?.projectId || Constants.expoConfig?.extra?.eas?.projectId;
        if (!projectId) throw Error("Unprovisioned");
        return (await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken })).data;
      },
      readStoredToken: () => SecureStore.getItemAsync(PUSH_KEY),
      writeStoredToken: (token) => SecureStore.setItemAsync(PUSH_KEY, token),
      clearStoredToken: () => SecureStore.deleteItemAsync(PUSH_KEY),
      postDevice: (token, remove) => teamPost<void>("device/", remove ? { token, remove: true } : { token }),
      onStatus: setPushStatus,
    });
    push.current = registration;
    return () => {
      registration.dispose();
      push.current = null;
    };
  }, [team.me, team.preferences.push]);
  // Writes invalidate dependent data, including screens deeper in the stack.
  // A live signal only needs to fetch what the user can currently see.
  const refresh = useCallback(
    () => client.invalidateQueries({ refetchType: "active" }, { cancelRefetch: false }),
    [client]
  );
  const refreshTeam = useCallback(
    () => client.refetchQueries({ queryKey: INDEX, exact: true }, { cancelRefetch: false }),
    [client]
  );
  const sync = useCallback(() => {
    // A room can change while the reader is viewing a profile or a search.
    // Recheck it on return without downloading hidden conversations now.
    void client.invalidateQueries({ queryKey: ["messages"], type: "inactive", refetchType: "none" });
    return client.refetchQueries({ type: "active" }, { cancelRefetch: false });
  }, [client]);
  const started = useRef(false);
  const lastResponse = Notifications.useLastNotificationResponse();
  const processed = useRef("");
  useEffect(() => {
    const notification = lastResponse?.notification.request;
    if (!notification || processed.current === notification.identifier) return;
    processed.current = notification.identifier;
    const route = pushRoute(notification.content.data || {}, slug);
    if (route) router.push(route);
    Notifications.clearLastNotificationResponse();
  }, [lastResponse, router]);
  useEffect(() => {
    const update = AppState.addEventListener("change", (state) => setActive(state === "active"));
    const receipt = Notifications.addNotificationReceivedListener(() => void sync());
    return () => {
      update.remove();
      receipt.remove();
    };
  }, [sync]);

  useEffect(() => {
    if (!active || offline) return;
    if (started.current) void sync();
    started.current = true;
    // A non-streaming proxy or an expired SSE connection should never leave the foreground stale.
    let lastSignal = Date.now();
    let reconnecting = false;
    const resync = setInterval(() => {
      if (Date.now() - lastSignal > 35_000) void sync();
    }, 40_000);
    let retry: ReturnType<typeof setTimeout> | undefined;
    let batch: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();
    let delay = 1_000;
    function heartbeat() {
      lastSignal = Date.now();
      delay = 1_000;
    }
    function changed() {
      if (!batch)
        batch = setTimeout(() => {
          batch = undefined;
          void sync();
        }, 230);
    }
    async function start() {
      try {
        await listen(ctrl.signal, changed, () => {
          heartbeat();
          if (reconnecting) {
            reconnecting = false;
            changed();
          }
        });
      } catch (error) {
        if (denied(error) && !ctrl.signal.aborted) void refreshTeam();
      }
      if (!ctrl.signal.aborted) {
        reconnecting = true;
        retry = setTimeout(start, delay);
        delay = Math.min(45_000, delay * 2);
      }
    }
    void start();
    return () => {
      ctrl.abort();
      clearTimeout(retry);
      clearTimeout(batch);
      clearInterval(resync);
    };
  }, [active, offline, refreshTeam, sync]);

  const register = useCallback(
    async (prompt: boolean) => {
      const registration = push.current;
      try {
        if (Platform.OS === "android" && !Constants.expoConfig?.extra?.plane?.androidPush) {
          setPushStatus("In-app alerts while Plane is open. Background push needs a configured build.");
          return;
        }
        if (Platform.OS === "android")
          await Notifications.setNotificationChannelAsync("team", {
            name: "Team",
            importance: Notifications.AndroidImportance.HIGH,
            lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
          });
        if (registration === push.current) await registration?.register(prompt);
      } catch {
        setPushStatus("Push unavailable on this phone. Tap to retry.");
      }
    },
    [team.me]
  );
  useEffect(() => {
    if (!active || offline) return;
    if (!team.preferences.push) {
      void unregisterPush().catch(() => setPushStatus("Couldn’t disconnect this phone."));
      setPushStatus("Turned off");
      return;
    }
    void register(false);
    if (Platform.OS === "android" && !Constants.expoConfig?.extra?.plane?.androidPush) return;
    const registration = push.current;
    const watch = Notifications.addPushTokenListener((native) => void registration?.register(false, native));
    return () => watch.remove();
  }, [active, offline, register, team.preferences.push]);
  const unread = team.rooms.reduce((sum, r) => sum + (r.muted ? 0 : r.unread), 0);
  useEffect(() => {
    void Notifications.setBadgeCountAsync(unread).catch(() => undefined);
  }, [unread]);
  const roomIds = team.rooms.map((room) => room.id);
  roomIds.sort();
  const allowed = roomIds.join(",");
  useEffect(() => {
    void forgetDrafts(team.me, allowed.split(",")).catch(() =>
      Alert.alert("Couldn’t clean old drafts", "Check storage access on this phone.")
    );
  }, [team.me, allowed]);
  const context = useMemo(
    () => ({
      team,
      active,
      offline,
      pushStatus,
      enablePush: () => register(true),
      refresh,
      refreshTeam,
      logout: onLogout,
      demo: false,
    }),
    [active, offline, pushStatus, team, refresh, refreshTeam, onLogout, register]
  );
  return (
    <Session.Provider value={context}>
      {children}
      <SyncAlerts />
      <AppUpdate active={active} offline={offline} />
    </Session.Provider>
  );
}
function SyncAlerts() {
  const { team, active, offline } = useSession(),
    router = useRouter();
  const c = useColors(),
    insets = useSafeAreaInsets(),
    { room } = useGlobalSearchParams<{ room?: string }>();
  const previous = useRef(team);
  const [route, setRoute] = useState<string | null>(null);
  useEffect(() => {
    const destination = foregroundChange(previous.current, team, room);
    previous.current = team;
    if (!active || offline || !team.preferences.push) setRoute(null);
    else if (destination) setRoute(destination);
  }, [team, active, offline, room]);
  useEffect(() => {
    if (!route) return;
    const expire = setTimeout(() => setRoute(null), 5000);
    return () => clearTimeout(expire);
  }, [route]);
  if (!route) return null;
  return (
    <View
      style={[
        ui.row,
        ui.card,
        {
          position: "absolute",
          top: insets.top + 6,
          left: 16,
          right: 16,
          zIndex: 50,
          elevation: 12,
          backgroundColor: c.surface,
          borderColor: c.line,
          paddingHorizontal: 10,
        },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLiveRegion="polite"
        style={[ui.row, ui.flex, { minHeight: 48 }]}
        onPress={() => {
          setRoute(null);
          router.push(route);
        }}
      >
        <Icon name="notifications-outline" />
        <Body strong lines={1}>
          {route === "/work" ? "New work update" : "New messages"}
        </Body>
      </Pressable>
      <IconButton icon="close" label="Dismiss notification" onPress={() => setRoute(null)} />
    </View>
  );
}
function SessionGate({ children }: { children: ReactNode }) {
  const c = useColors(),
    client = useQueryClient(),
    router = useRouter();
  const [closing, setClosing] = useState(false);
  const [demo, setDemo] = useState(false);
  const insets = useSafeAreaInsets();
  const demoQueryClient = useMemo(() => new QueryClient(), []);
  function startDemo() {
    // A retry started just before this tap must not finish inside the demo.
    void client.cancelQueries({ queryKey: INDEX, exact: true });
    setDemoMode(true);
    setDemo(true);
  }
  const exitDemo = useCallback(() => {
    setDemoMode(false);
    demoQueryClient.clear();
    void client.invalidateQueries({ queryKey: INDEX, exact: true, refetchType: "none" });
    setDemo(false);
  }, [client, demoQueryClient]);
  const demoContext = useMemo(
    () => ({
      team: demoTeam,
      active: true,
      offline: false,
      pushStatus: "Disabled in demo",
      enablePush: async () => {},
      refresh: async () => {},
      refreshTeam: async () => {},
      logout: async () => exitDemo(),
      demo: true,
    }),
    [exitDemo]
  );
  const {
    data: team,
    error,
    refetch,
  } = useQuery({ queryKey: INDEX, queryFn: ({ signal }) => teamIndex(signal), gcTime: Infinity, enabled: !demo });
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (!team?.me) return;
    try {
      clearPreviews();
    } catch {
      Alert.alert("Couldn’t clear cached file previews");
    }
  }, [team?.me]);
  useEffect(() => {
    const next = team?.me || null;
    if (previous.current && previous.current !== next) {
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== "team" });
      void forgetDrafts().catch(() => Alert.alert("Couldn’t clean local drafts"));
      if (!next) endClientSession();
    }
    previous.current = next;
  }, [team?.me, client]);
  async function logout() {
    router.replace("/");
    setClosing(true);
    try {
      await SecureStore.setItemAsync(pendingLogoutKey, "1");
      await client.cancelQueries();
      endClientSession();
      clearUpdates();
      await Promise.allSettled([
        unregisterPush(),
        forgetDrafts(),
        Notifications.dismissAllNotificationsAsync(),
        Notifications.setBadgeCountAsync(0),
      ]);
      await signOut();
    } catch {
      Alert.alert("Signed out on this phone", "Plane will finish closing the session when you reconnect.");
    } finally {
      client.clear();
      client.setQueryData(INDEX, null);
      setClosing(false);
    }
  }
  if (demo) {
    return (
      <QueryClientProvider client={demoQueryClient}>
        <Session.Provider value={demoContext}>
          <View style={{ flex: 1 }}>
            <View
              style={[
                ui.row,
                { paddingHorizontal: 12, paddingTop: insets.top + 5, paddingBottom: 5, backgroundColor: c.tint },
              ]}
            >
              <View style={ui.flex}>
                <Body strong>Demo · sample data</Body>
              </View>
              <Button small label="Exit demo" onPress={exitDemo} />
            </View>
            <SafeAreaProvider style={{ flex: 1 }}>{children}</SafeAreaProvider>
          </View>
        </Session.Provider>
      </QueryClientProvider>
    );
  }
  if (closing || team === undefined)
    return (
      <View style={{ flex: 1, justifyContent: "center", backgroundColor: c.background }}>
        <Load error={error} retry={() => void refetch()}>
          {!closing && <Button variant="quiet" label="Try a demo" onPress={startDemo} />}
        </Load>
      </View>
    );
  if (!team)
    return (
      <SignIn
        onDemo={startDemo}
        onSuccess={(value) => {
          client.setQueryData(INDEX, value);
        }}
      />
    );
  return (
    <LiveSession key={team.me} team={team} onLogout={logout}>
      {children}
    </LiveSession>
  );
}

export function AppSession({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SessionGate>{children}</SessionGate>
    </QueryClientProvider>
  );
}
