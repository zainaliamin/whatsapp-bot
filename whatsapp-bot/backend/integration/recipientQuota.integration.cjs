const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const mysql = require("mysql2/promise");

const testDatabaseUrl = process.env.RECIPIENT_QUOTA_TEST_MYSQL_URL;
assert.ok(testDatabaseUrl, "Set RECIPIENT_QUOTA_TEST_MYSQL_URL to an isolated MySQL server.");
const connectionUrl = new URL(testDatabaseUrl);
assert.equal(connectionUrl.protocol, "mysql:");
const database = `recipient_quota_test_${randomBytes(8).toString("hex")}`;
const legacyDatabase = `${database}_legacy`;
const schemaDirectory = path.join(__dirname, "../database");
const firstNumber = "923001234560";
const secondNumber = "923001234561";
const thirdNumber = "923001234562";
const unavailableNumber = "923001234563";

let connection, pool, query, quota, signAccessToken, clientManager, ClientManager;
let server, origin, adminId, tokenService, processQueue, baileys;
let accountNumber = 0;
const testSchemas = [];

test.before(async () => {
  const mysqlOptions = {
    host: connectionUrl.hostname,
    port: Number(connectionUrl.port || 3306),
    user: decodeURIComponent(connectionUrl.username),
    password: decodeURIComponent(connectionUrl.password)
  };
  connection = await mysql.createConnection({ ...mysqlOptions, multipleStatements: true });
  for (const schema of [database, legacyDatabase]) {
    await connection.query(`CREATE DATABASE \`${schema}\``);
    testSchemas.push(schema);
  }
  await connection.query(`USE \`${database}\``);
  await connection.query(await readFile(path.join(schemaDirectory, "schema.sql"), "utf8"));

  Object.assign(process.env, {
    NODE_ENV: "production",
    DB_HOST: mysqlOptions.host,
    DB_PORT: String(mysqlOptions.port),
    DB_USER: mysqlOptions.user,
    DB_PASSWORD: mysqlOptions.password,
    DB_NAME: database
  });
  ({ pool, query } = require("../src/config/database"));
  ({ clientManager, ClientManager } = require("../src/baileys/clientManager"));
  ({ signAccessToken } = require("../src/utils/token"));
  ({ processQueue } = require("../src/services/bulkWorker"));
  quota = require("../src/services/recipientQuotaService");
  tokenService = require("../src/services/tokenService");
  require("../src/config/logger").logger.level = "silent";
  baileys = await import("@whiskeysockets/baileys");

  await quota.assertReady();
  const admin = await require("../src/repositories/userRepository").createUser({
    name: "Quota Test Admin", email: "quota-admin@example.com", password: "unused", role: "admin"
  });
  adminId = admin.id;
  server = require("../src/app").app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  try {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (clientManager) clientManager.clients.clear();
    if (pool) await pool.end();
  } finally {
    if (connection) {
      try {
        for (const schema of testSchemas) await connection.query(`DROP DATABASE \`${schema}\``);
      } finally {
        await connection.end();
      }
    }
  }
});

async function request(route, { token, method = "GET", body, status = 200 } = {}) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": "application/json" })
    },
    body: body && JSON.stringify(body)
  });
  const payload = await response.json();
  const allowedStatuses = Array.isArray(status) ? status : [status];
  assert.ok(allowedStatuses.includes(response.status), `${method} ${route}: received ${response.status}, expected ${allowedStatuses.join(" or ")}. ${JSON.stringify(payload)}`);
  return payload.data;
}

function adminToken() {
  return signAccessToken({ id: adminId, role: "admin" });
}

function futureDate() {
  return new Date(Date.now() + 60 * 86_400_000).toISOString();
}

async function createAccount(limit) {
  const user = await request("/api/auth/register", {
    method: "POST", status: 201,
    body: { name: "Quota Test User", email: `quota-user-${++accountNumber}@example.com`, password: "example-1234" }
  });
  const account = {
    id: user.id,
    token: signAccessToken({ id: user.id, role: "user" }),
    apiToken: await tokenService.getOrCreateUserToken(user.id)
  };
  if (limit !== undefined) await updateAccount(account, { messageExpiryDate: futureDate(), monthlyRecipientLimit: limit });
  return account;
}

function updateAccount(account, body, status = 200, token = adminToken()) {
  return request(`/api/admin/users/${account.id}`, { token, method: "PATCH", body, status });
}

function usage(account) {
  return request("/api/users/recipient-quota", { token: account.token });
}

function send(account, recipientNumber, { kind = "text", status = 201 } = {}) {
  return request(`/api/messages/send-${kind}`, {
    token: account.apiToken, method: "POST", status,
    body: {
      recipientNumber, sourceApplication: "quota-integration",
      ...(kind === "text" ? { messageText: "Quota test" } : { imageUrl: "https://example.invalid/a.jpg" })
    }
  });
}

async function attachTestSocket(account) {
  const client = await query("INSERT INTO clients (user_id, status) VALUES (?, 'READY')", [account.id]);
  const lookups = [];
  const relays = [];
  const transport = { nextMessageId: null, failRelay: false, lookups, relays };
  const manager = new ClientManager({ loadBaileys: async () => ({
    ...baileys,
    DEFAULT_CONNECTION_CONFIG: { ...baileys.DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false },
    useMultiFileAuthState: async () => ({ state: { creds: { signedIdentityKey: { public: randomBytes(32) } } } }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    generateMessageIDV2: () => {
      const id = transport.nextMessageId || randomBytes(12).toString("hex");
      transport.nextMessageId = null;
      return id;
    },
    generateWAMessage: async (jid, content, { messageId }) => ({
      key: { id: messageId, remoteJid: jid, fromMe: true },
      message: content.image ? { imageMessage: { url: content.image.url } } : { conversation: content.text }
    }),
    makeWASocket: (config) => ({
      user: { id: "923009999999@s.whatsapp.net" }, ev: { on() {} },
      sendPresenceUpdate: async () => {},
      onWhatsApp: async (jid) => {
        lookups.push(jid);
        return [{ exists: !jid.startsWith(unavailableNumber), jid }];
      },
      relayMessage: async (jid, content, { messageId }) => {
        const persisted = await config.getMessage({ id: messageId, remoteJid: jid, fromMe: true });
        assert.ok(persisted, "The recovery payload must already be committed before relay");
        relays.push({ jid, content, messageId });
        if (transport.failRelay) throw new Error("WhatsApp transport interrupted");
      }
    })
  }) });
  await manager._initClient(account.id, client.insertId, tmpdir());
  clientManager.clients.set(String(account.id), manager.getClientByUserId(account.id));
  return transport;
}

test("migration preserves existing accounts and installs both unique quota keys", async () => {
  await connection.query(`USE \`${legacyDatabase}\``);
  await connection.query(`CREATE TABLE users (id BIGINT NOT NULL PRIMARY KEY, message_expiry_date DATETIME NULL);
    INSERT INTO users VALUES (1, '2030-01-01')`);
  await connection.query(await readFile(path.join(schemaDirectory, "migrations/20261207_add_monthly_recipient_quota.sql"), "utf8"));
  const [[row]] = await connection.query("SELECT id, monthly_recipient_limit FROM users WHERE id = 1");
  assert.deepEqual(row, { id: 1, monthly_recipient_limit: null });
  await connection.query("INSERT INTO monthly_recipients VALUES (1, '2026-12-01', '923001234560', 1)");
  await assert.rejects(connection.query("INSERT INTO monthly_recipients VALUES (1, '2026-12-01', '923001234560', 2)"), { code: "ER_DUP_ENTRY" });
  await assert.rejects(connection.query("INSERT INTO monthly_recipients VALUES (1, '2026-12-01', '923001234561', 1)"), { code: "ER_DUP_ENTRY" });
});

test("first approval assigns 500, renewals preserve limits, and only admins can set 1–2,000", async () => {
  const account = await createAccount();
  assert.equal((await usage(account)).limit, null);
  assert.equal((await send(account, firstNumber, { status: 403 })).code, "MESSAGING_DISABLED");
  assert.equal((await updateAccount(account, { messageExpiryDate: futureDate() })).monthlyRecipientLimit, 500);
  assert.equal((await updateAccount(account, { monthlyRecipientLimit: 2000 })).monthlyRecipientLimit, 2000);
  assert.equal((await updateAccount(account, { messageExpiryDate: futureDate() })).monthlyRecipientLimit, 2000);
  await updateAccount(account, { monthlyRecipientLimit: 2001 }, 400);
  await updateAccount(account, { monthlyRecipientLimit: 0 }, 400);
  await updateAccount(account, { monthlyRecipientLimit: 1.5 }, 400);
  await updateAccount(account, { monthlyRecipientLimit: 1 }, 403, account.token);
  const created = await request("/api/admin/users", {
    token: adminToken(), method: "POST", status: 201,
    body: { name: "Approved User", email: "approved@example.com", password: "example-1234", messageExpiryDate: futureDate() }
  });
  assert.equal(created.monthlyRecipientLimit, 500);
});

test("text and images share normalized slots and full accounts reject new numbers before using WhatsApp", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const account = await createAccount(2);
  const transport = await attachTestSocket(account);
  assert.equal((await send(account, unavailableNumber, { status: 422 })).code, "NUMBER_NOT_ON_WHATSAPP");
  assert.equal((await usage(account)).used, 0);
  await send(account, firstNumber);
  await send(account, "+92 300 1234560", { kind: "image" });
  await send(account, secondNumber);
  await updateAccount(account, { monthlyRecipientLimit: 1 });
  await send(account, `00${secondNumber}`);
  const lookupsBefore = transport.lookups.length;
  const error = await send(account, thirdNumber, { kind: "image", status: 403 });
  assert.equal(error.code, "RECIPIENT_LIMIT_REACHED");
  assert.equal(transport.lookups.length, lookupsBefore);
  assert.equal(transport.relays.length, 4);
  assert.equal((await usage(account)).remaining, 0);
  const adminRows = await request("/api/admin/users", { token: adminToken() });
  const user = adminRows.find((row) => row.id === account.id);
  assert.deepEqual([user.monthlyRecipientLimit, user.monthlyRecipientsUsed], [1, 2]);
});

test("the last-slot race commits one recipient and retry write failures roll back their slots", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const account = await createAccount(1);
  const reserve = (recipientNumber) => quota.persistAuthorizedSend({ userId: account.id, recipientNumber, save: async () => {} });
  const results = await Promise.allSettled([reserve(firstNumber), reserve(secondNumber)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.find((result) => result.status === "rejected").reason.details.code, "RECIPIENT_LIMIT_REACHED");
  await updateAccount(account, { monthlyRecipientLimit: 2 });
  const transport = await attachTestSocket(account);
  const [known] = await query("SELECT recipient_number FROM monthly_recipients WHERE user_id = ?", [account.id]);
  const first = await send(account, known.recipient_number);
  transport.nextMessageId = first.whatsappMessageId;
  assert.equal((await send(account, thirdNumber, { status: 503 })).code, "WHATSAPP_RETRY_STORAGE_FAILED");
  assert.equal((await usage(account)).used, 1);
  assert.equal(transport.relays.length, 1);
  transport.failRelay = true;
  await send(account, thirdNumber, { status: 500 });
  assert.equal((await usage(account)).used, 2);
  assert.equal(transport.relays.length, 2);
});

test("a direct send and the bulk worker competing for the last slot relay only one message", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const account = await createAccount(1);
  const transport = await attachTestSocket(account);
  await request("/api/bulk/enqueue", {
    token: account.token, method: "POST", status: 201,
    body: { messages: [{ recipientNumber: secondNumber, messageText: "Bulk competitor" }] }
  });
  const [direct] = await Promise.all([send(account, firstNumber, { status: [201, 403] }), processQueue()]);
  const bulk = await request("/api/bulk/stats", { token: account.token });
  assert.equal(transport.relays.length, 1);
  assert.equal(bulk.recipientQuota.used, 1);
  if (direct.status === "SENT") {
    assert.equal(bulk.FAILED, 1);
  } else {
    assert.equal(direct.code, "RECIPIENT_LIMIT_REACHED");
    assert.equal(bulk.SENT, 1);
  }
});

test("the highest slot enforces the 2,000-contact ceiling", async () => {
  const account = await createAccount(2000);
  const { monthStart } = await usage(account);
  const recipients = Array.from({ length: 1999 }, (_, index) => [
    account.id, monthStart, String(923500000000 + index), index + 1
  ]);
  await query(`INSERT INTO monthly_recipients (user_id, month_start, recipient_number, slot_number)
    VALUES ${recipients.map(() => "(?, ?, ?, ?)").join(", ")}`, recipients.flat());

  const prepared = await quota.prepareRecipient(account.id, firstNumber);
  assert.equal(prepared.knownMonth, null);
  await quota.persistAuthorizedSend({ userId: account.id, ...prepared, save: async () => {} });
  assert.deepEqual(await usage(account), { monthStart, limit: 2000, used: 2000, remaining: 0 });
  assert.equal((await quota.prepareRecipient(account.id, firstNumber)).knownMonth, monthStart);
  await assert.rejects(quota.prepareRecipient(account.id, secondNumber), (error) => error.details?.code === "RECIPIENT_LIMIT_REACHED");
});

test("bulk sends share API usage and can explicitly retry after a cap increase", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const account = await createAccount(1);
  const transport = await attachTestSocket(account);
  await send(account, firstNumber);
  const queued = await request("/api/bulk/enqueue", {
    token: account.token, method: "POST", status: 201,
    body: { messages: [{ recipientNumber: secondNumber, messageText: "New recipient" },
      { recipientNumber: "+92 300 1234560", mediaUrl: "https://example.invalid/a.jpg" }] }
  });
  assert.equal(queued.quotaPreview.exceedsBy, 1);
  await processQueue();
  await processQueue();
  assert.equal(transport.relays.length, 2);
  const stats = await request("/api/bulk/stats", { token: account.token });
  assert.deepEqual([stats.SENT, stats.FAILED, stats.recipientQuota.used], [1, 1, 1]);
  const failed = await request("/api/bulk/messages?status=FAILED&limit=200", { token: account.token });
  assert.match(failed.messages[0].error_message, /RECIPIENT_LIMIT_REACHED/);
  await updateAccount(account, { monthlyRecipientLimit: 2 });
  assert.equal((await request("/api/bulk/failed/requeue", { method: "POST", token: account.token })).count, 1);
  await processQueue();
  assert.equal(transport.relays.length, 3);
  assert.equal((await usage(account)).used, 2);
});

test("rollover gives queued sends a new slot and cleanup preserves the new month", async (t) => {
  const year = new Date().getUTCFullYear() + 1;
  const midnight = Date.UTC(year, 11, 31, 19);
  t.mock.timers.enable({ apis: ["Date"], now: midnight - 1 });
  t.mock.method(Math, "random", () => 0);
  const account = await createAccount(1);
  await attachTestSocket(account);
  await send(account, firstNumber);
  await request("/api/bulk/enqueue", {
    token: account.token, method: "POST", status: 201,
    body: { messages: [{ recipientNumber: secondNumber, messageText: "Next month" }] }
  });
  t.mock.timers.setTime(midnight);
  assert.deepEqual(await usage(account), { monthStart: `${year + 1}-01-01`, limit: 1, used: 0, remaining: 1 });
  await processQueue();
  assert.equal((await usage(account)).used, 1);
  await quota.deleteExpired();
  const rows = await query("SELECT recipient_number, slot_number FROM monthly_recipients WHERE user_id = ?", [account.id]);
  assert.deepEqual(rows, [{ recipient_number: secondNumber, slot_number: 1 }]);
});

test("a quota-blocked job survives rollover grace and ordinary failed jobs expire", async () => {
  const { getQuotaMonth } = require("../src/utils/recipientQuota");
  const rollover = new Date(`${getQuotaMonth()}T00:00:00+05:00`).getTime();
  const previousMonth = getQuotaMonth(new Date(rollover - 1));
  const account = await createAccount();
  await query("INSERT INTO bulk_message_queue (user_id, recipient_number, status, error_message, updated_at) VALUES (?, ?, 'FAILED', ?, ?), (?, ?, 'FAILED', ?, ?)", [
    account.id, firstNumber, "RECIPIENT_LIMIT_REACHED", previousMonth,
    account.id, secondNumber, "Transport failed", previousMonth
  ]);
  const workerPath = require.resolve("../src/services/bulkWorker");
  delete require.cache[workerPath];
  const { cleanupExpiredTerminalMessages } = require(workerPath);
  await cleanupExpiredTerminalMessages(rollover);
  assert.deepEqual(await query("SELECT recipient_number FROM bulk_message_queue WHERE user_id = ?", [account.id]), [{ recipient_number: firstNumber }]);
  await cleanupExpiredTerminalMessages(rollover + 3 * 86_400_000);
  assert.deepEqual(await query("SELECT recipient_number FROM bulk_message_queue WHERE user_id = ?", [account.id]), []);
});
