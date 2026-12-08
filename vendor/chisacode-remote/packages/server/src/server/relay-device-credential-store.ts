import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type pino from "pino";
import { z } from "zod/v3";

import { ensurePrivateFile, writePrivateFileAtomicSync } from "./private-files.js";
import { computeRelayDeviceAuthProof, verifyRelayDeviceAuthProof } from "./relay-device-auth.js";

const DEVICE_STORE_FILENAME = "relay-devices.json";
const MAX_RECENT_CHALLENGES = 32;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 4_000;
const LOCK_POLL_MS = 10;
const SLEEP_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
export const RELAY_DEVICE_STORE_BUSY = "RELAY_DEVICE_STORE_BUSY";

function createStoreBusyError(filePath: string): Error & { code: string } {
  const error = new Error(`Relay device credential store busy: ${filePath}`) as Error & {
    code: string;
  };
  error.code = RELAY_DEVICE_STORE_BUSY;
  return error;
}

function isBusyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === RELAY_DEVICE_STORE_BUSY,
  );
}

function parseLockRecord(raw: string): { pid: number | null; token: string | null } {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    const pid =
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      parsed.pid <= 0x7fffffff
        ? parsed.pid
        : null;
    const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : null;
    return { pid, token };
  } catch {
    // Incomplete or non-JSON lock payload.
    return { pid: null, token: null };
  }
}

function parseTakeoverClaim(raw: string): { pid: number | null; token: string | null } {
  const jsonRecord = parseLockRecord(raw);
  if (jsonRecord.pid !== null || jsonRecord.token !== null) {
    return jsonRecord;
  }
  const trimmed = raw.trim();
  if (/^\d{1,10}$/.test(trimmed)) {
    const legacyPid = Number.parseInt(trimmed, 10);
    if (Number.isInteger(legacyPid) && legacyPid > 0 && legacyPid <= 0x7fffffff) {
      return { pid: legacyPid, token: null };
    }
  }
  return { pid: null, token: null };
}

function parseLockPid(raw: string): number | null {
  return parseLockRecord(raw).pid;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function withWindowsRetry<T>(fn: () => T): T {
  const maxAttempts = process.platform === "win32" ? 15 : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!transient || attempt >= maxAttempts) {
        throw error;
      }
      Atomics.wait(SLEEP_WAIT_BUFFER, 0, 0, 10);
    }
  }
}

const DeviceRecordSchema = z.object({
  deviceId: z.string().min(8),
  /**
   * Raw device secret kept only in this private local file (mode 0600).
   * Required for HMAC proof verification on reconnect.
   */
  secret: z.string().min(32),
  secretHash: z.string().min(32),
  createdAt: z.string().min(1),
  lastUsedAt: z.string().min(1).nullable(),
  revokedAt: z.string().min(1).nullable(),
  label: z.string().max(120).optional(),
  recentChallengeHashes: z.array(z.string().min(16)).default([]),
});

const PairingTokenRecordSchema = z.object({
  tokenHash: z.string().min(32),
  expiresAtMs: z.number().int().positive(),
  consumedAt: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

const DeviceStoreSchema = z.object({
  v: z.literal(1),
  devices: z.array(DeviceRecordSchema),
  pairingTokens: z.array(PairingTokenRecordSchema),
});

export type RelayDeviceRecord = z.infer<typeof DeviceRecordSchema>;
type DeviceStore = z.infer<typeof DeviceStoreSchema>;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * File-backed registry of relay-paired devices and one-time pairing tokens.
 * Device secrets remain local-private (0600 file) for HMAC verification.
 */
export class RelayDeviceCredentialStore {
  private readonly filePath: string;
  private readonly pairingTokenDir: string;
  private readonly logger?: pino.Logger;
  private data: DeviceStore;

  constructor(chisacodeHome: string, options: { logger?: pino.Logger } = {}) {
    this.filePath = path.join(chisacodeHome, DEVICE_STORE_FILENAME);
    this.pairingTokenDir = path.join(chisacodeHome, "relay-pairing-tokens");
    this.logger = options.logger;
    this.data = this.loadSafe();
  }

  listDevices(): Array<Omit<RelayDeviceRecord, "secret">> {
    return this.data.devices.map(({ secret: _secret, ...device }) => ({ ...device }));
  }

  getDevice(deviceId: string): RelayDeviceRecord | null {
    return this.data.devices.find((device) => device.deviceId === deviceId) ?? null;
  }

  /**
   * Issue a short-lived one-time pairing token for inclusion in a connection offer.
   * @param ttlMs Token lifetime in milliseconds
   * @returns Raw token (caller embeds in offer; never log)
   */
  issuePairingToken(ttlMs = 10 * 60_000): { token: string; expiresAtMs: number } {
    const token = randomToken(32);
    const expiresAtMs = Date.now() + ttlMs;
    const record = {
      tokenHash: sha256Hex(token),
      expiresAtMs,
      consumedAt: null,
      createdAt: new Date().toISOString(),
    };
    // The desktop mints beside the daemon, which writes devices. Separate files
    // prevent either process from restoring a stale copy of the other's data.
    mkdirSync(this.pairingTokenDir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(this.pairingTokenDir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(this.pairingTokenDir, name);
      try {
        const previous = PairingTokenRecordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
        if (previous.expiresAtMs <= Date.now()) unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    writePrivateFileAtomicSync(this.pairingTokenPath(token), `${JSON.stringify(record)}\n`);
    return { token, expiresAtMs };
  }

  /**
   * Consume a pairing token if valid and unexpired.
   * @param token Raw pairing token
   */
  consumePairingToken(token: string): boolean {
    const tokenHash = sha256Hex(token);
    const record = this.readPairingToken(token);
    if (!record || record.consumedAt || record.expiresAtMs <= Date.now()) return false;
    const file = this.pairingTokenPath(token);
    if (existsSync(file)) {
      // unlink is the claim: two processes may read, but only one can consume.
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      return true;
    }
    // COMPAT(pairingTokenFiles): accept pre-2026-10-25 offers in relay-devices.json.
    // Remove after the supported desktop floor includes per-token files.
    try {
      return this.mutate((data) => {
        const legacy = data.pairingTokens.find((entry) =>
          safeEqualHex(entry.tokenHash, tokenHash),
        );
        if (!legacy || legacy.consumedAt || legacy.expiresAtMs <= Date.now()) {
          return { result: false, changed: false };
        }
        legacy.consumedAt = new Date().toISOString();
        return { result: true, changed: true };
      });
    } catch (error) {
      if (isBusyError(error)) {
        return false;
      }
      throw error;
    }
  }

  /** Whether the displayed QR remains unexpired and has not been used. */
  isPairingTokenActive(token: string): boolean {
    const record = this.readPairingToken(token);
    return Boolean(record && !record.consumedAt && record.expiresAtMs > Date.now());
  }

  private pairingTokenPath(token: string): string {
    return path.join(this.pairingTokenDir, `${sha256Hex(token)}.json`);
  }

  private readPairingToken(token: string): z.infer<typeof PairingTokenRecordSchema> | null {
    try {
      return PairingTokenRecordSchema.parse(
        JSON.parse(readFileSync(this.pairingTokenPath(token), "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const tokenHash = sha256Hex(token);
    return (
      this.loadSafe().pairingTokens.find((entry) => safeEqualHex(entry.tokenHash, tokenHash)) ??
      null
    );
  }

  /**
   * Register a new device, optionally with a client-chosen device id.
   * @param label Optional operator label
   * @param preferredDeviceId Optional client-provided device id
   * @returns deviceId + raw deviceSecret (return once; never log)
   */
  issueDevice(
    label?: string,
    preferredDeviceId?: string,
  ): { deviceId: string; deviceSecret: string } {
    const deviceId = preferredDeviceId?.trim() || `dev_${randomToken(12)}`;
    if (deviceId.length < 8) {
      throw new Error("deviceId must be at least 8 characters");
    }
    return this.mutate((data) => {
      const existing = data.devices.find((device) => device.deviceId === deviceId);
      if (existing && !existing.revokedAt) {
        throw new Error("deviceId already registered");
      }
      const deviceSecret = randomToken(32);
      const now = new Date().toISOString();
      // Replace revoked record with same id if present.
      data.devices = data.devices.filter((device) => device.deviceId !== deviceId);
      // Label cap matches DeviceRecordSchema; an overlong persisted label would
      // make the whole store file fail to parse (and drop every device) on load.
      const normalizedLabel = label?.trim().slice(0, 120);
      data.devices.push({
        deviceId,
        secret: deviceSecret,
        secretHash: sha256Hex(deviceSecret),
        createdAt: now,
        lastUsedAt: now,
        revokedAt: null,
        recentChallengeHashes: [],
        ...(normalizedLabel ? { label: normalizedLabel } : {}),
      });
      return { result: { deviceId, deviceSecret }, changed: true };
    });
  }

  /**
   * Rename a bound device's operator label.
   * @param deviceId Device id
   * @param label New operator label (trimmed, capped at 120 chars)
   * @returns true when the device exists un-revoked; an unchanged label is a no-op success
   */
  renameDevice(deviceId: string, label: string): boolean {
    const next = label.trim().slice(0, 120);
    return this.mutate((data) => {
      const device = data.devices.find((entry) => entry.deviceId === deviceId);
      if (!device || device.revokedAt) {
        return { result: false, changed: false };
      }
      if (next && device.label !== next) {
        device.label = next;
        return { result: true, changed: true };
      }
      return { result: true, changed: false };
    });
  }

  /**
   * Verify a device secret without logging it.
   * @param deviceId Device id
   * @param deviceSecret Raw secret
   */
  verifyDeviceSecret(deviceId: string, deviceSecret: string): boolean {
    try {
      return this.mutate((data) => {
        const device = data.devices.find((entry) => entry.deviceId === deviceId);
        if (!device || device.revokedAt) {
          return { result: false, changed: false };
        }
        const ok = safeEqualHex(device.secretHash, sha256Hex(deviceSecret));
        if (!ok) {
          return { result: false, changed: false };
        }
        device.lastUsedAt = new Date().toISOString();
        return { result: true, changed: true };
      });
    } catch (error) {
      if (isBusyError(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Strict HMAC proof verification with challenge replay protection.
   * @param input Proof material from hello
   */
  verifyDeviceProof(input: {
    deviceId: string;
    proof: string;
    challenge: string;
    serverId: string;
    daemonPublicKeyB64: string;
    clientPublicKeyB64: string;
  }): boolean {
    try {
      return this.mutate((data) => {
        const device = data.devices.find((entry) => entry.deviceId === input.deviceId);
        if (!device || device.revokedAt) {
          return { result: false, changed: false };
        }
        const challengeHash = sha256Hex(input.challenge);
        if (device.recentChallengeHashes.some((entry) => safeEqualHex(entry, challengeHash))) {
          return { result: false, changed: false };
        }
        const expected = computeRelayDeviceAuthProof(device.secret, {
          serverId: input.serverId,
          daemonPublicKeyB64: input.daemonPublicKeyB64,
          clientPublicKeyB64: input.clientPublicKeyB64,
          deviceId: input.deviceId,
          challenge: input.challenge,
        });
        if (!verifyRelayDeviceAuthProof(expected, input.proof)) {
          return { result: false, changed: false };
        }
        device.lastUsedAt = new Date().toISOString();
        device.recentChallengeHashes = [...device.recentChallengeHashes, challengeHash].slice(
          -MAX_RECENT_CHALLENGES,
        );
        return { result: true, changed: true };
      });
    } catch (error) {
      if (isBusyError(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Revoke a device. Subsequent proofs fail.
   * @param deviceId Device id
   */
  revokeDevice(deviceId: string): boolean {
    return this.mutate((data) => {
      const device = data.devices.find((entry) => entry.deviceId === deviceId);
      if (!device) {
        return { result: false, changed: false };
      }
      if (!device.revokedAt) {
        device.revokedAt = new Date().toISOString();
        return { result: true, changed: true };
      }
      return { result: true, changed: false };
    });
  }

  private mutate<T>(fn: (data: DeviceStore) => { result: T; changed: boolean }): T {
    const release = this.acquireLock();
    try {
      this.data = this.load();
      const { result, changed } = fn(this.data);
      if (changed) {
        this.persist();
      }
      return result;
    } finally {
      release();
    }
  }

  private acquireLock(): () => void {
    const lockPath = `${this.filePath}.lock`;
    mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    const lockToken = randomToken(12);
    const lockRecord = JSON.stringify({
      pid: process.pid,
      acquiredAt: Date.now(),
      token: lockToken,
    });
    let unconfirmedWinEpermCount = 0;

    while (true) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, lockRecord);
        } catch (writeError) {
          try {
            closeSync(fd);
          } catch {
            // Best-effort cleanup of aborted lock fd.
          }
          try {
            unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup of partial lock file.
          }
          throw writeError;
        }
        closeSync(fd);
        unconfirmedWinEpermCount = 0;
        return () => {
          this.releaseLock(lockPath, lockToken);
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const isWinTransient =
          process.platform === "win32" && (code === "EPERM" || code === "EACCES");
        if (code !== "EEXIST" && !isWinTransient) {
          throw error;
        }
        const lockExists = code === "EEXIST" || existsSync(lockPath);
        if (lockExists) {
          unconfirmedWinEpermCount = 0;
          if (this.tryReclaimStaleLock(lockPath)) {
            continue;
          }
        } else {
          // Windows exclusive create can briefly hit EPERM while a contender unlinks the lock.
          unconfirmedWinEpermCount += 1;
          if (unconfirmedWinEpermCount > 15) {
            throw error;
          }
        }
        if (Date.now() >= deadline) {
          this.emitWarning("relay_device_store_busy", { filePath: this.filePath, lockPath });
          throw createStoreBusyError(this.filePath);
        }
        Atomics.wait(SLEEP_WAIT_BUFFER, 0, 0, LOCK_POLL_MS);
      }
    }
  }

  private releaseTokenFile(filePath: string, expectedToken: string): void {
    withWindowsRetry(() => {
      let current: string;
      try {
        current = readFileSync(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return;
        }
        throw error;
      }
      const { token } = parseLockRecord(current);
      if (token === null || token !== expectedToken) {
        return;
      }
      try {
        unlinkSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    });
  }

  private releaseLock(lockPath: string, lockToken: string): void {
    this.releaseTokenFile(lockPath, lockToken);
  }

  private acquireTakeoverClaim(claimPath: string, claimToken: string): boolean {
    const claimRecord = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now(),
      token: claimToken,
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const claimFd = openSync(claimPath, "wx", 0o600);
        try {
          writeSync(claimFd, claimRecord);
        } finally {
          closeSync(claimFd);
        }
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code !== "EEXIST" &&
          !(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
        ) {
          throw error;
        }
        if (attempt === 1 || !this.tryReclaimDeadTakeoverClaim(claimPath)) {
          return false;
        }
      }
    }
    return false;
  }

  private isTakeoverClaimDead(claimRaw: string, mtimeMs: number): boolean {
    const { pid } = parseTakeoverClaim(claimRaw);
    if (pid !== null) {
      return !isPidAlive(pid);
    }
    return Date.now() - mtimeMs > LOCK_STALE_MS;
  }

  private acquireGuardFile(guardPath: string, guardRecord: string, depth: number): boolean {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(guardPath, "wx", 0o600);
        try {
          writeSync(fd, guardRecord);
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code !== "EEXIST" &&
          !(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
        ) {
          throw error;
        }
        if (attempt === 1 || depth >= 1) {
          return false;
        }
        if (!this.tryRetireDeadTokenFile(guardPath, depth + 1)) {
          return false;
        }
      }
    }
    return false;
  }

  private tryRetireDeadTokenFile(filePath: string, depth: number): boolean {
    let raw: string;
    let mtimeMs: number;
    try {
      const stat = statSync(filePath);
      mtimeMs = stat.mtimeMs;
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!this.isTakeoverClaimDead(raw, mtimeMs)) {
      return false;
    }
    if (depth >= 2) {
      return false;
    }

    // Serialize reclamation under a content-addressed guard derived from the exact
    // dead record bytes. While holding the guard, re-read filePath to verify it still
    // matches raw before atomically renaming to a unique retiring path, so a late
    // contender can never displace a fresh live claim created by an earlier winner.
    const guardPath = `${filePath}.gc-${sha256Hex(raw).slice(0, 12)}`;
    const guardToken = randomToken(12);
    const guardRecord = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now(),
      token: guardToken,
    });
    if (!this.acquireGuardFile(guardPath, guardRecord, depth)) {
      return false;
    }

    try {
      let currentRaw: string;
      let currentMtimeMs: number;
      try {
        currentMtimeMs = statSync(filePath).mtimeMs;
        currentRaw = readFileSync(filePath, "utf8");
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
      if (currentRaw !== raw || !this.isTakeoverClaimDead(currentRaw, currentMtimeMs)) {
        return false;
      }
      const retiringPath = `${filePath}.retiring-${process.pid}-${randomToken(8)}`;
      withWindowsRetry(() => {
        try {
          renameSync(filePath, retiringPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      });
      withWindowsRetry(() => {
        try {
          unlinkSync(retiringPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      });
      return true;
    } catch {
      return false;
    } finally {
      try {
        this.releaseTokenFile(guardPath, guardToken);
      } catch {
        // Best-effort cleanup of content-addressed guard file.
      }
    }
  }

  private tryReclaimDeadTakeoverClaim(claimPath: string): boolean {
    return this.tryRetireDeadTokenFile(claimPath, 0);
  }

  private tryReclaimStaleLock(lockPath: string): boolean {
    let raw: string;
    let mtimeMs: number;
    try {
      const stat = statSync(lockPath);
      mtimeMs = stat.mtimeMs;
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Lock vanished between EEXIST and inspection: retry immediately.
        return true;
      }
      return false;
    }

    const pid = parseLockPid(raw);
    if (pid !== null) {
      // Never evict a live PID's lock regardless of lock age.
      if (isPidAlive(pid)) {
        return false;
      }
    } else if (Date.now() - mtimeMs <= LOCK_STALE_MS) {
      // Unparseable/empty lock may still be mid-write by a live contender.
      return false;
    }

    const claimPath = `${lockPath}.takeover-${sha256Hex(raw).slice(0, 16)}`;
    const claimToken = randomToken(12);
    if (!this.acquireTakeoverClaim(claimPath, claimToken)) {
      return false;
    }

    try {
      let currentRaw: string;
      try {
        currentRaw = readFileSync(lockPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return true;
        }
        return false;
      }
      if (currentRaw !== raw) {
        return false;
      }
      const currentPid = parseLockPid(currentRaw);
      if (currentPid !== null && isPidAlive(currentPid)) {
        return false;
      }
      try {
        withWindowsRetry(() => {
          try {
            unlinkSync(lockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        });
      } catch {
        return false;
      }
      return true;
    } finally {
      try {
        this.releaseTokenFile(claimPath, claimToken);
      } catch {
        // Best-effort cleanup; claim hashes a specific dead lock record.
      }
    }
  }

  private loadSafe(): DeviceStore {
    const firstAttempt = this.tryLoadParsed();
    if (firstAttempt.ok) {
      return firstAttempt.store;
    }
    // Never quarantine from an unlocked read; re-check under the writer lock first.
    const release = this.acquireLock();
    try {
      const underLock = this.tryLoadParsed();
      if (underLock.ok) {
        return underLock.store;
      }
      this.quarantineCorrupt(underLock.error);
      return { v: 1, devices: [], pairingTokens: [] };
    } finally {
      release();
    }
  }

  private tryLoadParsed():
    | { ok: true; store: DeviceStore }
    | { ok: false; error: unknown } {
    let raw: string;
    try {
      raw = withWindowsRetry(() => {
        ensurePrivateFile(this.filePath);
        return readFileSync(this.filePath, "utf8");
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: true, store: { v: 1, devices: [], pairingTokens: [] } };
      }
      this.emitWarning("relay_device_store_read_failed", {
        err: error,
        filePath: this.filePath,
      });
      throw error;
    }

    try {
      const parsed = DeviceStoreSchema.parse(JSON.parse(raw));
      // Drop records missing secret (pre-strict store) so they must re-pair.
      parsed.devices = parsed.devices.filter(
        (device) => device.secret && device.secret.length >= 32,
      );
      return { ok: true, store: parsed };
    } catch (error) {
      return { ok: false, error };
    }
  }

  private load(): DeviceStore {
    const attempt = this.tryLoadParsed();
    if (attempt.ok) {
      return attempt.store;
    }
    this.quarantineCorrupt(attempt.error);
    return { v: 1, devices: [], pairingTokens: [] };
  }

  /**
   * Preserve corrupt or schema-invalid device store bytes aside as evidence and
   * warn loudly so a subsequent persist() never silently wipes paired devices.
   */
  private quarantineCorrupt(error: unknown): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let corruptPath = `${this.filePath}.corrupt-${stamp}`;
    let suffix = 1;
    while (existsSync(corruptPath)) {
      corruptPath = `${this.filePath}.corrupt-${stamp}-${suffix}`;
      suffix += 1;
    }
    try {
      renameSync(this.filePath, corruptPath);
      ensurePrivateFile(corruptPath);
    } catch (renameError) {
      if ((renameError as NodeJS.ErrnoException).code === "ENOENT") {
        this.emitWarning("relay_device_store_corrupt", {
          err: error,
          filePath: this.filePath,
        });
        return;
      }
      this.emitWarning("relay_device_store_corrupt_quarantine_failed", {
        err: error,
        quarantineErr: renameError,
        filePath: this.filePath,
      });
      throw renameError;
    }
    this.emitWarning("relay_device_store_corrupt_quarantined", {
      err: error,
      filePath: this.filePath,
      corruptPath,
    });
  }

  private emitWarning(message: string, fields: Record<string, unknown>): void {
    if (this.logger) {
      this.logger.warn(fields, message);
    } else {
      console.warn(message, fields);
    }
  }

  private persist(): void {
    const serialized = `${JSON.stringify(this.data, null, 2)}\n`;
    withWindowsRetry(() => {
      writePrivateFileAtomicSync(this.filePath, serialized);
    });
  }
}
