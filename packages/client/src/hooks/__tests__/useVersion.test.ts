import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { useVersion } from "../useVersion";

describe("useVersion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns stable refetch and refetchFresh references across re-renders", async () => {
    vi.spyOn(api, "getVersion").mockResolvedValue({
      current: "2026.11.0",
      latest: null,
      updateAvailable: false,
      capabilities: ["deployment"],
    });

    const { result, rerender } = renderHook(() => useVersion());
    const initialRefetch = result.current.refetch;
    const initialRefetchFresh = result.current.refetchFresh;

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.refetch).toBe(initialRefetch);
    expect(result.current.refetchFresh).toBe(initialRefetchFresh);

    rerender();
    expect(result.current.refetch).toBe(initialRefetch);
    expect(result.current.refetchFresh).toBe(initialRefetchFresh);

    await act(async () => {
      await result.current.refetchFresh();
    });
    expect(result.current.refetchFresh).toBe(initialRefetchFresh);
    expect(api.getVersion).toHaveBeenCalledTimes(2);
  });
});
