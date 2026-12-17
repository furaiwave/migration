import {
  configureStore,
  createSlice,
  type PayloadAction,
} from "@reduxjs/toolkit";

export interface SessionFile {
  id: string;
  name: string;
  size: number;
  type: string;
  lastModified: number;
  relativePath: string;
}
export interface WorkspaceData {
  drafts: Record<string, { value: unknown }>;
  files: Record<string, SessionFile[]>;
}
export interface WorkspaceState extends WorkspaceData {
  revision: number;
}
const workspace = createSlice({
  name: "workspace",
  initialState: { drafts: {}, files: {}, revision: 0 } as WorkspaceState,
  reducers: {
    draftChanged(
      state,
      action: PayloadAction<{ key: string; value: unknown }>,
    ) {
      state.drafts[action.payload.key] = { value: action.payload.value };
      if (!action.payload.key.startsWith("runtime.")) state.revision++;
    },
    filesChanged(
      state,
      action: PayloadAction<{ key: string; files: SessionFile[] }>,
    ) {
      const previous = state.files[action.payload.key];
      if (
        previous?.length === action.payload.files.length &&
        previous.every(
          (file, index) => file.id === action.payload.files[index].id,
        )
      )
        return;
      state.files[action.payload.key] = action.payload.files;
      state.revision++;
    },
    scopeCleared(state, action: PayloadAction<string>) {
      const matches = (key: string) =>
        key === action.payload || key.startsWith(action.payload + ".");
      for (const key of Object.keys(state.drafts))
        if (matches(key)) delete state.drafts[key];
      for (const key of Object.keys(state.files))
        if (matches(key)) delete state.files[key];
      state.revision++;
    },
    workspaceRestored(_state, action: PayloadAction<WorkspaceData>) {
      return { ...action.payload, revision: 0 };
    },
  },
});
export type SavePhase = "restoring" | "ready" | "saving" | "saved" | "error";
const persistence = createSlice({
  name: "persistence",
  initialState: {
    // Nothing is restored: the workspace lives in memory only (see lib/privacy.ts).
    phase: "ready" as SavePhase,
    savedAt: null as number | null,
  },
  reducers: {
    savePhaseChanged(
      state,
      action: PayloadAction<{ phase: SavePhase; savedAt?: number }>,
    ) {
      state.phase = action.payload.phase;
      if (action.payload.savedAt !== undefined)
        state.savedAt = action.payload.savedAt;
    },
  },
});
const activity = createSlice({
  name: "activity",
  initialState: { imports: {} as Record<string, true> },
  reducers: {
    importActivityChanged(
      state,
      action: PayloadAction<{ id: string; active: boolean }>,
    ) {
      if (action.payload.active) state.imports[action.payload.id] = true;
      else delete state.imports[action.payload.id];
    },
  },
});
export const { draftChanged, filesChanged, scopeCleared, workspaceRestored } =
  workspace.actions;
export const { savePhaseChanged } = persistence.actions;
export const { importActivityChanged } = activity.actions;
export function createWorkspaceStore() {
  return configureStore({
    reducer: {
      workspace: workspace.reducer,
      persistence: persistence.reducer,
      activity: activity.reducer,
    },
    devTools: false,
    middleware: (getDefault) =>
      getDefault({
        serializableCheck: { warnAfter: 128 },
        immutableCheck: { warnAfter: 128 },
      }),
  });
}
export const workspaceStore = createWorkspaceStore();
export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
export type RootState = ReturnType<WorkspaceStore["getState"]>;
export type AppDispatch = WorkspaceStore["dispatch"];
