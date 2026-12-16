/**
 * Quick open can focus the studio after the chooser restores focus. Ordinary
 * opens preserve focused text fields. Menus and dialogs keep focus.
 * After an editor action removes or
 * disables its focused control, focus returns to the root so its keyboard
 * shortcuts keep working.
 */

import { nextTick, onMounted, watchPostEffect, type ShallowRef } from "vue";
import { useMaybeWorkspaceEditor } from "../shell/workspaceEditor.ts";

export function useStudioFocus(
  root: Readonly<ShallowRef<HTMLElement | null>>,
  key: () => string,
  isActive: () => boolean,
): () => void {
  const workspace = useMaybeWorkspaceEditor();
  function focusOnOpen(element: HTMLElement, fromQuickOpen = false): void {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (active.closest('dialog[open], [role="menu"], [role="dialog"]') ||
        (!fromQuickOpen && (active.matches("input, textarea, select") || active.isContentEditable)))
    )
      return;
    element.focus({ preventScroll: true });
  }
  if (workspace) {
    watchPostEffect(() => {
      const element = root.value;
      const part = key();
      const request = workspace.studioFocusFor(part);
      if (!element || !isActive() || !request) return;
      // The parent can apply v-show after this studio's post-render effect.
      void nextTick(() => {
        if (
          root.value === element &&
          element.isConnected &&
          isActive() &&
          key() === part &&
          workspace.takeStudioFocus(request)
        )
          focusOnOpen(element, request.intent === "quick-open");
      });
    });
  } else {
    onMounted(() => {
      const element = root.value;
      if (element && isActive()) focusOnOpen(element);
    });
  }
  return function keepFocus(): void {
    void nextTick(() => {
      const element = root.value;
      const active = document.activeElement;
      if (element?.isConnected && (active === null || active === document.body))
        element.focus({ preventScroll: true });
    });
  };
}
