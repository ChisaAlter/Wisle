import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { computeRelayDeviceAuthProof } from "./relay-device-auth.js";
import { RelayDeviceCredentialStore } from "./relay-device-credential-store.js";

function createTestLogger() {
  const warnings: Array<{ fields: unknown; message: string }> = [];
  const logger = {
    warnings,
    warn(fields: unknown, message: string) {
      warnings.push({ fields, message });
    },
  };
  return logger;
}

function makeProofInput(deviceId: string, deviceSecret: string, challenge: string) {
  const base = {
    serverId: "srv_test_1",
    daemonPublicKeyB64: "daemon_pub_b64",
    clientPublicKeyB64: "client_pub_b64",
    deviceId,
    challenge,
  };
  return {
    ...base,
    proof: computeRelayDeviceAuthProof(deviceSecret, base),
  };
}

describe("RelayDeviceCredentialStore locking & revocation serialization", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    for (const dir of cleanup.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a) stale pre-opened store instance cannot clobber concurrent revokeDevice", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-a-"));
    cleanup.push(home);

    const setup = new RelayDeviceCredentialStore(home);
    const issued = setup.issueDevice("Pixel", "dev_interleave_a");

    // Stale instance opened before revocation, mimicking cached/hello-time snapshot.
    const staleDaemon = new RelayDeviceCredentialStore(home);
    const desktop = new RelayDeviceCredentialStore(home);

    expect(desktop.revokeDevice(issued.deviceId)).toBe(true);
    expect(
      staleDaemon.verifyDeviceProof(makeProofInput(issued.deviceId, issued.deviceSecret, "ch-1")),
    ).toBe(false);

    const reloaded = new RelayDeviceCredentialStore(home);
    expect(reloaded.getDevice(issued.deviceId)?.revokedAt).toBeTruthy();
  });

  test("b) interleaved renameDevice and revokeDevice preserve both mutations", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-b-"));
    cleanup.push(home);

    const setup = new RelayDeviceCredentialStore(home);
    const a = setup.issueDevice("Phone A", "dev_interleave_rename_a");
    const b = setup.issueDevice("Phone B", "dev_interleave_revoke_b");

    const writerA = new RelayDeviceCredentialStore(home);
    const writerB = new RelayDeviceCredentialStore(home);

    expect(writerA.renameDevice(a.deviceId, "Work Pixel")).toBe(true);
    expect(writerB.revokeDevice(b.deviceId)).toBe(true);

    const reopened = new RelayDeviceCredentialStore(home);
    expect(reopened.getDevice(a.deviceId)?.label).toBe("Work Pixel");
    expect(reopened.getDevice(a.deviceId)?.revokedAt).toBeNull();
    expect(reopened.getDevice(b.deviceId)?.revokedAt).toBeTruthy();
  });

  test("c) reclaims stale lock left by a non-existent PID and completes write", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-c-"));
    cleanup.push(home);

    const setup = new RelayDeviceCredentialStore(home);
    const issued = setup.issueDevice("Tablet", "dev_stale_lock_1");
    const lockPath = join(home, "relay-devices.json.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, acquiredAt: Date.now() }), "utf8");

    expect(setup.revokeDevice(issued.deviceId)).toBe(true);
    expect(() => readFileSync(lockPath)).toThrow();
    expect(new RelayDeviceCredentialStore(home).getDevice(issued.deviceId)?.revokedAt).toBeTruthy();
  });

  test("d) live fresh lock holder fails closed on verifyDeviceProof after lock wait without overwriting", { timeout: 10_000 }, () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-d-"));
    cleanup.push(home);

    const logger = createTestLogger();
    const store = new RelayDeviceCredentialStore(home, {
      logger: logger as unknown as pino.Logger,
    });
    const issued = store.issueDevice("Live Holder", "dev_busy_lock_1");
    const storePath = join(home, "relay-devices.json");
    const beforeRaw = readFileSync(storePath, "utf8");

    const lockPath = join(home, "relay-devices.json.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), "utf8");
    const now = new Date();
    utimesSync(lockPath, now, now);

    const ok = store.verifyDeviceProof(makeProofInput(issued.deviceId, issued.deviceSecret, "ch-busy"));
    expect(ok).toBe(false);
    expect(logger.warnings.some((entry) => entry.message === "relay_device_store_busy")).toBe(true);
    expect(readFileSync(storePath, "utf8")).toBe(beforeRaw);
  });

  test("e) live aged lock holder (> LOCK_STALE_MS) is never evicted by age", { timeout: 10_000 }, () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-e-"));
    cleanup.push(home);

    const logger = createTestLogger();
    const store = new RelayDeviceCredentialStore(home, {
      logger: logger as unknown as pino.Logger,
    });
    const issued = store.issueDevice("Slow Live Holder", "dev_aged_live_lock_1");
    const storePath = join(home, "relay-devices.json");
    const beforeRaw = readFileSync(storePath, "utf8");

    const lockPath = join(home, "relay-devices.json.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 60_000 }),
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    const ok = store.verifyDeviceProof(makeProofInput(issued.deviceId, issued.deviceSecret, "ch-aged"));
    expect(ok).toBe(false);
    expect(logger.warnings.some((entry) => entry.message === "relay_device_store_busy")).toBe(true);
    expect(readFileSync(storePath, "utf8")).toBe(beforeRaw);
    expect(readFileSync(lockPath, "utf8")).toContain(String(process.pid));
  });

  test("f) dead-owner .takeover-<hash> crash residue is reclaimed instead of permanently stalling with BUSY", { timeout: 10_000 }, () => {
    for (const payloadKind of ["json", "legacy-pid"] as const) {
      const home = mkdtempSync(join(tmpdir(), `relay-store-lock-f-${payloadKind}-`));
      cleanup.push(home);

      const store = new RelayDeviceCredentialStore(home);
      const issued = store.issueDevice("Takeover Residue", `dev_takeover_${payloadKind}`);
      const lockPath = join(home, "relay-devices.json.lock");
      const deadLockRaw = JSON.stringify({ pid: 999_999_999, acquiredAt: Date.now(), token: "dead-tok" });
      writeFileSync(lockPath, deadLockRaw, "utf8");

      const claimHash = createHash("sha256").update(deadLockRaw).digest("hex").slice(0, 16);
      const claimPath = `${lockPath}.takeover-${claimHash}`;
      const deadClaim =
        payloadKind === "json"
          ? JSON.stringify({ pid: 999_999_998, createdAt: Date.now(), token: "dead-claim" })
          : "999999998\n";
      writeFileSync(claimPath, deadClaim, "utf8");

      const ok = store.verifyDeviceProof(makeProofInput(issued.deviceId, issued.deviceSecret, `ch-${payloadKind}`));
      expect(ok).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(claimPath)).toBe(false);
    }
  });

  test("g) releaseLock refuses to unlink a corrupt or non-matching lock file", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-g-"));
    cleanup.push(home);

    const store = new RelayDeviceCredentialStore(home);
    const lockPath = join(home, "relay-devices.json.lock");
    writeFileSync(lockPath, "{corrupt-not-json", "utf8");
    (store as unknown as { releaseLock(p: string, t: string): void }).releaseLock(lockPath, "my-lock-token");
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe("{corrupt-not-json");

    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), "utf8");
    (store as unknown as { releaseLock(p: string, t: string): void }).releaseLock(lockPath, "my-lock-token");
    expect(existsSync(lockPath)).toBe(true);
  });

  test("h) concurrent reclaim of dead .takeover-<hash> serializes atomically and preserves live lock mutual exclusion", { timeout: 20_000 }, async () => {
    const execFileAsync = promisify(execFile);
    const here = dirname(fileURLToPath(import.meta.url));
    const compiledStorePath = resolve(here, "../../dist/server/server/relay-device-credential-store.js");
    const home = mkdtempSync(join(tmpdir(), "relay-store-lock-h-"));
    cleanup.push(home);

    const store = new RelayDeviceCredentialStore(home);
    const issued = store.issueDevice("Concurrent Takeover", "dev_takeover_race");
    const lockPath = join(home, "relay-devices.json.lock");
    const deadLockRaw = JSON.stringify({ pid: 999_999_999, acquiredAt: Date.now(), token: "dead-lock-tok" });
    const claimHash = createHash("sha256").update(deadLockRaw).digest("hex").slice(0, 16);
    const claimPath = `${lockPath}.takeover-${claimHash}`;

    // 1. Live takeover claim must never be displaced or unlinked by a contender.
    const liveClaimRaw = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live-claim-tok" });
    writeFileSync(claimPath, liveClaimRaw, "utf8");
    const internal = store as unknown as { tryReclaimDeadTakeoverClaim(p: string): boolean };
    expect(internal.tryReclaimDeadTakeoverClaim(claimPath)).toBe(false);
    expect(readFileSync(claimPath, "utf8")).toBe(liveClaimRaw);
    rmSync(claimPath, { force: true });

    // 2. Concurrent multi-process barrier race against a dead lock + dead .takeover-<hash> claim.
    if (existsSync(compiledStorePath)) {
      const storeUrl = pathToFileURL(compiledStorePath).href;
      for (let round = 0; round < 3; round += 1) {
        writeFileSync(lockPath, deadLockRaw, "utf8");
        writeFileSync(
          claimPath,
          JSON.stringify({ pid: 999_999_998, createdAt: Date.now(), token: `dead-claim-${round}` }),
          "utf8",
        );
        const goFile = join(home, `barrier-go-${round}`);
        const children = Array.from({ length: 4 }, (_, idx) => {
          const proofInput = makeProofInput(issued.deviceId, issued.deviceSecret, `ch-race-${round}-${idx}`);
          const script = [
            `import { existsSync } from 'node:fs';`,
            `import { RelayDeviceCredentialStore } from ${JSON.stringify(storeUrl)};`,
            `while (!existsSync(${JSON.stringify(goFile)})) {}`,
            `const s = new RelayDeviceCredentialStore(${JSON.stringify(home)});`,
            `const ok = s.verifyDeviceProof(${JSON.stringify(proofInput)});`,
            `if (!ok) process.exit(2);`,
          ].join(" ");
          return execFileAsync(process.execPath, ["--input-type=module", "-e", script]);
        });
        // Give child processes a brief moment to initialize and spin on the go barrier, then release simultaneously.
        await new Promise((r) => setTimeout(r, 80));
        writeFileSync(goFile, "go", "utf8");
        await Promise.all(children);
        rmSync(goFile, { force: true });
      }
      const leftover = readdirSync(home).filter(
        (name) => name.includes(".lock") || name.includes(".takeover-") || name.includes(".retiring-") || name.includes(".gc-"),
      );
      expect(leftover).toEqual([]);
    }
  });
});
