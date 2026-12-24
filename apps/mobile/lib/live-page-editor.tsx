/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { HocuspocusProvider } from "@hocuspocus/provider";
import { Stack } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, FlatList, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Y from "yjs";
import { request, sessionGeneration } from "./api";
import { origin, slug } from "./deployment";
import { applyEdits, editableLines, type EditableLine } from "./page-edit";
import { useAction, useSession } from "./session";
import { Button, Caption, Field, Load, ui } from "./ui";

type Props = {page: string; project: string; user: string; path: string; onClose: () => void};

function sameContent(doc: Y.Doc, buffer: ArrayBuffer) {
  const stored = new Y.Doc();
  try {
    if (!buffer.byteLength) return false;
    Y.applyUpdate(stored, new Uint8Array(buffer));
    return ["default", "title"].every((field) =>
      stored.getXmlFragment(field).toString() === doc.getXmlFragment(field).toString()
    );
  } finally {
    stored.destroy();
  }
}

export function LivePageEditor({page, project, user, path, onClose}: Props) {
  const { offline, refresh } = useSession();
  const [lines, setLines] = useState<EditableLine[]>();
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState("");
  const [ready, setReady] = useState(false);
  const [warning, setWarning] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [sent, setSent] = useState(false);
  const channel = useRef<HocuspocusProvider | null>(null);
  const dirty = extra.trim() || lines?.some((line,i) => drafts[i] != null && drafts[i] !== line.initial);
  useEffect(() => {
    let disposed = false;
    let loaded = false;
    const provider = new HocuspocusProvider({
      name: page,
      token: JSON.stringify({ id: user }),
      url: origin.replace(/^http/, "ws") + "/live/collaboration?documentType=project_page&projectId=" + project +
        "&workspaceSlug=" + encodeURIComponent(slug),
      awareness: null,
      onAuthenticationFailed: () => {
        if (disposed) return;
        setReady(false);
        setWarning("Plane couldn’t confirm editing access. Check your connection or reopen this page.");
      },
      onDisconnect: () => {
        if (disposed) return;
        setReady(false);
        setWarning("Reconnecting to the page…");
      },
      onSynced: ({state}) => {
        if (disposed || !state) return;
        if (!loaded) {
          loaded = true;
          setLines(editableLines(provider.document));
        }
        setReady(true);
        setWarning("");
      },
      onStateless: ({payload}) => {
        if (!disposed && /error|locked|archived/i.test(payload)) {
          setWarning("The page changed or could not be saved. Check your access before continuing.");
        }
      },
    });
    const timer = setTimeout(() => {
      if (!loaded && !disposed) setWarning("The editor could not connect. Try again or return to the page.");
    }, 12500);
    channel.current = provider;
    return () => {
      disposed = true;
      clearTimeout(timer);
      channel.current = null;
      provider.destroy();
      provider.document.destroy();
    };
  }, [page, project, user, attempt]);

  const save = useAction(async () => {
    const current = channel.current;
    if (!lines || !current || !current.synced || !ready || offline) return;
    const generation = sessionGeneration();
    const latest = await request<{is_locked:boolean;archived_at:string|null}>(path + "?track_visit=false");
    if (latest.is_locked || latest.archived_at) {
      setWarning("The page has been locked or archived.");
      return;
    }
    if (current !== channel.current || !current.synced || generation !== sessionGeneration()) return;
    if (!sent) {
      if (!applyEdits(current.document, lines, drafts, extra)) {
        setWarning("Someone changed this text. Copy your edits and reopen the page to review their changes.");
        return;
      }
      setSent(true);
    }
    // Live persists with a debounce. A websocket acknowledgement alone does
    // not establish that a fresh client can load the new document.
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, i < 2 ? 900 : 1900));
      if (current !== channel.current || generation !== sessionGeneration()) return;
      if (current.hasUnsyncedChanges) continue;
      const response = await fetch(origin + path + "description/", {
        credentials: "include", headers: { "Cache-Control": "no-cache" },
      });
      if (!response.ok) break;
      const buffer = await response.arrayBuffer();
      if (current !== channel.current || generation !== sessionGeneration()) return;
      if (sameContent(current.document, buffer)) {
        await refresh();
        onClose();
        return;
      }
    }
    setWarning("Plane hasn’t confirmed this save. Check again before leaving.");
  }, {refresh:false, onError: () => setWarning("Couldn’t verify the save. Check your connection and try again.")});
  function cancel() {
    if (!dirty && !sent) return onClose();
    Alert.alert(sent ? "Leave before confirmation?" : "Discard edits?", sent ? "The server may still save this change." : "Your changes will be lost.", [
      {text:"Keep editing", style:"cancel"},
      {text:sent ? "Leave" : "Discard", style:"destructive", onPress:onClose},
    ]);
  }
  return <SafeAreaView style={ui.flex} edges={["left","right","bottom"]}>
    <Stack.Screen options={{
      title: "Edit page", headerBackVisible:false, gestureEnabled:false,
      headerLeft: () => <Button variant="quiet" small label={sent ? "Close" : "Cancel"} onPress={cancel} disabled={save.busy} />,
      headerRight: () => <Button small variant="primary" label={sent ? "Check save" : "Save"} disabled={!ready || offline || !dirty} busy={save.busy} onPress={() => save.run()} />,
    }} />
    {warning || save.busy ? <View style={ui.inset}><Caption>{save.busy ? "Saving and checking the shared page…" : warning}</Caption></View> : null}
    {!lines ? warning ? <Button label="Reconnect" onPress={() => { setWarning(""); setAttempt((n) => n + 1); }} /> :
      <Load error={undefined} retry={() => setAttempt((n) => n + 1)} /> :
      <FlatList
        data={lines} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
        keyExtractor={(_, i) => String(i)}
        contentContainerStyle={[ui.inset, ui.stack, {maxWidth:760, alignSelf:"center", width:"100%"}]}
        renderItem={({item,index}) => <Field label={item.title ? "Title" : item.name}
          value={drafts[index] ?? item.initial}
          onChangeText={(text) => setDrafts((old) => ({...old,[index]:text}))}
          editable={!sent && !save.busy} multiline={!item.title} />}
        ListFooterComponent={<Field multiline editable={!sent && !save.busy} label="Add paragraphs"
          value={extra} onChangeText={setExtra} placeholder="Add more notes…" maxLength={30000} />}
      />}
  </SafeAreaView>;
}
