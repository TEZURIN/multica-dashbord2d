"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { defaultStorage } from "../platform/storage";
import { createWorkspaceAwareStorage, registerForWorkspaceRehydration } from "../platform/workspace-storage";
import type { TreeOffset } from "./layout";

interface PersistedWorkTree {
  /** Issue ids whose sub-issues are folded into them. */
  folded: string[];
  seenByUser: Record<string, number>;
  /** How far each card was dragged from its tidy place, by issue id. */
  offsets: Record<string, TreeOffset>;
  /** The agent the last tasks were given to here. */
  agentId: string | null;
}

interface WorkTreeState extends PersistedWorkTree {
  setFolded: (id: string, folded: boolean) => void;
  unfold: (ids: readonly string[]) => void;
  setOffset: (id: string, offset: TreeOffset) => void;
  tidyUp: () => void;
  visit: (user: string, when: number) => void;
  setAgentId: (agentId: string) => void;
}

const INITIAL: PersistedWorkTree = { folded: [], offsets: {}, agentId: null, seenByUser: {} };

/** How this device shows the Work tree. Per workspace. */
export const useWorkTreeStore = create<WorkTreeState>()(
  persist(
    (set) => ({
      ...INITIAL,
      setFolded: (id, folded) =>
        set((s) => {
          if (s.folded.includes(id) === folded) return s;
          return { folded: folded ? [...s.folded, id] : s.folded.filter((other) => other !== id) };
        }),
      unfold: (ids) =>
        set((s) => (s.folded.some((id) => ids.includes(id)) ? { folded: s.folded.filter((id) => !ids.includes(id)) } : s)),
      setOffset: (id, offset) => set((s) => ({ offsets: { ...s.offsets, [id]: offset } })),
      visit: (user, when) => set((s) => ({ seenByUser: { ...s.seenByUser, [user]: when } })),
      tidyUp: () => set({ offsets: {} }),
      setAgentId: (agentId) => set({ agentId }),
    }),
    {
      name: "multica_work_tree",
      storage: createJSONStorage(() => createWorkspaceAwareStorage(defaultStorage)),
      partialize: ({ folded, offsets, agentId, seenByUser }): PersistedWorkTree => ({ folded, offsets, agentId, seenByUser }),
      // A workspace switch rehydrates over the previous workspace's state.
      merge: (persisted, current) => ({ ...current, ...INITIAL, ...(persisted as Partial<PersistedWorkTree> | undefined) }),
    },
  ),
);

registerForWorkspaceRehydration(() => useWorkTreeStore.persist.rehydrate());
