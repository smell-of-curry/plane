/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@makeplane/propel/components/button";
import { isAxiosError } from "axios";

export function errorMessage(error: unknown, fallback: string): string {
  if (!isAxiosError(error)) return fallback;
  if (error.response?.status === 409)
    return "This item changed while you were editing. Copy your changes, then reopen it to see the latest version.";
  const payload: unknown = error.response?.data;
  if (typeof payload === "object" && payload !== null) {
    const first = Object.values(payload).flat()[0];
    if (typeof first === "string") return first;
  }
  return fallback;
}

type Form = {
  title: string;
  label: string;
  action: string;
  initial?: string;
  multiline?: boolean;
  colors?: boolean;
  color?: string;
  choices?: { id: string; name: string }[];
  submit: (value: string, color: string, newName?: string) => Promise<void>;
};
export const noteColors = ["#fff0b1", "#f9d9ce", "#ccecdf", "#dcdcf9", "#d1e6fc"];
export function BoardDialog({ form, close }: { form: Form; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [value, setValue] = useState(form.initial ?? form.choices?.[0]?.id ?? "");
  const [newName, setNewName] = useState("");
  const creating = !!form.choices && value === "new";
  const valid = !!value.trim() && (!creating || !!newName.trim());
  const [color, setColor] = useState(form.color || noteColors[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      className="design-board-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !valid) return;
          setBusy(true);
          setError("");
          try {
            await form.submit(value.trim(), color, creating ? newName.trim() : undefined);
            close();
          } catch (cause) {
            setError(errorMessage(cause, "Could not save your changes. Please try again."));
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2 id={title}>{form.title}</h2>
        <label className="design-board-field">
          {form.label}
          {form.choices ? (
            <select value={value} onChange={(event) => setValue(event.target.value)} required>
              {form.choices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.name}
                </option>
              ))}
              <option value="new">Create a new board…</option>
            </select>
          ) : form.multiline ? (
            <textarea
              required
              maxLength={16000}
              rows={6}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          ) : (
            <input required maxLength={255} value={value} onChange={(event) => setValue(event.target.value)} />
          )}
        </label>
        {creating && (
          <label className="design-board-field">
            New board name
            <input required maxLength={255} value={newName} onChange={(event) => setNewName(event.target.value)} />
          </label>
        )}
        {form.colors && (
          <fieldset className="design-board-swatches">
            <legend>Note color</legend>
            {noteColors.map((swatch, index) => (
              <button
                key={swatch}
                type="button"
                aria-label={["Butter", "Peach", "Mint", "Lavender", "Sky"][index]}
                aria-pressed={swatch === color}
                style={{ background: swatch }}
                onClick={() => setColor(swatch)}
              />
            ))}
          </fieldset>
        )}
        {error && (
          <p role="alert" className="text-danger-primary">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            size="md"
            stretch="auto"
            type="button"
            variant="secondary"
            label="Cancel"
            disabled={busy}
            onClick={close}
          />
          <Button
            size="md"
            stretch="auto"
            type="submit"
            variant="primary"
            label={form.action}
            disabled={busy || !valid}
            loading={busy}
          />
        </div>
      </form>
    </dialog>
  );
}
export type BoardForm = Form;
