const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const test = require("node:test");

process.env.NODE_ENV = "production";
const clientRepository = require("../src/repositories/clientRepository");
const socketServer = require("../src/sockets/socketServer");
const { logger } = require("../src/config/logger");
const { clientManager, ClientManager } = require("../src/baileys/clientManager");
const tokenService = require("../src/services/tokenService");
const { signAccessToken } = require("../src/utils/token");
const { app } = require("../src/app");

test("Baileys can decode a handshake frame with the app's child logger", async (t) => {
  const { NoiseSession, setLogger } = await import("baileys-core");
  const { NOISE_WA_HEADER } = await import("@whiskeysockets/baileys");
  const wrappedLogger = new ClientManager().createBaileysLogger(1, 2).child({ class: "ns" });
  t.after(() => setLogger(logger));
  setLogger(wrappedLogger);

  const session = new NoiseSession(Buffer.alloc(32), NOISE_WA_HEADER);
  session.feedFrames(Buffer.from([0, 0, 1, 42]));
  assert.deepEqual(Buffer.from(session.nextFrameRaw()), Buffer.from([42]));
});

test("a timeout before pairing keeps QR retries available and reports a failed retry", async (t) => {
  const baileys = await import("@whiskeysockets/baileys");
  const io = socketServer.initSocketServer(createServer());
  t.after(() => io.close());
  const emit = t.mock.fn();
  const broadcast = t.mock.method(io, "to", () => ({ emit }));
  t.mock.method(clientRepository, "updateStatusById", async () => {});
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

test("delete and create starts a fresh pairing and an authenticated refresh can read its QR", async (t) => {
  const baileys = await import("@whiskeysockets/baileys");
  const root = await mkdtemp(path.join(tmpdir(), "wa-client-recreate-"));
  const userId = 1234;
  t.mock.method(clientManager, "getSessionPath", () => root);
  t.mock.method(logger, "info", () => {});
  t.mock.method(logger, "warn", () => {});
  t.after(async () => {
    await clientManager.removeClient(userId);
    await rm(root, { recursive: true, force: true });
  });

  const sockets = [];
  t.mock.method(clientManager, "loadBaileys", async () => ({
    ...baileys,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    makeWASocket: ({ auth }) => {
      const socket = { auth, ev: new EventEmitter(), logout: async () => {} };
      sockets.push(socket);
      return socket;
    }
  }));
  let row;
  let nextId = 20;
  const changes = new EventEmitter();
  t.mock.method(clientRepository, "findByUserId", async (id) => id === userId ? row : null);
  t.mock.method(clientRepository, "createClient", async (client) => row = { ...client, id: ++nextId });
  t.mock.method(clientRepository, "deleteByUserId", async () => { row = null; });
  t.mock.method(clientRepository, "updateStatusById", async (id, status) => {
    if (row?.id === id) row.status = status;
    changes.emit(status);
  });
  const revokeToken = t.mock.method(tokenService, "revokeUserToken", async () => {});
  const getToken = t.mock.method(tokenService, "getOrCreateUserToken", async () => "test-token");

  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/api/client`;
  const headers = { Authorization: `Bearer ${signAccessToken({ id: userId })}` };
  const request = (route, method = "GET") => fetch(`${origin}/${route}`, { headers, method });

  assert.equal((await request("create", "POST")).status, 201);
  const previousPath = row.sessionPath;
  const [oldSocket] = sockets;
  oldSocket.auth.creds.me = { id: "923001234567@s.whatsapp.net" };
  const oldReady = once(changes, "READY");
  oldSocket.ev.emit("connection.update", { connection: "open" });
  await oldReady;
  await nextTurn();

  assert.equal((await request("delete", "DELETE")).status, 200);
  assert.equal(revokeToken.mock.callCount(), 1);
  assert.equal((await request("create", "POST")).status, 201);
  const [, newSocket] = sockets;
  assert.notEqual(row.sessionPath, previousPath);
  assert.equal(newSocket.auth.creds.me, undefined);

  oldSocket.ev.emit("creds.update");
  oldSocket.ev.emit("connection.update", { connection: "open" });
  await nextTurn();
  assert.equal(row.status, "CREATED");
  assert.equal(getToken.mock.callCount(), 1);

  const qrReady = once(changes, "QR_READY");
  newSocket.ev.emit("connection.update", { qr: "test-pairing-code" });
  await qrReady;
  const status = await request("status");
  assert.equal(status.headers.get("cache-control"), "no-store");
  const { data } = await status.json();
  assert.equal(data.status, "QR_READY");
  assert.match(data.qr, /^data:image\/png;base64,/);
  assert.equal((await fetch(`${origin}/status`)).status, 401);

  const newReady = once(changes, "READY");
  newSocket.ev.emit("connection.update", { connection: "open" });
  await newReady;
  const connected = await (await request("status")).json();
  assert.equal(connected.data.status, "READY");
  assert.equal(connected.data.qr, undefined);
});
