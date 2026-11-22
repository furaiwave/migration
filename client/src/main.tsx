import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Provider } from "react-redux";
import { workspaceStore } from "./state/workspaceStore";
import { initializeWorkspace } from "./state/sessionPersistence";
import SessionBootstrap from "./components/SessionBootstrap";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Provider store={workspaceStore}>
      <SessionBootstrap />
    </Provider>
  </StrictMode>,
);

void initializeWorkspace(workspaceStore);
