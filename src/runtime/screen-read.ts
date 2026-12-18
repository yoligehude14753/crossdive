// Classify a window read for the CLI and MCP.
// Call screenReadStatus with the driver's ScreenState.
// Uses only the current observation, never a cached screen or a screenshot.
import type { ScreenState } from "../contracts.js";

export type ReadStatus = "readable" | "empty" | "permission-denied" | "unavailable";

export function screenFailure(message: string): "permission-denied" | "unavailable" {
  return /^(?:permission-denied:|(?:accessibility|screen recording) permission not granted\b)/i.test(message.trim())
    ? "permission-denied" : "unavailable";
}

function meaningful(value?: string): boolean {
  const text = value?.trim();
  return !!text && !/^(?:unknown|\(unknown\)|\(untitled\)|untitled|n\/a|[-—])$/i.test(text);
}

export function screenReadStatus(state: ScreenState): ReadStatus {
  const note = state.note?.trim() ?? "";
  if (/^unavailable:|tree walked from the desktop root/i.test(note)) return "unavailable";
  if (screenFailure(note) === "permission-denied") return "permission-denied";
  if (meaningful(state.windowTitle)) return "readable";
  const control = state.elements.some(el =>
    !/^(?:AX)?(?:Application|Desktop|Root)$/i.test(el.role) &&
    (meaningful(el.label) || meaningful(el.value) ||
      (el.clickable === true && /button|checkbox|textfield|link|slider|edit|menuitem/i.test(el.role))));
  return control ? "readable" : "empty";
}
