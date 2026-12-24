/**
 * The code editors' one theme, in the app's own colours (styles/tokens.css). Monaco starts its
 * services when a theme is defined, so this waits for monacoLanguage.ts to load every editor feature.
 */
import { monaco } from "./monacoLanguage.ts";

export const CODE_THEME = "agi-is-here";

const tokens = getComputedStyle(document.documentElement);
/** A token as Monaco reads colours: six hex digits, and two more for `alpha` out of 255. */
const colour = (name: string, alpha = 255): string =>
  tokens.getPropertyValue(`--${name}`).trim() + alpha.toString(16).padStart(2, "0");
const text = (token: string, name: string) => ({
  token,
  foreground: tokens.getPropertyValue(`--${name}`).trim().slice(1),
});

monaco.editor.defineTheme(CODE_THEME, {
  base: "vs-dark",
  inherit: true,
  rules: [
    text("", "ink"),
    text("comment", "ink-3"),
    text("keyword", "warn"),
    text("function", "ink"),
    text("type.identifier", "ink"),
    text("variable", "action"),
    text("number", "ok"),
    text("string", "ok"),
    text("operator", "ink-2"),
    text("delimiter", "ink-2"),
  ],
  colors: {
    focusBorder: colour("focus"),
    foreground: colour("ink"),
    "widget.border": colour("hairline-strong"),
    "editor.background": colour("surface-0"),
    "editor.foreground": colour("ink"),
    "editor.lineHighlightBackground": colour("surface-1"),
    "editor.lineHighlightBorder": colour("surface-1", 0),
    "editor.selectionBackground": colour("action", 64),
    "editor.inactiveSelectionBackground": colour("action", 36),
    "editor.selectionHighlightBackground": colour("action", 28),
    "editor.findMatchBackground": colour("warn", 110),
    "editor.findMatchHighlightBackground": colour("warn", 48),
    "editorCursor.foreground": colour("action"),
    "editorLineNumber.foreground": colour("ink-3"),
    "editorLineNumber.activeForeground": colour("ink"),
    "editorIndentGuide.background1": colour("hairline"),
    "editorIndentGuide.activeBackground1": colour("hairline-strong"),
    "editorBracketMatch.background": colour("action", 36),
    "editorBracketMatch.border": colour("action", 100),
    "editorBracketHighlight.foreground1": colour("ink-2"),
    "editorBracketHighlight.foreground2": colour("warn"),
    "editorBracketHighlight.foreground3": colour("ok"),
    "editorBracketHighlight.unexpectedBracket.foreground": colour("danger"),
    "editorError.foreground": colour("danger"),
    "editorWarning.foreground": colour("warn"),
    "editorInfo.foreground": colour("action"),
    "editorInlayHint.background": colour("surface-2"),
    "editorInlayHint.foreground": colour("ink-2"),
    "editorWidget.background": colour("surface-2"),
    "editorWidget.border": colour("hairline-strong"),
    "editorHoverWidget.background": colour("surface-2"),
    "editorHoverWidget.border": colour("hairline-strong"),
    "editorSuggestWidget.background": colour("surface-2"),
    "editorSuggestWidget.border": colour("hairline-strong"),
    "editorSuggestWidget.selectedBackground": colour("surface-3"),
    "editorSuggestWidget.highlightForeground": colour("action"),
    "editorSuggestWidget.focusHighlightForeground": colour("action"),
    "input.background": colour("surface-0"),
    "input.foreground": colour("ink"),
    "input.placeholderForeground": colour("ink-3"),
    "list.hoverBackground": colour("surface-3"),
    "list.focusBackground": colour("surface-3"),
    "menu.background": colour("surface-2"),
    "menu.foreground": colour("ink"),
    "menu.selectionBackground": colour("surface-3"),
    "menu.selectionForeground": colour("ink"),
    "menu.separatorBackground": colour("hairline-strong"),
    "textLink.foreground": colour("action"),
    "scrollbarSlider.background": colour("ink-3", 60),
    "scrollbarSlider.hoverBackground": colour("ink-3", 100),
    "scrollbarSlider.activeBackground": colour("ink-3", 130),
    "diffEditor.insertedLineBackground": colour("ok", 24),
    "diffEditor.insertedTextBackground": colour("ok", 56),
    "diffEditor.removedLineBackground": colour("danger", 24),
    "diffEditor.removedTextBackground": colour("danger", 56),
    "diffEditor.unchangedRegionBackground": colour("surface-2"),
    "diffEditor.unchangedRegionForeground": colour("ink-2"),
    "diffEditor.unchangedCodeBackground": colour("surface-0"),
  },
});
