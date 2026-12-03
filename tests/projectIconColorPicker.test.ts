// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import i18n from "../src/client/i18n";
import { ProjectIconPickerDialog } from "../src/client/pages/ProjectIconPickerDialog";
import type { Project } from "../src/client/types";

it("updates the color draft from valid HEX without closing the project dialog", async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onDialogChange = vi.fn();
  const onSave = vi.fn(async () => {});
  const project = { id: "paper", name: "Paper", icon: null, iconColor: "slate" } as Project;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  try {
    await act(async () => root.render(createElement(ProjectIconPickerDialog, { project, open: true, onOpenChange: onDialogChange, onSave })));
    const trigger = document.querySelector<HTMLButtonElement>(".project-icon-custom-color")!;
    await act(async () => trigger.click());
    const popup = document.querySelector<HTMLElement>(".project-color-picker")!;
    expect(popup.closest(".dialog-content")).not.toBeNull();
    const hex = popup.querySelector<HTMLInputElement>("input[type=text]")!;
    const typeHex = (value: string) => act(async () => {
      setValue.call(hex, value);
      hex.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await typeHex("#ff");
    expect(hex.value).toBe("#ff");
    const save = document.querySelector<HTMLButtonElement>(".project-icon-picker-modal .save-button")!;
    expect(save.disabled).toBe(true);
    await typeHex("FF0000");
    expect(save.disabled).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    expect([...popup.querySelectorAll<HTMLInputElement>("input[type=range]")].map((input) => input.value)).toEqual(["0", "100", "100"]);

    await act(async () => popup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".project-color-picker")).toBeNull();
    expect(onDialogChange).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    expect(document.querySelector<HTMLInputElement>(".project-color-hex input")?.value).toBe("#ff0000");
    await act(async () => document.querySelector<HTMLButtonElement>(".project-color-picker-header button")!.click());
    await act(async () => save.click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith("paper", { iconColor: "#ff0000" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
