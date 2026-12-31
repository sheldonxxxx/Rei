import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ErrorBoundary, PageError } from "./components/ErrorBoundary.tsx";
import { TooltipProvider } from "./components/primitives/tooltip.tsx";
import { navigate, redirectHashRoute } from "./lib/route.ts";
import { ThemeProvider } from "./lib/theme.tsx";
import { leaveSafely } from "./lib/unsaved.tsx";
import { followVisibleViewport } from "./lib/viewport.ts";
import "./index.css";

// An old hash link ("/#/s/<id>") becomes its path ("/s/<id>") before anything reads the address.
redirectHashRoute();

// Safari's dynamic viewport can lag behind the window; the app shell follows what is actually on screen.
followVisibleViewport();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <TooltipProvider delayDuration={400}>
        <ErrorBoundary
          fallback={(retry) => (
            <main className="auth">
              <PageError onRetry={retry} />
            </main>
          )}
        >
          <App />
        </ErrorBoundary>
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>,
);

// Service worker: app shell only (see public/sw.js). Skipped in dev so it never serves stale modules.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  });
}

// A notification clicked while the app is open asks the window to move to its place, so nothing reloads.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: unknown; path?: unknown } | null;
    const path = data?.type === "navigate" && typeof data.path === "string" ? data.path : "";
    if (!((path.startsWith("/") && !path.startsWith("//")) || path.startsWith("#/"))) return;
    // The worker waits for this answer; without it (an older page) it loads the address itself.
    event.ports[0]?.postMessage({ ok: true });
    leaveSafely(() => navigate(path));
  });
}
