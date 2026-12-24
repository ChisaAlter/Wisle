import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type pino from "pino";
import {
  exportPublicKey,
  generateKeyPair,
  generateRelayAuthKeyPair,
} from "@chisacode/relay/e2ee";
import {
  attachEncryptedSocket,
  getRelayEncryptedPayloadBytes,
  RELAY_DATA_MAX_PAYLOAD_BYTES,
  startRelayTransport,
  type RelaySocketLike,
} from "./relay-transport";
import { isWebSocketPayloadWithinLimit, WEBSOCKET_MAX_PAYLOAD_BYTES } from "./websocket-limits.js";

function createMockLogger() {
  const messages: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[] = [];
  const logger = {
    messages,
    child: () => logger,
    debug: (...args: unknown[]) => messages.push({ level: "debug", args }),
    info: (...args: unknown[]) => messages.push({ level: "info", args }),
    warn: (...args: unknown[]) => messages.push({ level: "warn", args }),
    error: (...args: unknown[]) => messages.push({ level: "error", args }),
  };
  return logger;
}

type TestLogger = ReturnType<typeof createMockLogger>;

function hasLogMessage(logger: TestLogger, level: "info" | "warn", message: string): boolean {
  return logger.messages.some((entry) => {
    return entry.level === level && entry.args.some((arg) => arg === message);
  });
}

class FakeRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  deferClose = false;
  readyState = FakeRelayWebSocket.CONNECTING;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  terminateCalls = 0;
  pingCalls = 0;
  closeCalls: Array<{ code: number; reason: string }> = [];
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private pendingClose: { code: number; reason: string } | null = null;

  constructor(
    readonly url: string,
    readonly options?: unknown,
  ) {}

  on(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: string, listener: (...args: unknown[]) => void) {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  close(code?: number, reason?: string) {
    const closeInfo = { code: code ?? 1000, reason: reason ?? "" };
    this.closeCalls.push(closeInfo);
    this.readyState = FakeRelayWebSocket.CLOSING;
    this.pendingClose = closeInfo;
    if (!this.deferClose) {
      this.acknowledgeClose();
    }
  }

  acknowledgeClose() {
    const close = this.pendingClose;
    if (!close) {
      return;
    }
    this.pendingClose = null;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", close.code, close.reason);
  }

  terminate() {
    this.terminateCalls += 1;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", 1006, "");
  }

  send(data: string | Uint8Array | ArrayBuffer) {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.sent.push(data);
  }

  ping() {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.pingCalls += 1;
  }

  open() {
    this.readyState = FakeRelayWebSocket.OPEN;
    this.emit("open");
  }

  message(data: unknown) {
    this.emit("message", data);
  }

  pong() {
    this.emit("pong");
  }

  fail(err: Error) {
    this.emit("error", err);
  }

  dropFromPeer(code = 1006, reason = "") {
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", code, reason);
  }

  private off(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }

  private emit(event: string, ...args: unknown[]) {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }
}

function createFakeWebSockets() {
  const sockets: FakeRelayWebSocket[] = [];
  return {
    sockets,
    createWebSocket(url: string, options?: unknown) {
      const socket = new FakeRelayWebSocket(url, options);
      sockets.push(socket);
      return socket;
    },
  };
}

function getDataConnectionIds(
  relay: ReturnType<typeof createFakeWebSockets>,
): Array<string | null> {
  return relay.sockets.slice(1).map((socket) => {
    return new URL(socket.url).searchParams.get("connectionId");
  });
}

describe("relay-transport control lifecycle", () => {
  const controllers: Array<{ stop: () => Promise<void> }> = [];
  let relay: ReturnType<typeof createFakeWebSockets>;

  beforeEach(() => {
    relay = createFakeWebSockets();
  });

  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.stop()));
    controllers.length = 0;
    vi.useRealTimers();
  });

  test("logs relay_control_connected only after first valid control message", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    expect(control).toBeDefined();

    control.open();
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(false);
    expect(control.pingCalls).toBeGreaterThan(0);

    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(true);
  });

  test("terminates and reconnects when control socket opens but never becomes ready", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();

    vi.advanceTimersByTime(8_000);
    expect(hasLogMessage(logger, "warn", "relay_control_ready_timeout_terminating")).toBe(true);
    expect(firstControl.terminateCalls).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(relay.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("terminates stale control sockets in under one minute", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    logger.messages.length = 0;

    vi.advanceTimersByTime(40_000);
    expect(hasLogMessage(logger, "warn", "relay_control_stale_terminating")).toBe(true);
    expect(control.terminateCalls).toBe(1);
  });

  test("passes stable relay external session metadata when attaching data socket", async () => {
    const logger = createMockLogger();
    const attachedSockets: unknown[] = [];
    const attachedMetadata: unknown[] = [];
    const attachSocket = async (socket: unknown, metadata: unknown) => {
      attachedSockets.push(socket);
      attachedMetadata.push(metadata);
    };
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    const dataSocket = relay.sockets[1];
    expect(dataSocket).toBeDefined();
    dataSocket.open();

    await Promise.resolve();

    expect(attachedSockets).toEqual([dataSocket]);
    expect(attachedMetadata).toEqual([
      {
        transport: "relay",
        externalSessionKey: "session:clt_test",
        requireDeviceAuth: true,
        chisacodeHome: undefined,
        daemonPublicKeyB64: undefined,
        serverId: "srv_test",
      },
    ]);
  });

  test("bounds payload size on relay control and data sockets", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    expect(control.options).toEqual({
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 64 * 1024,
    });
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: "client_1" }));

    expect(relay.sockets[1]?.options).toEqual({
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: RELAY_DATA_MAX_PAYLOAD_BYTES,
    });
  });

  test("accounts exactly for encrypted base64 relay data overhead", () => {
    const expectedWireBytes = 4 * Math.ceil((WEBSOCKET_MAX_PAYLOAD_BYTES + 24 + 16) / 3);
    expect(RELAY_DATA_MAX_PAYLOAD_BYTES).toBe(expectedWireBytes);
    expect(getRelayEncryptedPayloadBytes(WEBSOCKET_MAX_PAYLOAD_BYTES)).toBe(
      RELAY_DATA_MAX_PAYLOAD_BYTES,
    );
    expect(isWebSocketPayloadWithinLimit(WEBSOCKET_MAX_PAYLOAD_BYTES)).toBe(true);
    expect(isWebSocketPayloadWithinLimit(WEBSOCKET_MAX_PAYLOAD_BYTES + 1)).toBe(false);
  });

  test("normalizes, deduplicates, validates, and caps synced connection IDs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const uniqueIds = Array.from({ length: 257 }, (_, index) => `client_${index}`);

    const control = relay.sockets[0];
    control.open();
    control.message(
      JSON.stringify({
        type: "sync",
        connectionIds: [" client_0 ", "invalid id", "x".repeat(129), ...uniqueIds, "client_1"],
      }),
    );

    expect(getDataConnectionIds(relay)).toEqual(uniqueIds.slice(0, 256));
  });

  test("inspects at most 512 raw synced connection IDs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const connectionIds = Array.from({ length: 2_000 }, (_, index) => {
      if (index === 0) return "seen_id";
      if (index === 1_999) return "beyond_limit";
      return index % 2 === 0 ? "invalid id" : "seen_id";
    });

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds }));

    expect(getDataConnectionIds(relay)).toEqual(["seen_id"]);
  });

  test("caps data sockets independently across connected control messages", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const uniqueIds = Array.from({ length: 257 }, (_, index) => `client_${index}`);

    const control = relay.sockets[0];
    control.open();
    for (const connectionId of uniqueIds) {
      control.message(JSON.stringify({ type: "connected", connectionId }));
    }
    control.message(JSON.stringify({ type: "connected", connectionId: "client_257" }));
    control.message(JSON.stringify({ type: "connected", connectionId: "client_258" }));
    control.message(JSON.stringify({ type: "connected", connectionId: "client_0" }));

    expect(getDataConnectionIds(relay)).toEqual(uniqueIds.slice(0, 256));
    expect(
      logger.messages.filter((entry) => {
        return entry.args.includes("relay_data_socket_capacity_reached");
      }),
    ).toEqual([
      {
        level: "warn",
        args: [
          { connectionCount: 256, maxConnectionIds: 256 },
          "relay_data_socket_capacity_reached",
        ],
      },
    ]);
  });

  test("reuses a closed slot and starts a new saturation warning cycle", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const connectionIds = Array.from({ length: 256 }, (_, index) => `client_${index}`);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds }));
    control.message(JSON.stringify({ type: "connected", connectionId: "overflow_1" }));

    const firstDataSocket = relay.sockets[1];
    control.message(JSON.stringify({ type: "disconnected", connectionId: "client_0" }));
    expect(firstDataSocket.readyState).toBe(FakeRelayWebSocket.CLOSED);
    control.message(JSON.stringify({ type: "connected", connectionId: "replacement" }));
    expect(getDataConnectionIds(relay).at(-1)).toBe("replacement");

    control.message(JSON.stringify({ type: "connected", connectionId: "overflow_2" }));
    expect(
      logger.messages.filter((entry) => {
        return entry.args.includes("relay_data_socket_capacity_reached");
      }),
    ).toHaveLength(2);
  });

  test("counts a closing data socket until close acknowledgement", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    const connectionIds = Array.from({ length: 256 }, (_, index) => `client_${index}`);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds }));
    control.message(JSON.stringify({ type: "connected", connectionId: "overflow_1" }));
    const socketCountAtCapacity = relay.sockets.length;
    const closingSocket = relay.sockets[1];
    closingSocket.deferClose = true;

    control.message(JSON.stringify({ type: "disconnected", connectionId: "client_0" }));
    expect(closingSocket.readyState).toBe(FakeRelayWebSocket.CLOSING);
    control.message(JSON.stringify({ type: "connected", connectionId: "client_0" }));
    control.message(JSON.stringify({ type: "connected", connectionId: "replacement" }));

    expect(relay.sockets).toHaveLength(socketCountAtCapacity);
    expect(
      logger.messages.filter((entry) => {
        return entry.args.includes("relay_data_socket_capacity_reached");
      }),
    ).toHaveLength(1);

    closingSocket.acknowledgeClose();
    control.message(JSON.stringify({ type: "connected", connectionId: "replacement" }));
    expect(relay.sockets).toHaveLength(socketCountAtCapacity + 1);
    expect(getDataConnectionIds(relay).at(-1)).toBe("replacement");

    control.message(JSON.stringify({ type: "connected", connectionId: "overflow_2" }));
    expect(
      logger.messages.filter((entry) => {
        return entry.args.includes("relay_data_socket_capacity_reached");
      }),
    ).toHaveLength(2);
  });

  test("applies connection ID validation to connected and disconnected messages", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: " valid_id " }));
    control.message(JSON.stringify({ type: "connected", connectionId: "invalid id" }));
    control.message(JSON.stringify({ type: "connected", connectionId: "x".repeat(129) }));

    expect(getDataConnectionIds(relay)).toEqual(["valid_id"]);
    const validDataSocket = relay.sockets[1];
    expect(validDataSocket.readyState).toBe(FakeRelayWebSocket.CONNECTING);

    control.message(JSON.stringify({ type: "disconnected", connectionId: "valid id" }));
    expect(validDataSocket.readyState).toBe(FakeRelayWebSocket.CONNECTING);
    control.message(JSON.stringify({ type: "disconnected", connectionId: " valid_id " }));
    expect(validDataSocket.readyState).toBe(FakeRelayWebSocket.CLOSED);
  });

  test("uses relayUseTls for control and data socket URLs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "[::1]:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    expect(relay.sockets[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(relay.sockets[1]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
  });

  test("signs relay server control and data socket URLs when relay auth key is present", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      daemonRelayAuthKeyPair: generateRelayAuthKeyPair(),
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    const controlUrl = new URL(relay.sockets[0]?.url ?? "");
    const dataUrl = new URL(relay.sockets[1]?.url ?? "");
    expect(controlUrl.searchParams.get("relayAuthPublicKeyB64")).toBeTruthy();
    expect(controlUrl.searchParams.get("relayAuthNonce")).toBeTruthy();
    expect(Number(controlUrl.searchParams.get("relayAuthIssuedAt"))).toBeGreaterThan(0);
    expect(controlUrl.searchParams.get("relayAuthSignatureB64")).toBeTruthy();
    expect(dataUrl.searchParams.get("relayAuthPublicKeyB64")).toBeTruthy();
    expect(dataUrl.searchParams.get("relayAuthNonce")).toBeTruthy();
    expect(Number(dataUrl.searchParams.get("relayAuthIssuedAt"))).toBeGreaterThan(0);
    expect(dataUrl.searchParams.get("relayAuthSignatureB64")).toBeTruthy();
  });

  test("closes wedged sockets with 1008 E2EE handshake timeout when handshake stalls", async () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();
    let attached = false;

    const pending = attachEncryptedSocket(
      socket,
      generateKeyPair(),
      logger as unknown as pino.Logger,
      async () => {
        attached = true;
      },
      {
        transport: "relay",
        externalSessionKey: "session:wedged",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      {
        handshakeTimeoutMs: 500,
        enableWebRtcUpgrade: false,
      },
    );

    await vi.advanceTimersByTimeAsync(500);
    await pending;

    expect(attached).toBe(false);
    expect(socket.closeCalls).toEqual([
      { code: 1008, reason: "E2EE handshake timeout" },
    ]);
    expect(socket.readyState).toBe(FakeRelayWebSocket.CLOSED);
    expect(hasLogMessage(logger, "warn", "relay_e2ee_handshake_failed")).toBe(true);
  });

  test("closes socket with 1011 without throwing when underlying error occurs after handshake before attachSocket", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();
    const attachSocket = vi.fn(async () => {});

    const pending = attachEncryptedSocket(
      socket,
      daemonKeyPair,
      logger as unknown as pino.Logger,
      attachSocket,
      {
        transport: "relay",
        externalSessionKey: "session:err-gap",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      { enableWebRtcUpgrade: false },
    );

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(clientKeyPair.publicKey),
      }),
    );
    expect(() => socket.fail(new Error("transport failure"))).not.toThrow();

    await pending;

    expect(attachSocket).not.toHaveBeenCalled();
    expect(socket.closeCalls).toEqual([{ code: 1011, reason: "E2EE transport error" }]);
    expect(socket.readyState).toBe(FakeRelayWebSocket.CLOSED);
  });

  test("skips attachSocket and WebRTC setup when socket closes after handshake before attach", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();
    const attachSocket = vi.fn(async () => {});
    const detectHostCandidates = vi.fn(async () => ({ hostIps: [], ipv6HostIps: [] }));

    const pending = attachEncryptedSocket(
      socket,
      daemonKeyPair,
      logger as unknown as pino.Logger,
      attachSocket,
      {
        transport: "relay",
        externalSessionKey: "session:close-gap",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      {
        enableWebRtcUpgrade: true,
        detectHostCandidates,
      },
    );

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(clientKeyPair.publicKey),
      }),
    );
    socket.dropFromPeer(1006, "peer gone");

    await pending;

    expect(attachSocket).not.toHaveBeenCalled();
    expect(detectHostCandidates).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(FakeRelayWebSocket.CLOSED);
  });

  test("closes once and skips attachSocket when undecryptable data arrives before attach", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();
    const attachSocket = vi.fn(async () => {});

    const pending = attachEncryptedSocket(
      socket,
      daemonKeyPair,
      logger as unknown as pino.Logger,
      attachSocket,
      {
        transport: "relay",
        externalSessionKey: "session:bad-frame-gap",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      { enableWebRtcUpgrade: false },
    );

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(clientKeyPair.publicKey),
      }),
    );
    socket.message(JSON.stringify({ type: "unexpected_plaintext" }));

    await pending;

    expect(attachSocket).not.toHaveBeenCalled();
    expect(socket.closeCalls).toHaveLength(1);
    expect(socket.closeCalls[0]?.code).toBe(1011);
  });

  test("does not replay pending messages when socket closes while attachSocket is in progress", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();

    const receivedMessages: unknown[] = [];
    const closeEvents: Array<[unknown, unknown]> = [];
    let attachStartedResolve: (() => void) | null = null;
    const attachStarted = new Promise<void>((resolve) => {
      attachStartedResolve = resolve;
    });
    let releaseAttach: (() => void) | null = null;

    const pending = attachEncryptedSocket(
      socket,
      daemonKeyPair,
      logger as unknown as pino.Logger,
      async (encryptedWs: RelaySocketLike) => {
        encryptedWs.on("message", (msg) => receivedMessages.push(msg));
        encryptedWs.on("close", (code, reason) => closeEvents.push([code, reason]));
        attachStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseAttach = resolve;
        });
      },
      {
        transport: "relay",
        externalSessionKey: "session:close-during-attach",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      { enableWebRtcUpgrade: true },
    );

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(clientKeyPair.publicKey),
      }),
    );
    await attachStarted;

    // Enqueue a valid encrypted frame while attachSocket is still awaiting
    const { deriveSharedKey, encryptToBytes } = await import("@chisacode/relay/e2ee");
    const sharedKey = deriveSharedKey(clientKeyPair.secretKey, daemonKeyPair.publicKey);
    const salt = new Uint8Array(16).fill(7);
    const encrypted = encryptToBytes(sharedKey, JSON.stringify({ type: "queued" }), 0n, salt);
    socket.message(Buffer.from(encrypted).toString("base64"));
    await Promise.resolve();

    socket.dropFromPeer(1001, "closed during attach");
    releaseAttach?.();

    await pending;

    expect(receivedMessages).toEqual([]);
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0]?.[0]).toBe(1001);
  });

  test("does not produce an unhandled rejection when sending on an encrypted socket after close", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();

    let capturedSocket: RelaySocketLike | null = null;
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const pending = attachEncryptedSocket(
        socket,
        daemonKeyPair,
        logger as unknown as pino.Logger,
        async (encryptedWs) => {
          capturedSocket = encryptedWs;
        },
        {
          transport: "relay",
          externalSessionKey: "session:send-after-close",
          requireDeviceAuth: true,
          serverId: "srv_test",
        },
        { enableWebRtcUpgrade: false },
      );

      socket.message(
        JSON.stringify({
          type: "e2ee_hello",
          key: exportPublicKey(clientKeyPair.publicKey),
        }),
      );
      await pending;

      expect(capturedSocket).not.toBeNull();
      socket.dropFromPeer(1000, "closed");
      capturedSocket!.send(JSON.stringify({ type: "ping" }));
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  test("notifies upper layer once with 1008 when a different client key sends hello after attach", async () => {
    const logger = createMockLogger();
    const daemonKeyPair = generateKeyPair();
    const clientKeyPair = generateKeyPair();
    const otherKeyPair = generateKeyPair();
    const socket = new FakeRelayWebSocket("wss://relay.example.test/ws");
    socket.open();

    const closeEvents: Array<[unknown, unknown]> = [];
    const pending = attachEncryptedSocket(
      socket,
      daemonKeyPair,
      logger as unknown as pino.Logger,
      async (encryptedWs) => {
        encryptedWs.on("close", (code, reason) => closeEvents.push([code, reason]));
      },
      {
        transport: "relay",
        externalSessionKey: "session:rehello-mismatch",
        requireDeviceAuth: true,
        serverId: "srv_test",
      },
      { enableWebRtcUpgrade: true },
    );

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(clientKeyPair.publicKey),
      }),
    );
    await pending;

    socket.message(
      JSON.stringify({
        type: "e2ee_hello",
        key: exportPublicKey(otherKeyPair.publicKey),
      }),
    );
    await Promise.resolve();

    expect(socket.closeCalls).toEqual([{ code: 1008, reason: "E2EE re-handshake key mismatch" }]);
    expect(closeEvents).toEqual([[1008, "E2EE re-handshake key mismatch"]]);
  });

  test("closes stale OPEN data sockets absent from a complete sync and frees slot after close", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["stale_client", "active_client"] }));

    const staleSocket = relay.sockets[1];
    const activeSocket = relay.sockets[2];
    staleSocket.deferClose = true;
    staleSocket.open();
    activeSocket.open();

    control.message(JSON.stringify({ type: "sync", connectionIds: ["active_client"] }));

    expect(staleSocket.closeCalls).toEqual([{ code: 1001, reason: "Client disconnected" }]);
    expect(staleSocket.readyState).toBe(FakeRelayWebSocket.CLOSING);
    expect(activeSocket.closeCalls).toEqual([]);

    // Slot remains occupied until close acknowledgement
    control.message(JSON.stringify({ type: "connected", connectionId: "stale_client" }));
    expect(relay.sockets).toHaveLength(3);

    staleSocket.acknowledgeClose();
    control.message(JSON.stringify({ type: "connected", connectionId: "stale_client" }));
    expect(relay.sockets).toHaveLength(4);
  });

  test("does not close CONNECTING data sockets absent from a complete sync", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: "connecting_client" }));

    const connectingSocket = relay.sockets[1];
    expect(connectingSocket.readyState).toBe(FakeRelayWebSocket.CONNECTING);

    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));

    expect(connectingSocket.closeCalls).toEqual([]);
    expect(connectingSocket.readyState).toBe(FakeRelayWebSocket.CONNECTING);
  });

  test("does not close existing OPEN data sockets when sync list is truncated by cap or inspection limit", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: "existing_open" }));
    const existingSocket = relay.sockets[1];
    existingSocket.open();

    // More than 256 valid IDs (truncated at cap)
    const overCapIds = Array.from({ length: 257 }, (_, i) => `client_${i}`);
    control.message(JSON.stringify({ type: "sync", connectionIds: overCapIds }));
    expect(existingSocket.closeCalls).toEqual([]);

    // More than 512 raw items (truncated at inspection limit)
    const overInspectIds = Array.from({ length: 513 }, () => "other_client");
    control.message(JSON.stringify({ type: "sync", connectionIds: overInspectIds }));
    expect(existingSocket.closeCalls).toEqual([]);
  });

  test("logs and closes data socket when non-E2EE attachSocket throws or rejects", async () => {
    const logger = createMockLogger();
    let callCount = 0;
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("sync attach failure");
        }
        return Promise.reject(new Error("async attach failure"));
      },
      relayEndpoint: "relay.chisacode.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "connected", connectionId: "sync_fail" }));
    control.message(JSON.stringify({ type: "connected", connectionId: "async_fail" }));

    const syncFailSocket = relay.sockets[1];
    const asyncFailSocket = relay.sockets[2];
    expect(() => syncFailSocket.open()).not.toThrow();
    asyncFailSocket.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(syncFailSocket.closeCalls).toEqual([{ code: 1011, reason: "Socket attach failed" }]);
    expect(asyncFailSocket.closeCalls).toEqual([{ code: 1011, reason: "Socket attach failed" }]);
    expect(
      logger.messages.filter((entry) => entry.args.includes("relay_data_attach_failed")),
    ).toHaveLength(2);
  });
});
