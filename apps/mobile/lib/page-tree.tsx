/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { FlatList, View } from "react-native";
import { slug } from "./deployment";
import { asProjectPages, attachablePage, projectPagesPath, type ProjectPage } from "./links";
import { useRead, useSession } from "./session";
import { Button, Empty, Field, Icon, Load, Row, ui, usePullRefresh } from "./ui";

export function PageTree({ onPage, project, picking, onCreate }: {
  onPage: (page: ProjectPage) => void;
  project: string;
  picking?: boolean;
  onCreate?: (folder?: ProjectPage) => void;
}) {
  const { refresh } = useSession();
  const pull = usePullRefresh(refresh);
  const [path, setPath] = useState<ProjectPage[]>([]);
  const [search, setSearch] = useState("");
  const parent = path.at(-1);
  const query = useRead<ProjectPage[]>(projectPagesPath(slug, project, parent?.id));
  const needle = search.trim().toLowerCase();
  const rows = asProjectPages(query.data).filter((row) =>
    !row.archived_at && (!picking || (row.node_type === "folder" ? !row.access : attachablePage(row))) && !path.some((entry) => entry.id === row.id) &&
    (row.name || "Untitled").toLowerCase().includes(needle)
  );
  function enter(next: ProjectPage[]) {
    setPath(next);
    setSearch("");
  }
  return (
    <FlatList
      {...pull}
      key={parent?.id || "root"}
      data={rows}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[ui.inset, { width: "100%", maxWidth: 760, alignSelf: "center" }]}
      keyExtractor={(row) => row.id}
      ListHeaderComponent={
        <View style={[ui.stack, { paddingBottom: 14 }]}>
          <View style={ui.wrap}>
            {parent ? <Button small icon="chevron-back" label={path.at(-2)?.name || "All pages"} onPress={() => enter(path.slice(0, -1))} /> : null}
            {onCreate ? <Button small icon="add" label="New page" onPress={() => onCreate(parent)} /> : null}
          </View>
          <Field placeholder={parent ? "Search this folder" : "Find a page or folder"} value={search} onChangeText={setSearch} clearButtonMode="while-editing" />
          {parent ? <Row title={parent.name} left={<Icon name="folder-open-outline" />} /> : null}
        </View>
      }
      ListEmptyComponent={!query.data ? <Load error={query.error} retry={refresh} /> : <Empty title={needle ? "No matching pages" : picking ? "No shared pages here" : "No pages yet"} />}
      renderItem={({ item }) => {
        const folder = item.node_type === "folder";
        return <Row title={item.name || "Untitled"} subtitle={item.access ? "Private" : item.is_locked ? "Locked" : undefined}
          left={<Icon name={folder ? "folder-outline" : "document-text-outline"} />}
          right={<Icon name={folder ? "chevron-forward" : picking ? "link-outline" : "arrow-forward-outline"} size={18} />}
          onPress={() => folder ? enter([...path, item]) : onPage(item)} />;
      }}
    />
  );
}
