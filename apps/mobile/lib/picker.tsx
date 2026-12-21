/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { FlatList, Modal, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, Field, Heading, Icon, Row, ui, useColors } from "./ui";

export type Option = { id: string; name: string; detail?: string };
export function Picker({
  label,
  selected,
  choices,
  change,
  multiple = false,
  disabled = false,
  placeholder = "Choose",
}: {
  label: string;
  selected: string[];
  choices: Option[];
  change: (ids: string[]) => void;
  multiple?: boolean;
  disabled?: boolean;
  placeholder?: string;
}) {
  const c = useColors();
  const [visible, setVisible] = useState(false);
  const [search, setSearch] = useState("");
  const selectedNames = choices.filter((p) => selected.includes(p.id)).map((p) => p.name);
  return (
    <View>
      <Row
        title={selectedNames.join(", ") || placeholder}
        subtitle={label}
        disabled={disabled}
        onPress={() => {
          setSearch("");
          setVisible(true);
        }}
        right={<Icon name="chevron-expand-outline" size={19} />}
      />
      <Modal
        visible={visible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setVisible(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: c.background }} edges={["bottom", "left", "right", "top"]}>
          <View style={[ui.inset, ui.stack]}>
            <Heading title={label} right={<Button label="Done" onPress={() => setVisible(false)} small />} />
            {choices.length > 7 ? (
              <Field value={search} onChangeText={setSearch} placeholder="Search" clearButtonMode="while-editing" />
            ) : null}
          </View>
          <FlatList
            data={choices.filter((p) =>
              (p.name + " " + (p.detail || "")).toLowerCase().includes(search.trim().toLowerCase())
            )}
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => {
              const checked = selected.includes(item.id);
              return (
                <Row
                  selected={checked}
                  title={item.name}
                  subtitle={item.detail}
                  right={
                    checked ? <Icon name="checkmark-circle" /> : <Icon name="ellipse-outline" color={c.secondary} />
                  }
                  onPress={() => {
                    change(
                      multiple
                        ? checked
                          ? selected.filter((id) => id !== item.id)
                          : [...selected, item.id]
                        : [item.id]
                    );
                    if (!multiple) setVisible(false);
                  }}
                />
              );
            }}
          />
        </SafeAreaView>
      </Modal>
    </View>
  );
}
