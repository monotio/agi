/**
 * An editor can focus its root after rendering when opened explicitly. Focused text
 * fields, menus and dialogs keep focus. After an editor action removes or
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
  function focusOnOpen(element: HTMLElement): void {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (active.matches("input, textarea, select") ||
        active.isContentEditable ||
        active.closest('[role="menu"], [role="dialog"]'))
    )
      return;
    element.focus({ preventScroll: true });
  }
  if (workspace) {
    watchPostEffect(() => {
      const element = root.value;
      const part = key();
      if (!element || !isActive() || !workspace.hasStudioFocusRequest(part)) return;
      const origin = document.activeElement;
      // The parent can apply v-show after this studio's post-render effect.
      void nextTick(() => {
        if (
          root.value === element &&
          element.isConnected &&
          isActive() &&
          key() === part &&
          workspace.takeStudioFocus(part) &&
          document.activeElement === origin
        )
          focusOnOpen(element);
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
