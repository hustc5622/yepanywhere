import { afterEach, describe, expect, it, vi } from "vitest";
import type { ACPClient } from "../../../src/sdk/providers/acp/client.js";
import {
  claimWarmAgyClient,
  closeAllAgyWarmClients,
  resetAgyWarmStateForTests,
  setAgyWarmConnectorForTests,
  warmAgyClient,
} from "../../../src/sdk/providers/agy-prepare.js";

function createFakeClient(alive = true) {
  let isAlive = alive;
  const close = vi.fn(() => {
    isAlive = false;
  });
  return {
    client: {
      isAlive: () => isAlive,
      close,
    } as unknown as ACPClient,
    close,
    kill: () => {
      isAlive = false;
    },
  };
}

describe("agy warm ACP client pool", () => {
  afterEach(async () => {
    await resetAgyWarmStateForTests();
  });

  it("deduplicates concurrent warms for the same cwd and claims once", async () => {
    const fake = createFakeClient();
    const connector = vi.fn(async () => fake.client);
    setAgyWarmConnectorForTests(connector);

    await Promise.all([
      warmAgyClient({ cwd: "/tmp/agy-warm-a" }),
      warmAgyClient({ cwd: "/tmp/agy-warm-a" }),
    ]);
    expect(connector).toHaveBeenCalledTimes(1);

    const claimed = await claimWarmAgyClient("/tmp/agy-warm-a");
    expect(claimed).toBe(fake.client);
    expect(await claimWarmAgyClient("/tmp/agy-warm-a")).toBeNull();
  });

  it("evicts and closes the previous project when warming a different cwd", async () => {
    const first = createFakeClient();
    const second = createFakeClient();
    const connector = vi
      .fn<(_cwd: string) => Promise<ACPClient>>()
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client);
    setAgyWarmConnectorForTests(connector);

    await warmAgyClient({ cwd: "/tmp/agy-warm-1" });
    await warmAgyClient({ cwd: "/tmp/agy-warm-2" });

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(await claimWarmAgyClient("/tmp/agy-warm-1")).toBeNull();
    expect(await claimWarmAgyClient("/tmp/agy-warm-2")).toBe(second.client);
  });

  it("discards a warm client that exited while idle", async () => {
    const fake = createFakeClient();
    setAgyWarmConnectorForTests(async () => fake.client);

    await warmAgyClient({ cwd: "/tmp/agy-warm-dead" });
    fake.kill();

    expect(await claimWarmAgyClient("/tmp/agy-warm-dead")).toBeNull();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("closes pooled clients on closeAllAgyWarmClients", async () => {
    const fake = createFakeClient();
    setAgyWarmConnectorForTests(async () => fake.client);

    await warmAgyClient({ cwd: "/tmp/agy-warm-close" });
    await closeAllAgyWarmClients();

    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(await claimWarmAgyClient("/tmp/agy-warm-close")).toBeNull();
  });

  it("re-warms instead of renewing TTL when a pooled client died while idle", async () => {
    const dead = createFakeClient();
    const fresh = createFakeClient();
    const connector = vi
      .fn<(_cwd: string) => Promise<ACPClient>>()
      .mockResolvedValueOnce(dead.client)
      .mockResolvedValueOnce(fresh.client);
    setAgyWarmConnectorForTests(connector);

    await warmAgyClient({ cwd: "/tmp/agy-warm-rewarm" });
    dead.kill();

    await warmAgyClient({ cwd: "/tmp/agy-warm-rewarm" });
    expect(connector).toHaveBeenCalledTimes(2);
    expect(dead.close).toHaveBeenCalledTimes(1);
    expect(await claimWarmAgyClient("/tmp/agy-warm-rewarm")).toBe(fresh.client);
  });

  it("cancels an in-flight warm handshake when claimWarmAgyClient signal aborts", async () => {
    let warmSignal: AbortSignal | undefined;
    setAgyWarmConnectorForTests(
      (_cwd, signal) =>
        new Promise<ACPClient>((_resolve, reject) => {
          warmSignal = signal;
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );

    const warmPromise = warmAgyClient({ cwd: "/tmp/agy-warm-abort" });
    const claimController = new AbortController();
    const claimPromise = claimWarmAgyClient(
      "/tmp/agy-warm-abort",
      claimController.signal,
    );
    claimController.abort();

    expect(await claimPromise).toBeNull();
    expect(warmSignal?.aborted).toBe(true);
    await expect(warmPromise).rejects.toThrow("aborted");
  });

  it("aborts claimed in-flight warm handshakes during closeAllAgyWarmClients", async () => {
    let warmSignal: AbortSignal | undefined;
    setAgyWarmConnectorForTests(
      (_cwd, signal) =>
        new Promise<ACPClient>((_resolve, reject) => {
          warmSignal = signal;
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );

    const warmPromise = warmAgyClient({ cwd: "/tmp/agy-warm-shutdown" });
    const claimPromise = claimWarmAgyClient("/tmp/agy-warm-shutdown");

    await closeAllAgyWarmClients();
    expect(warmSignal?.aborted).toBe(true);
    expect(await claimPromise).toBeNull();
    await expect(warmPromise).rejects.toThrow("aborted");
  });
});
