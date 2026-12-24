/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Linking, Modal, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { PageTree } from "./page-tree";
import { failure, PlaneError, request } from "./api";
import { origin, slug } from "./deployment";
import { isId } from "./logic";
import {
  alreadyLinkedMessage,
  asIssueLinks,
  clipTitle,
  duplicateLink,
  issueLinksPath,
  linkLabel,
  nativeLinkRoute,
  normalizeLinkUrl,
  pageWebUrl,
  safeOpenUrl,
  type IssueLink,
  type ProjectPage,
} from "./links";
import { useAction, useRead, useSession } from "./session";
import {
  Button,
  Caption,
  Card,
  Field,
  Heading,
  Icon,
  Load,
  Row,
  Section,
  ui,
  useColors,
} from "./ui";

const deploy = { origin, slug };

export function ItemLinks({ project, issue }: { project: string; issue: string }) {
  const router = useRouter();
  const c = useColors();
  const { width } = useWindowDimensions();
  const { refresh, offline, demo } = useSession();
  const narrow = width < 420;
  const path = issueLinksPath(slug, project, issue);
  const links = useRead<IssueLink[]>(path, isId(project) && isId(issue));
  const rows = asIssueLinks(links.data);
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const save = useAction(
    async (payload: { url: string; title: string }) => {
      if (duplicateLink(rows, payload.url, deploy)) {
        Alert.alert("Already attached", "This link is already on the work item.");
        setAdding(false);
        setUrl("");
        setTitle("");
        return;
      }
      try {
        await request(path, { body: { url: payload.url, title: payload.title } });
      } catch (error) {
        if (error instanceof PlaneError && alreadyLinkedMessage(error.message)) {
          await refresh();
          setAdding(false);
          setUrl("");
          setTitle("");
          return;
        }
        throw error;
      }
      setAdding(false);
      setUrl("");
      setTitle("");
    },
    {
      onError: (error) => Alert.alert("Couldn’t save", failure(error)),
    }
  );

  function submitUrl() {
    const href = normalizeLinkUrl(url, origin, slug);
    if (!href) {
      Alert.alert("Invalid URL", "Use an http or https address.");
      return;
    }
    save.run({ url: href, title: clipTitle(title) });
  }

  function attach(page: ProjectPage) {
    const href = pageWebUrl(origin, slug, project, page.id);
    if (!href) return;
    setPicking(false);
    save.run({ url: href, title: clipTitle(page.name || "Page") });
  }

  async function open(link: IssueLink) {
    const route = nativeLinkRoute(link.url, deploy);
    if (route) {
      router.push(route);
      return;
    }
    const href = safeOpenUrl(normalizeLinkUrl(link.url, origin, slug) || link.url);
    if (!href) {
      Alert.alert("This link can’t be opened.");
      return;
    }
    try {
      await Linking.openURL(href);
    } catch {
      Alert.alert("This link can’t be opened.");
    }
  }

  if (!isId(project) || !isId(issue)) return null;

  return (
    <>
      <Section title="Links" />
      {!demo ? <View style={ui.wrap}>
        <Button small label="Attach page" icon="document-text-outline" disabled={offline || save.busy} onPress={() => setPicking(true)} />
        <Button small label={adding ? "Hide link form" : "Add link"} icon="link-outline" disabled={offline || save.busy} onPress={() => setAdding((value) => !value)} />
      </View> : null}
      {adding ? (
        <Card pad>
          <Field
            label="URL"
            placeholder="Type or paste a URL"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            value={url}
            onChangeText={setUrl}
            maxLength={2048}
          />
          <Field
            label="Title"
            placeholder="Optional"
            value={title}
            onChangeText={setTitle}
            maxLength={255}
          />
          <View style={narrow ? ui.stack : ui.wrap}>
            <Button
              label="Add link"
              variant="primary"
              busy={save.busy}
              disabled={offline || !url.trim()}
              onPress={submitUrl}
            />
            <Button
              label="Cancel"
              disabled={save.busy}
              onPress={() => {
                setAdding(false);
                setUrl("");
                setTitle("");
              }}
            />
          </View>
        </Card>
      ) : null}
      {!links.data && !links.error ? (
        <Load error={links.error} retry={refresh} />
      ) : links.error && !links.data ? (
        <Load error={links.error} retry={refresh} />
      ) : rows.length ? (
        <Card>
          {rows.map((link) => (
            <Row
              key={link.id}
              title={linkLabel(link)}
              subtitle={nativeLinkRoute(link.url, deploy)?.startsWith("/page?") ? "Project page" : link.url}
              left={<Icon name="link-outline" color={c.primary} />}
              onPress={() => void open(link)}
            />
          ))}
        </Card>
      ) : (
        <Caption>No links yet.</Caption>
      )}
      <Modal visible={picking} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setPicking(false)}>
        <SafeAreaView style={{ flex: 1, backgroundColor: c.background }} edges={["bottom", "left", "right", "top"]}>
          <View style={[ui.inset, ui.stack, { maxWidth: 760, width: "100%", alignSelf: "center" }]}>
            <Heading title="Project page" right={<Button label="Done" small onPress={() => setPicking(false)} />} />
          </View>
          {picking ? <PageTree project={project} onPage={attach} picking /> : null}
        </SafeAreaView>
      </Modal>
    </>
  );
}
