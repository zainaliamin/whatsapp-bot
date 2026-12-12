const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createServer } = require("node:http");
const { setImmediate: nextTurn } = require("node:timers/promises");
const test = require("node:test");

process.env.NODE_ENV = "production";
const clientRepository = require("../src/repositories/clientRepository");
const socketServer = require("../src/sockets/socketServer");
const { logger } = require("../src/config/logger");
const { ClientManager } = require("../src/baileys/clientManager");

test("a timeout before pairing keeps QR retries available and reports a failed retry", async (t) => {
  const baileys = await import("@whiskeysockets/baileys");
  const io = socketServer.initSocketServer(createServer());
  t.after(() => io.close());
  const emit = t.mock.fn();
  const broadcast = t.mock.method(io, "to", () => ({ emit }));
  t.mock.method(clientRepository, "updateStatusByUserId", async () => {});
  const reconnectError = t.mock.method(logger, "error", () => {});
  t.mock.method(logger, "warn", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = { ev: new EventEmitter() };
  const openSocket = t.mock.fn(() => socket);
  const loadError = new Error("Could not initialize WhatsApp socket");
  const loadAuth = t.mock.fn(async () => ({
    state: { creds: { signedIdentityKey: { public: Buffer.alloc(32, 7) } } },
    saveCreds: async () => {}
  }));
  const manager = new ClientManager({
    loadBaileys: async () => ({
      ...baileys,
      makeWASocket: openSocket,
      useMultiFileAuthState: loadAuth,
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] })
    })
  });
  const sessionPath = process.cwd();
  await manager.initClient(1, 2, sessionPath);
  loadAuth.mock.mockImplementationOnce(async () => { throw loadError; }, 1);

  socket.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 408 } } }
  });
  await nextTurn();
  assert.equal(emit.mock.calls[0].arguments[1].willRetry, true);

  t.mock.timers.tick(3000);
  await nextTurn();
  assert.equal(loadAuth.mock.callCount(), 2);
  assert.equal(openSocket.mock.callCount(), 1);
  assert.equal(reconnectError.mock.calls[0].arguments[0].err, loadError);
  const [event, status] = emit.mock.calls[1].arguments;
  assert.equal(broadcast.mock.calls[1].arguments[0], "user:1");
  assert.equal(event, "client:disconnected");
  assert.equal(status.status, "DISCONNECTED");
  assert.equal(status.willRetry, false);
  assert.match(status.message, /Reconnect Client/);
});
