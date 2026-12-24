/** The width the splitter shares between the game and the editor beside it (workspace.css). */
export function splitWidth(frame: HTMLElement): number {
  const style = getComputedStyle(frame);
  const column = parseFloat(style.getPropertyValue("--parts-column")) || 0;
  const agent = parseFloat(style.paddingRight) || 0;
  return Math.max(1, frame.clientWidth - column - agent);
}
