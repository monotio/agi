/**
 * The control that gets the keyboard back when what opens now closes: the one holding it, or the
 * menu's own button when a menu item, which leaves with its menu, does the opening.
 */
export function returnFocusTarget(): HTMLElement | null {
  const active = document.activeElement;
  const menu = active?.closest('[role="menu"]')?.id;
  const target = menu ? document.querySelector(`[aria-controls="${CSS.escape(menu)}"]`) : active;
  return target instanceof HTMLElement ? target : null;
}
