/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Crypto from "expo-crypto";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import * as Sharing from "expo-sharing";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useState } from "react";
import { Alert, Image, Modal, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { appendFile, PlaneError, request, sessionGeneration } from "./api";
import type { PendingFile, SharedFile } from "./contracts";
import { origin, slug } from "./deployment";
import { isId, localUrl } from "./logic";
import { temp } from "./media-cache";
import { useAction } from "./session";
import { Button, choose, Heading, Icon, IconButton, Row, ui, useColors } from "./ui";

function validFile(uri: string, name: string, type?: string | null, size?: number) {
  const length = size || new File(uri).size;
  if (!length) throw new PlaneError(400, "Choose a nonempty file.");
  return { uri, name, type: type || "application/octet-stream", size: length };
}
async function pick(source: "camera" | "library" | "document", limit: number): Promise<PendingFile[]> {
  if (source === "document") {
    const result = await DocumentPicker.getDocumentAsync({ multiple: limit > 1, copyToCacheDirectory: true });
    return (result.assets || []).map((f) => validFile(f.uri, f.name, f.mimeType, f.size));
  }
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ["images", "videos"], quality: 0.92 };
  if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
    throw new PlaneError(403, "Allow camera access in Settings to take a photo or clip.");
  }
  const result =
    source === "camera"
      ? await ImagePicker.launchCameraAsync(options)
      : await ImagePicker.launchImageLibraryAsync({
          ...options,
          allowsMultipleSelection: limit > 1,
          selectionLimit: limit,
        });
  return (result.assets || []).map((f) =>
    validFile(
      f.uri,
      f.fileName || "capture." + (f.type === "video" ? "mp4" : "jpg"),
      f.mimeType || (f.type === "video" ? "video/mp4" : "image/jpeg"),
      f.fileSize
    )
  );
}

export function PickFile({
  add,
  limit = 1,
  disabled = false,
  compact = false,
  label = "Add file",
}: {
  add: (items: PendingFile[]) => void;
  limit?: number;
  disabled?: boolean;
  compact?: boolean;
  label?: string;
}) {
  const picker = useAction<"camera" | "library" | "document">(
    async (source) => {
      const picked = await pick(source, limit);
      if (picked.length > limit) {
        Alert.alert("Too many files", "Choose up to " + limit + ".");
        return;
      }
      if (picked.length) add(picked);
    },
    { refresh: false }
  );
  const onPress = () =>
    choose(label, [
      { text: "Camera", onPress: () => picker.run("camera") },
      { text: "Photos and videos", onPress: () => picker.run("library") },
      { text: "Files", onPress: () => picker.run("document") },
    ]);
  const props = { label, onPress, disabled: disabled || limit < 1, busy: picker.busy };
  return compact ? <IconButton icon="attach" {...props} /> : <Button icon="attach" {...props} />;
}
export function FileDraft({
  file,
  remove,
  disabled = false,
}: {
  file: PendingFile;
  remove: () => void;
  disabled?: boolean;
}) {
  return (
    <Row
      title={file.name}
      subtitle={sizeLabel(file.size)}
      left={<Icon name="document-outline" />}
      right={<IconButton icon="close" label={"Remove " + file.name} onPress={remove} disabled={disabled} />}
    />
  );
}
function sizeLabel(bytes: number) {
  return bytes > 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.ceil(bytes / 1024)) + " KB";
}

export const attachments = (project: string, issue: string) =>
  "/api/assets/v2/workspaces/" + slug + "/projects/" + project + "/issues/" + issue + "/attachments/";

type Signed = { upload_data: { url: string; fields: Record<string, string> }; asset_id: string };
export async function upload(project: string, issue: string, file: PendingFile) {
  const version = sessionGeneration(),
    base = attachments(project, issue);
  const { upload_data, asset_id } = await request<Signed>(base, {
    body: { name: file.name, size: file.size, type: file.type },
  });
  const destination = new URL(upload_data.url, origin);
  if (destination.protocol !== "https:" || destination.username || destination.password || !isId(asset_id)) {
    throw new PlaneError(400, "Plane returned an invalid upload destination.");
  }
  const body = new FormData();
  for (const [key, value] of Object.entries(upload_data.fields)) body.append(key, value);
  appendFile(body, "file", file);
  // Only the signed form belongs on object storage. Session cookies remain on Plane.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const result = await fetch(destination.href, {
      method: "POST",
      credentials: "omit",
      body,
      signal: controller.signal,
    });
    if (!result.ok || version !== sessionGeneration())
      throw new PlaneError(400, "Upload unsuccessful. Try a smaller file.");
    await request(base + asset_id + "/", { method: "PATCH", body: {} });
    return asset_id;
  } finally {
    clearTimeout(timeout);
  }
}
function Clip({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri);
  return <VideoView player={player} style={ui.flex} nativeControls contentFit="contain" />;
}
export function Attachment({ file }: { file: SharedFile }) {
  const c = useColors();
  const [cached, setCached] = useState<File>();
  const image = /^image\/(jpeg|png|webp|gif|heic)$/.test(file.type),
    video = /^video\/(mp4|quicktime|webm)$/.test(file.type);
  const preview = image || video;
  useEffect(
    () => () => {
      if (cached?.exists) cached.delete();
    },
    [cached]
  );
  const share = useAction<File>(
    async (entry) => {
      if (!(await Sharing.isAvailableAsync())) throw new PlaneError(400, "File sharing is unavailable on this device.");
      await Sharing.shareAsync(entry.uri, { mimeType: file.type, dialogTitle: file.name });
    },
    { refresh: false }
  );
  const open = useAction(
    async () => {
      const url = localUrl(file.url, origin),
        version = sessionGeneration();
      if (!url) throw new PlaneError(400, "This file is unavailable.");
      const folder = temp();
      folder.create({ intermediates: true, idempotent: true });
      const name = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
      const entry = new File(folder, Crypto.randomUUID() + "-" + name);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120_000);
      try {
        const response = await fetch(url, {
          credentials: "include",
          signal: controller.signal,
          headers: { "Cache-Control": "no-store" },
        });
        if (!response.ok) throw new PlaneError(404, "This file is no longer available.");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (version !== sessionGeneration()) return;
        entry.create();
        entry.write(bytes);
        setCached(entry);
        if (!preview) share.run(entry);
      } finally {
        clearTimeout(timeout);
      }
    },
    { refresh: false }
  );
  return (
    <>
      <Row
        title={file.name}
        subtitle={sizeLabel(file.size)}
        left={<Icon name={image ? "image-outline" : video ? "film-outline" : "document-outline"} />}
        disabled={open.busy || share.busy}
        onPress={() => open.run()}
        right={<Icon name={open.busy ? "hourglass-outline" : preview ? "eye-outline" : "share-outline"} />}
      />
      {preview && cached ? (
        <Modal visible onRequestClose={() => setCached(undefined)} animationType="slide">
          <SafeAreaView style={[ui.flex, ui.inset, { backgroundColor: c.background }]}>
            <Heading title="Preview" right={<Button small label="Close" onPress={() => setCached(undefined)} />} />
            {video ? (
              <Clip uri={cached.uri} />
            ) : (
              <Image source={{ uri: cached.uri }} style={ui.flex} resizeMode="contain" accessibilityLabel={file.name} />
            )}
            <Button label="Share file" icon="share-outline" busy={share.busy} onPress={() => share.run(cached)} />
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}
