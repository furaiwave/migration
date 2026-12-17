import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Provider } from "react-redux";
import { workspaceStore } from "./state/workspaceStore";
import { purgeBrowserData } from "./lib/browserStorage";
import { recoverRunningWork } from "./lib/privacy";
import App from "./App";

// Earlier versions kept sessions, uploaded files and drafts in the browser; remove them.
void purgeBrowserData({ keepProfiles: true });

// A transfer started before a reload keeps running on the server; reattach to it (asks the
// server, reads nothing from the browser), then show the page.
void recoverRunningWork().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Provider store={workspaceStore}>
        <App />
      </Provider>
    </StrictMode>,
  ),
);
