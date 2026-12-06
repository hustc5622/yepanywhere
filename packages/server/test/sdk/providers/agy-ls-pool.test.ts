import { describe, expect, it, vi } from "vitest";
import { AgyLanguageServerPool } from "../../../src/sdk/providers/agy-ls-pool.js";

describe("AgyLanguageServerPool", () => {
  it("coalesces concurrent calls onto a single boot and reuses the warm server", async () => {
    let bootCount = 0;
    const pool = new AgyLanguageServerPool({
      boot: async () => {
        bootCount++;
        const port = 40000 + bootCount;
        await new Promise((r) => setTimeout(r, 15));
        return {
          server: { port, token: `tok-${bootCount}` },
          isAlive: () => true,
          close: () => undefined,
        };
      },
      callServer: async (server, method) => ({ port: server.port, method }),
    });

    const [a, b] = await Promise.all([
      pool.call("/bin/agy", "GetUserStatus"),
      pool.call("/bin/agy", "GetAuthStatus"),
    ]);
    expect(bootCount).toBe(1);
    expect(a).toEqual({
      data: { port: 40001, method: "GetUserStatus" },
      reused: false,
    });
    expect(b).toEqual({
      data: { port: 40001, method: "GetAuthStatus" },
      reused: false,
    });

    const c = await pool.call("/bin/agy", "RetrieveUserQuotaSummary");
    expect(bootCount).toBe(1);
    expect(c.reused).toBe(true);
    await pool.close();
  });

  it("aborts in-flight boot and clears bootInFlight on close() so the next caller boots cleanly", async () => {
    let bootCount = 0;
    let firstAborted = false;
    let releaseFirstBoot!: () => void;
    const firstBootStarted = new Promise<void>((resolve) => {
      releaseFirstBoot = resolve;
    });
    let resolveFirstBootWait!: () => void;
    const firstBootWait = new Promise<void>((resolve) => {
      resolveFirstBootWait = resolve;
    });

    const pool = new AgyLanguageServerPool({
      boot: async (_agyPath, _proxyKey, signal) => {
        const idx = ++bootCount;
        if (idx === 1) {
          signal.addEventListener("abort", () => {
            firstAborted = true;
            resolveFirstBootWait();
          });
          releaseFirstBoot();
          await firstBootWait;
          if (signal.aborted) {
            throw new Error("boot aborted");
          }
        }
        return {
          server: { port: 41000 + idx, token: `tok-${idx}` },
          isAlive: () => true,
          close: () => undefined,
        };
      },
      callServer: async (server, method) => ({ port: server.port, method }),
    });

    const firstPromise = pool.call("/bin/agy", "GetUserStatus");
    await firstBootStarted;

    // Sign-in/out closes the pool while boot #1 is still running.
    await pool.close();
    expect(firstAborted).toBe(true);

    // Immediate subsequent call must start boot #2 rather than attaching to the
    // invalidated boot #1 promise.
    const second = await pool.call("/bin/agy", "GetUserStatus");
    expect(bootCount).toBe(2);
    expect(second).toEqual({
      data: { port: 41002, method: "GetUserStatus" },
      reused: false,
    });

    await expect(firstPromise).rejects.toThrow();
    await pool.close();
  });

  it("evicts only the dead server on concurrent local-connection failures without invalidating sibling retry boots", async () => {
    let bootCount = 0;
    let firstAlive = true;
    const closeSpy = vi.fn();

    const pool = new AgyLanguageServerPool({
      boot: async () => {
        const idx = ++bootCount;
        await new Promise((r) => setTimeout(r, 15));
        return {
          server: { port: 42000 + idx, token: `tok-${idx}` },
          isAlive: () => (idx === 1 ? firstAlive : true),
          close: () => closeSpy(idx),
        };
      },
      callServer: async (server, method) => {
        if (server.port === 42001 && !firstAlive) {
          throw new Error("fetch failed: ECONNREFUSED");
        }
        return { port: server.port, method };
      },
    });

    // Warm up server #1.
    const warm = await pool.call("/bin/agy", "GetUserStatus");
    expect(warm.data).toEqual({ port: 42001, method: "GetUserStatus" });
    expect(bootCount).toBe(1);

    // Server #1 dies before three concurrent RPCs fire.
    firstAlive = false;
    const [r1, r2, r3] = await Promise.all([
      pool.call("/bin/agy", "GetUserStatus"),
      pool.call("/bin/agy", "GetAuthStatus"),
      pool.call("/bin/agy", "RetrieveUserQuotaSummary"),
    ]);

    expect(bootCount).toBe(2);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith(1);
    expect(r1.data).toEqual({ port: 42002, method: "GetUserStatus" });
    expect(r2.data).toEqual({ port: 42002, method: "GetAuthStatus" });
    expect(r3.data).toEqual({
      port: 42002,
      method: "RetrieveUserQuotaSummary",
    });
    await pool.close();
  });

  it("evicts idle server after idleTtlMs without disturbing a new boot", async () => {
    let bootCount = 0;
    const closeSpy = vi.fn();
    const pool = new AgyLanguageServerPool({
      idleTtlMs: 25,
      boot: async () => {
        const idx = ++bootCount;
        return {
          server: { port: 43000 + idx, token: `tok-${idx}` },
          isAlive: () => true,
          close: () => closeSpy(idx),
        };
      },
      callServer: async (server) => ({ port: server.port }),
    });

    await pool.call("/bin/agy", "GetUserStatus");
    expect(bootCount).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(closeSpy).toHaveBeenCalledWith(1);

    const next = await pool.call("/bin/agy", "GetUserStatus");
    expect(bootCount).toBe(2);
    expect(next).toEqual({ data: { port: 43002 }, reused: false });
    await pool.close();
  });
});
