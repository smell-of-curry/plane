/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import Ionicons from "@react-native-vector-icons/ionicons";
import type { ComponentProps, ComponentRef, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react-native";
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { failure } from "./api";
import type { Person } from "./contracts";
import { origin } from "./deployment";
import { keyboardOverlap, localUrl } from "./logic";

const light = {
  background: "#F7F8FA",
  surface: "#FFFFFF",
  ink: "#191C23",
  secondary: "#5D6675",
  line: "#E1E4E9",
  primary: "#0067B8",
  tint: "#E7F2FD",
  faint: "#F0F2F6",
  positive: "#107A4E",
  warning: "#996000",
  danger: "#C13333",
};
const dark: typeof light = {
  background: "#111318",
  surface: "#1C1F26",
  ink: "#F3F5F8",
  secondary: "#A9B2C1",
  line: "#343A45",
  primary: "#79BFFF",
  tint: "#17344F",
  faint: "#29303B",
  positive: "#62D5A3",
  warning: "#E8B450",
  danger: "#FF8888",
};
export const useColors = () => (useColorScheme() === "dark" ? dark : light);
export const ui = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  wrap: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  flex: { flex: 1, minWidth: 0 },
  label: { fontWeight: "600", fontSize: 16, lineHeight: 22 },
  body: { fontSize: 16, lineHeight: 23 },
  small: { fontSize: 13, lineHeight: 18 },
  big: { fontSize: 29, fontWeight: "700", letterSpacing: -0.8, lineHeight: 35 },
  stack: { gap: 12 },
  compact: { gap: 4 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 15, overflow: "hidden" },
  inset: { padding: 15 },
  center: { alignItems: "center", justifyContent: "center", gap: 12, padding: 26 },
});
export type Glyph = ComponentProps<typeof Ionicons>["name"];
export function Icon({ name, color, size = 21 }: { name: Glyph; color?: string; size?: number }) {
  const c = useColors();
  const pin = name === "pin" || name === "pin-outline";
  return (
    <Ionicons
      name={name}
      size={pin ? Math.min(20, size) : size}
      color={color || (name === "pin-outline" ? c.secondary : c.primary)}
      style={pin ? { transform: [{ rotate: "35deg" }] } : undefined}
    />
  );
}

export function Caption({ children, lines, color }: { children: ReactNode; lines?: number; color?: string }) {
  const c = useColors();
  return (
    <Text numberOfLines={lines} style={[ui.small, { color: color || c.secondary }]}>
      {children}
    </Text>
  );
}
export function Body({ children, lines, strong = false }: { children: ReactNode; lines?: number; strong?: boolean }) {
  const c = useColors();
  return (
    <Text selectable={!lines} numberOfLines={lines} style={[strong ? ui.label : ui.body, { color: c.ink }]}>
      {children}
    </Text>
  );
}

// iOS changes the scroll offset when a refresh starts. Background updates must
// never start a pull gesture, including when a suspended tab becomes visible.
export function usePullRefresh(refresh?: () => Promise<void>) {
  const [refreshing, setRefreshing] = useState(false);
  const pulling = useRef(false);
  async function onRefresh() {
    if (!refresh || pulling.current) return;
    pulling.current = true;
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      pulling.current = false;
      setRefreshing(false);
    }
  }
  return { refreshing, onRefresh };
}

// Measure the outside of the padded view, so adding the inset does not
// change the measurement. The header and demo banner sit outside this view.
export function useKeyboardSpace(enabled: boolean) {
  const frame = useRef<ComponentRef<typeof View>>(null);
  // Zero means Android already resized the view. Only a hidden keyboard
  // needs the system navigation inset below the composer.
  const [inset, setInset] = useState<number | undefined>(() =>
    enabled && Platform.OS === "ios" ? Keyboard.metrics()?.height : undefined
  );
  const measure = useCallback(() => {
    if (!enabled || Platform.OS !== "android") return;
    const top = Keyboard.metrics()?.screenY;
    const view = frame.current;
    if (top == null) {
      setInset(undefined);
      return;
    }
    view?.measureInWindow((_, y, _width, height) => {
      if (frame.current === view && Keyboard.metrics()?.screenY === top) {
        setInset(keyboardOverlap(y + height, top));
      }
    });
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    const ios = Platform.OS === "ios";
    const update = (event: KeyboardEvent) => {
      if (!ios) return measure();
      Keyboard.scheduleLayoutAnimation(event);
      setInset(event.endCoordinates.height);
    };
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", update);
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", (event) => {
      if (ios) Keyboard.scheduleLayoutAnimation(event);
      setInset(undefined);
    });
    measure();
    return () => {
      show.remove();
      hide.remove();
    };
  }, [enabled, measure]);
  return { frame, measure, inset: enabled ? (inset ?? 0) : 0, visible: enabled && inset !== undefined };
}

export function Screen({
  children,
  refresh,
  keyboard = false,
  tab = false,
}: {
  children: ReactNode;
  refresh?: () => Promise<void>;
  keyboard?: boolean;
  tab?: boolean;
}) {
  const c = useColors(),
    insets = useSafeAreaInsets(),
    pull = usePullRefresh(refresh),
    space = useKeyboardSpace(keyboard && Platform.OS === "android");
  return (
    <View
      ref={space.frame}
      onLayout={space.measure}
      style={{
        flex: 1,
        backgroundColor: c.background,
        paddingTop: tab ? insets.top : 0,
        paddingBottom: space.inset,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustKeyboardInsets={keyboard}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: tab ? 6 : 16,
          paddingBottom: tab ? 96 : insets.bottom + 30,
          maxWidth: 760,
          width: "100%",
          alignSelf: "center",
          gap: 14,
        }}
        refreshControl={refresh ? <RefreshControl {...pull} tintColor={c.primary} /> : undefined}
      >
        {children}
      </ScrollView>
    </View>
  );
}

export function Heading({ title, subtitle, right }: { title: string; subtitle?: string; right?: ReactNode }) {
  const c = useColors();
  return (
    <View style={[ui.row, { minHeight: 55 }]}>
      <View style={ui.flex}>
        <Text accessibilityRole="header" style={[ui.big, { color: c.ink }]}>
          {title}
        </Text>
        {subtitle ? <Caption>{subtitle}</Caption> : null}
      </View>
      {right}
    </View>
  );
}

export function Section({ title, action }: { title: string; action?: ReactNode }) {
  const c = useColors();
  return (
    <View style={[ui.row, { paddingTop: 6, paddingHorizontal: 3 }]}>
      <Text accessibilityRole="header" style={[ui.flex, ui.label, { fontSize: 17, color: c.ink }]}>
        {title}
      </Text>
      {action}
    </View>
  );
}
export function Card({ children, pad = false }: { children: ReactNode; pad?: boolean }) {
  const c = useColors();
  return (
    <View style={[ui.card, { borderColor: c.line, backgroundColor: c.surface }, pad && ui.inset, pad && ui.stack]}>
      {children}
    </View>
  );
}
export function Row({
  title,
  subtitle,
  left,
  right,
  onPress,
  onLongPress,
  selected = false,
  disabled = false,
}: {
  title: string;
  subtitle?: string;
  left?: ReactNode;
  right?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  selected?: boolean;
  disabled?: boolean;
}) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityState={{ disabled, selected }}
      disabled={disabled || (!onPress && !onLongPress)}
      onPress={onPress}
      onLongPress={onLongPress}
      style={({ pressed }) => [
        ui.row,
        {
          paddingHorizontal: 14,
          paddingVertical: 12,
          minHeight: 54,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: c.line,
          backgroundColor: pressed ? c.faint : selected ? c.tint : c.surface,
          opacity: disabled ? 0.48 : 1,
        },
      ]}
    >
      {left}
      <View style={ui.flex}>
        <Text
          style={[ui.label, { color: selected ? c.primary : c.ink, fontWeight: selected ? "700" : "500" }]}
          numberOfLines={2}
        >
          {title}
        </Text>
        {subtitle ? <Caption lines={2}>{subtitle}</Caption> : null}
      </View>
      {right !== undefined ? right : onPress ? <Icon name="chevron-forward" color={c.secondary} size={16} /> : null}
    </Pressable>
  );
}
export function Button({
  label,
  onPress,
  icon,
  variant = "secondary",
  disabled = false,
  busy = false,
  small = false,
}: {
  label: string;
  onPress: () => void;
  icon?: Glyph;
  variant?: "primary" | "secondary" | "quiet" | "danger";
  disabled?: boolean;
  busy?: boolean;
  small?: boolean;
}) {
  const c = useColors();
  const color = variant === "primary" ? "#FFFFFF" : variant === "danger" ? c.danger : c.primary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      hitSlop={2}
      style={({ pressed }) => [
        ui.row,
        {
          justifyContent: "center",
          minHeight: small ? 35 : 46,
          borderRadius: 11,
          gap: 6,
          paddingHorizontal: small ? 9 : 14,
          paddingVertical: 5,
          backgroundColor: variant === "primary" ? "#0067B8" : variant === "secondary" ? c.tint : "transparent",
          opacity: pressed || disabled || busy ? 0.56 : 1,
        },
      ]}
    >
      {busy ? (
        <ActivityIndicator color={color} size="small" />
      ) : icon ? (
        <Icon name={icon} color={color} size={small ? 17 : 20} />
      ) : null}
      <Text style={{ fontWeight: "600", fontSize: small ? 14 : 16, color, flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}
export function IconButton({
  icon,
  label,
  onPress,
  disabled = false,
  active = false,
  busy = false,
}: {
  icon: Glyph;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
  busy?: boolean;
}) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled || busy}
      accessibilityState={{ disabled: disabled || busy, busy, selected: active }}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active ? c.tint : pressed ? c.faint : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {busy ? <ActivityIndicator color={c.primary} /> : <Icon name={icon} size={24} />}
    </Pressable>
  );
}
export function Field({ label, style, ...props }: ComponentProps<typeof TextInput> & { label?: string }) {
  const c = useColors();
  return (
    <View style={ui.compact}>
      {label ? <Caption>{label}</Caption> : null}
      <TextInput
        placeholderTextColor={c.secondary}
        autoCorrect={false}
        accessibilityLabel={label || props.placeholder}
        {...props}
        style={[
          ui.body,
          {
            backgroundColor: c.surface,
            color: c.ink,
            borderColor: c.line,
            borderWidth: 1,
            borderRadius: 12,
            minHeight: props.multiline ? 86 : 46,
            paddingVertical: 10,
            paddingHorizontal: 13,
            textAlignVertical: props.multiline ? "top" : "center",
          },
          style,
        ]}
      />
    </View>
  );
}
export function Badge({ count, muted = false }: { count: number; muted?: boolean }) {
  const c = useColors();
  if (count <= 0) return null;
  return (
    <Text
      style={{
        color: "#FFF",
        textAlign: "center",
        fontWeight: "700",
        fontSize: 12,
        minWidth: 22,
        borderRadius: 14,
        overflow: "hidden",
        paddingHorizontal: 6,
        paddingVertical: 3,
        backgroundColor: muted ? c.secondary : "#0067B8",
      }}
    >
      {count > 99 ? "99+" : count}
    </Text>
  );
}
export function Avatar({ person, size = 39 }: { person?: Person; size?: number }) {
  const c = useColors();
  const [failed, setFailed] = useState("");
  const uri = localUrl(person?.avatar, origin);
  const style = { width: size, height: size, borderRadius: size / 2, backgroundColor: c.tint };
  if (uri && uri !== failed)
    return <Image source={{ uri, cache: "reload" }} style={style} onError={() => setFailed(uri)} />;
  return (
    <View style={[style, { alignItems: "center", justifyContent: "center" }]}>
      <Text style={{ fontWeight: "700", fontSize: size * 0.4, color: c.primary }}>
        {person?.name?.trim().slice(0, 1).toUpperCase() || "?"}
      </Text>
    </View>
  );
}
export function Empty({
  icon = "file-tray-outline",
  title,
  hint,
  action,
}: {
  icon?: Glyph;
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <View style={ui.center}>
      <Icon name={icon} size={32} />
      <Body strong>{title}</Body>
      {hint ? <Caption>{hint}</Caption> : null}
      {action}
    </View>
  );
}
export function Load({ error, retry, children }: { error: unknown; retry: () => void; children?: ReactNode }) {
  const c = useColors();
  if (error)
    return (
      <Empty
        icon="cloud-offline-outline"
        title={failure(error)}
        action={
          <>
            <Button label="Try again" onPress={retry} />
            {children}
          </>
        }
      />
    );
  return (
    <View style={ui.center}>
      <ActivityIndicator color={c.primary} accessibilityLabel="Loading" />
    </View>
  );
}
export function choose(title: string, actions: { text: string; onPress: () => void; destructive?: boolean }[]) {
  const options = actions.map(({ text, onPress, destructive }) => ({
    text,
    onPress,
    style: destructive ? ("destructive" as const) : ("default" as const),
  }));
  if (Platform.OS === "android" && actions.length > 2) {
    // Android system alerts support three actions. Show the rest through a short native menu.
    const [first, ...more] = actions;
    return Alert.alert(title, undefined, [
      { text: first.text, onPress: first.onPress },
      { text: "More options", onPress: () => choose(title, more) },
      { text: "Cancel", style: "cancel" },
    ]);
  }
  Alert.alert(title, undefined, [...options, { text: "Cancel", style: "cancel" }]);
}
