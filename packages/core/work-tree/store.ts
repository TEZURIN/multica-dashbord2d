"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { defaultStorage } from "../platform/storage";
import { createWorkspaceAwareStorage, registerForWorkspaceRehydration } from "../platform/workspace-storage";
import type { TreeOffset } from "./layout";

interface PersistedWorkTree {
  seenByUser: Record<string, number>;
  /** How far each card was dragged from its tidy place, by issue id. */
  offsets: Record<string, TreeOffset>;
  /** The agent the last tasks were given to here. */
  agentId: string | null;
  /** Finished work is left out of the tree. */
  hideDone: boolean;
}

interface WorkTreeState extends PersistedWorkTree {
  setOffset: (id: string, offset: TreeOffset) => void;
  tidyUp: () => void;
  visit: (user: string, when: number) => void;
  setAgentId: (agentId: string) => void;
  setHideDone: (hideDone: boolean) => void;
}

const INITIAL: PersistedWorkTree = { offsets: {}, agentId: null, hideDone: false, seenByUser: {} };

/** How this device shows the Work tree. Per workspace. */
export const useWorkTreeStore = create<WorkTreeState>()(
  persist(
    (set) => ({
      ...INITIAL,
      setOffset: (id, offset) => set((s) => ({ offsets: { ...s.offsets, [id]: offset } })),
      visit: (user, when) => set((s) => ({ seenByUser: { ...s.seenByUser, [user]: when } })),
      tidyUp: () => set({ offsets: {} }),
      setAgentId: (agentId) => set({ agentId }),
      setHideDone: (hideDone) => set({ hideDone }),
    }),
    {
      name: "multica_work_tree",
      storage: createJSONStorage(() => createWorkspaceAwareStorage(defaultStorage)),
      partialize: ({ offsets, agentId, hideDone, seenByUser }): PersistedWorkTree => ({ offsets, agentId, hideDone, seenByUser }),
      // A workspace switch rehydrates over the previous workspace's state.
      merge: (persisted, current) => ({ ...current, ...INITIAL, ...(persisted as Partial<PersistedWorkTree> | undefined) }),
    },
  ),
);

registerForWorkspaceRehydration(() => useWorkTreeStore.persist.rehydrate());
