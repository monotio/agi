import { createApp } from "vue";
import App from "./App.vue";
import StaleVersionNotice from "./shell/StaleVersionNotice.vue";
import { createStaleVersion, saveBeforeReload } from "./shell/staleVersion.ts";
import "./styles/tokens.css";
import "./ui/motion.css";
import "./styles/ui.css";
import "./styles/app.css";

const staleVersion = createStaleVersion({
  entry:
    [...document.scripts].find((tag) => tag.type === "module" && tag.src)?.getAttribute("src") ??
    null,
  servedPage: async () => {
    try {
      const response = await fetch(import.meta.env.BASE_URL, { cache: "no-store" });
      return response.ok ? await response.text() : null;
    } catch {
      return null;
    }
  },
  reload: () => location.reload(),
  save: saveBeforeReload,
});
// Vite reports every part the built app fails to load on demand.
window.addEventListener(
  "vite:preloadError",
  (event) => void staleVersion.partFailed(event.payload),
);

if (window.isSecureContext) {
  createApp(App).mount("#app");
  createApp(StaleVersionNotice, { notice: staleVersion }).mount(
    document.body.appendChild(document.createElement("div")),
  );
} else {
  // On plain http a browser withholds what names and checks a stored game (crypto.randomUUID and
  // crypto.subtle), so the page says why there is no game.
  document.querySelector(".first-words")!.textContent =
    "AGI IS HERE needs a secure page to make and keep games. Open this address with https, or at localhost on the computer that runs it.";
}
