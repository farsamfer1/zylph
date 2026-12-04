import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { attachMediaSession } from "./audio/mediaSession";
import "./styles/tokens.css";
import "./styles/app.css";
import { migrateLegacyStorage } from "./lib/legacyStorage";
import { initAppearance } from "./stores/appearanceStore";

const container = document.getElementById("root");
if (!container) throw new Error("#root is missing from index.html");

// Before the first paint: carry pre-rename settings over, then theme/accent/density/motion.
migrateLegacyStorage(localStorage);
initAppearance();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

/** OS media integration (MPRIS/MediaSession) belongs to the one window with the engine. */
attachMediaSession();
