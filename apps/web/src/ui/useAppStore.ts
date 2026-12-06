import { useCallback, useSyncExternalStore } from "react";
import type { AppState, AppStateKey, AppStore } from "../core/appStore";

/**
 * `AppStore` の全体スナップショットを `useSyncExternalStore` でリアクティブ購読するフック。
 */
export function useAppState(store: AppStore): Readonly<AppState> {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(onStoreChange),
    [store],
  );
  const getSnapshot = useCallback(() => store.getState(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * `AppStore` の特定キーだけを購読し、関係のない状態更新による不要な再レンダリングを防止するフック。
 */
export function useAppStateKey<K extends AppStateKey>(store: AppStore, key: K): AppState[K] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribeKey(key, onStoreChange),
    [store, key],
  );
  const getSnapshot = useCallback(() => store.get(key), [store, key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
