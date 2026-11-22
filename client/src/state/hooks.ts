import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useDispatch, useSelector, useStore } from "react-redux";
import {
  draftChanged,
  filesChanged,
  type AppDispatch,
  type RootState,
  type WorkspaceStore,
} from "./workspaceStore";
import { sessionFiles } from "./sessionFiles";
export const useAppDispatch = useDispatch.withTypes<AppDispatch>();
export const useAppSelector = useSelector.withTypes<RootState>();
export const useAppStore = useStore.withTypes<WorkspaceStore>();
const EMPTY_FILES: never[] = [];
function initial<T>(value: T | (() => T)): T {
  return typeof value === "function" ? (value as () => T)() : value;
}
export function useSessionState<T>(
  key: string,
  initializer: T | (() => T),
): readonly [T, Dispatch<SetStateAction<T>>] {
  const store = useAppStore();
  const entry = useAppSelector((state) => state.workspace.drafts[key]);
  const [defaults, setDefaults] = useState(() => ({
    key,
    value: initial(initializer),
  }));
  let fallback = defaults.value;
  if (defaults.key !== key) {
    fallback = initial(initializer);
    setDefaults({ key, value: fallback });
  }
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!Object.hasOwn(store.getState().workspace.drafts, key))
      store.dispatch(draftChanged({ key, value: fallback }));
  }, [store, key, fallback]);
  const setValue = useCallback(
    (action: SetStateAction<T>) => {
      if (!mounted.current) return;
      const current = store.getState().workspace.drafts[key];
      const previous = current ? (current.value as T) : fallback;
      const next =
        typeof action === "function"
          ? (action as (value: T) => T)(previous)
          : action;
      if (Object.is(previous, next) && current) return;
      store.dispatch(draftChanged({ key, value: next }));
    },
    [store, key, fallback],
  );
  return [entry ? (entry.value as T) : fallback, setValue] as const;
}
export function useHasSessionDraft(key: string): boolean {
  return useAppSelector((state) => Object.hasOwn(state.workspace.drafts, key));
}
export function useSessionFiles(
  key: string,
): readonly [File[], Dispatch<SetStateAction<File[]>>] {
  const store = useAppStore();
  const references = useAppSelector(
    (state) => state.workspace.files[key] ?? EMPTY_FILES,
  );
  const files = useMemo(
    () =>
      references.flatMap((reference) => {
        const file = sessionFiles.get(reference.id);
        return file ? [file] : [];
      }),
    [references],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const setFiles = useCallback(
    (action: SetStateAction<File[]>) => {
      if (!mounted.current) return;
      const previous = (store.getState().workspace.files[key] ?? []).flatMap(
        (reference) => {
          const file = sessionFiles.get(reference.id);
          return file ? [file] : [];
        },
      );
      const next = typeof action === "function" ? action(previous) : action;
      store.dispatch(
        filesChanged({
          key,
          files: next.map((file) => sessionFiles.register(file)),
        }),
      );
    },
    [store, key],
  );
  return [files, setFiles] as const;
}
