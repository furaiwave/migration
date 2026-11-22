import { useEffect } from "react";
import { useAppSelector } from "@/state/hooks";
import { workspaceStore, importActivityChanged } from "@/state/workspaceStore";
import { sessionId } from "@/state/sessionFiles";
export const hasActiveImport = () =>
  Object.keys(workspaceStore.getState().activity.imports).length > 0;
export function useHasActiveImport() {
  return useAppSelector(
    (state) => Object.keys(state.activity.imports).length > 0,
  );
}
export function useImportActivity(running: boolean) {
  useEffect(() => {
    if (!running) return;
    const id = sessionId();
    workspaceStore.dispatch(importActivityChanged({ id, active: true }));
    return () => {
      workspaceStore.dispatch(importActivityChanged({ id, active: false }));
    };
  }, [running]);
}
