import type { AgySwarmSnapshotResponse } from "@yep-anywhere/shared";
import { createContext, useContext } from "react";

export type SwarmBoardTab = "workers" | "board";

export interface SwarmBoardOpenOptions {
  tab?: SwarmBoardTab;
  channel?: string;
}

export interface SwarmBoardContextValue {
  projectId: string;
  sessionId: string;
  isOpen: boolean;
  activeTab: SwarmBoardTab;
  selectedChannel: string;
  snapshot: AgySwarmSnapshotResponse | null;
  loading: boolean;
  error: boolean;
  openBoard: (options?: SwarmBoardOpenOptions) => void;
  closeBoard: () => void;
  setActiveTab: (tab: SwarmBoardTab) => void;
  setSelectedChannel: (channel: string) => void;
  refreshSnapshot: () => Promise<void>;
  publishSnapshot: (snapshot: AgySwarmSnapshotResponse) => void;
  /** Resolve a Swarm member name (`w-carbon` or `@w-carbon`) to its child conversation UUID. */
  resolveMemberConversationId: (memberName: string) => string | undefined;
}

export const SwarmBoardContext = createContext<SwarmBoardContextValue | null>(
  null,
);

export function useOptionalSwarmBoard(): SwarmBoardContextValue | null {
  return useContext(SwarmBoardContext);
}
