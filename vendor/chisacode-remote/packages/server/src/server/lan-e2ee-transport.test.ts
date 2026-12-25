import { createServer, type Server as HTTPServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type pino from "pino";
import {
  createClientChannel,
  exportPublicKey,
  generateKeyPair,
  type Transport,
} from "@chisacode/relay/e2ee";
import { LAN_E2EE_WS_PATH, startLanE2eeTransport } from "./lan-e2ee-transport.js";
import type { RelaySocketLike } from "./relay-transport.js";

function createMockLogger() {
  const logger = {
    child: () => logger,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  return logger as unknown as pino.Logger;
}

function createWsTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send: (data) => {
      ws.send(data);
    },
    close: (code?: number, reason?: string) => {
      ws.close(code, reason);
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      const copy = new Uint8Array(buf.byteLength);
      copy.set(buf);
      transport.onmessage?.(copy.buffer);
    } else {
      transport.onmessage?.(typeof data === "string" ? data : String(data));
    }
  });
  ws.on("close", (code, reason) => {
    transport.onclose?.(code, reason.toString());
  });
  ws.on("error", (err) => {
    transport.onerror?.(err instanceof Error ? err : new Error(String(err)));
  });
  return transport;
}

describe("lan-e2ee-transport", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  test("closes an errored connection with 1011 before listener setup without disrupting another client", async () => {
    const httpServer: HTTPServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const daemonKeyPair = generateKeyPair();
    const daemonPubKeyB64 = exportPublicKey(daemonKeyPair.publicKey);

    const serverSockets: WebSocket[] = [];
    const originalHandleUpgrade = WebSocketServer.prototype.handleUpgrade;
    vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation(function (
      this: WebSocketServer,
      req,
      socket,
      head,
      cb,
    ) {
      return originalHandleUpgrade.call(this, req, socket, head, (ws, request) => {
        serverSockets.push(ws);
        cb(ws, request);
      });
    });

    let attachCallCount = 0;
    let firstAttachStartedResolve: (() => void) | null = null;
    const firstAttachStarted = new Promise<void>((resolve) => {
      firstAttachStartedResolve = resolve;
    });
    let releaseFirstAttach: (() => void) | null = null;

    const controller = startLanE2eeTransport({
      httpServer,
      logger: createMockLogger(),
      serverId: "srv_lan_test",
      daemonKeyPair,
      daemonPublicKeyB64: daemonPubKeyB64,
      attachSocket: async (ws: RelaySocketLike) => {
        attachCallCount += 1;
        if (attachCallCount === 1) {
          firstAttachStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstAttach = resolve;
          });
          return;
        }
        ws.on("message", (data) => {
          ws.send(`echo:${String(data)}`);
        });
      },
    });

    cleanups.push(async () => {
      releaseFirstAttach?.();
      await controller.stop();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const url = `ws://127.0.0.1:${port}${LAN_E2EE_WS_PATH}?serverId=srv_lan_test`;

    // Client 1: completes E2EE handshake, then underlying server socket errors before attachSocket binds listeners
    const clientWs1 = new WebSocket(url);
    cleanups.push(async () => {
      if (clientWs1.readyState === WebSocket.OPEN || clientWs1.readyState === WebSocket.CONNECTING) {
        clientWs1.close();
      }
    });
    await new Promise<void>((resolve, reject) => {
      clientWs1.once("open", () => resolve());
      clientWs1.once("error", reject);
    });

    const client1Closed = new Promise<{ code: number; reason: string }>((resolve) => {
      clientWs1.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    const client1Opened = new Promise<void>((resolve) => {
      void createClientChannel(createWsTransport(clientWs1), daemonPubKeyB64, {
        onopen: () => resolve(),
      });
    });

    await Promise.all([client1Opened, firstAttachStarted]);
    expect(serverSockets[0]).toBeDefined();

    expect(() => {
      serverSockets[0].emit("error", new Error("simulated lan transport error"));
    }).not.toThrow();

    const closeInfo = await client1Closed;
    expect(closeInfo.code).toBe(1011);
    releaseFirstAttach?.();

    // Client 2: connects on the same HTTP server and exchanges encrypted messages normally
    const clientWs2 = new WebSocket(url);
    cleanups.push(async () => {
      if (clientWs2.readyState === WebSocket.OPEN || clientWs2.readyState === WebSocket.CONNECTING) {
        clientWs2.close();
      }
    });
    await new Promise<void>((resolve, reject) => {
      clientWs2.once("open", () => resolve());
      clientWs2.once("error", reject);
    });

    const client2Messages: Array<string | ArrayBuffer> = [];
    let client2GotReplyResolve: (() => void) | null = null;
    const client2GotReply = new Promise<void>((resolve) => {
      client2GotReplyResolve = resolve;
    });
    let client2OpenedResolve: (() => void) | null = null;
    const client2Opened = new Promise<void>((resolve) => {
      client2OpenedResolve = resolve;
    });

    const clientChannel2 = await createClientChannel(
      createWsTransport(clientWs2),
      daemonPubKeyB64,
      {
        onopen: () => client2OpenedResolve?.(),
        onmessage: (data) => {
          client2Messages.push(data);
          client2GotReplyResolve?.();
        },
      },
    );

    await client2Opened;
    await clientChannel2.send("hello-lan");
    await client2GotReply;

    expect(client2Messages).toEqual(["echo:hello-lan"]);
  });
});
