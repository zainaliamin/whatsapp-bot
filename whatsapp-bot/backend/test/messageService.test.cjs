const test = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "production";
const { clientManager } = require("../src/baileys/clientManager");
const clientRepository = require("../src/repositories/clientRepository");
const messageRepository = require("../src/repositories/messageRepository");
const numberCheckRepository = require("../src/repositories/numberCheckRepository");
const messageService = require("../src/services/messageService");
const recipientQuota = require("../src/services/recipientQuotaService");
const { logger } = require("../src/config/logger");
const { normalizeRecipientNumber, recipientLimitError } = require("../src/utils/recipientQuota");

function setup(t, sendMessage) {
  const statuses = [];
  const presence = [];
  const sock = {
    sendPresenceUpdate: async (type) => { presence.push(type); },
    sendMessage: () => { throw new Error("Unpersisted send path was used"); }
  };
  t.mock.method(global, "setTimeout", (callback) => { queueMicrotask(callback); });
  t.mock.method(logger, "error", () => {});
  t.mock.method(recipientQuota, "prepareRecipient", async (_userId, recipientNumber) => ({
    recipientNumber: normalizeRecipientNumber(recipientNumber), knownMonth: null
  }));
  t.mock.method(clientRepository, "findByUserId", async () => ({ id: 10, status: "READY" }));
  t.mock.method(clientManager, "getClientByUserId", () => ({ sock, sendMessage }));
  t.mock.method(numberCheckRepository, "findValidByUserAndPhone", async () => ({
    isOnWhatsapp: true, whatsappJid: "923001234567@s.whatsapp.net"
  }));
  t.mock.method(messageRepository, "createMessage", async () => ({ id: 41 }));
  t.mock.method(messageRepository, "updateMessageStatus", async (id, status) => { statuses.push({ id, status }); });
  return { statuses, presence };
}

test("text and image API paths both use the durable sender with their log ID", async (t) => {
  const calls = [];
  const { statuses, presence } = setup(t, async (...args) => {
    calls.push(args);
    return { key: { id: "original-whatsapp-id" } };
  });
  const common = { userId: 1, recipientNumber: "923001234567", sourceApplication: "test" };
  const text = await messageService.sendTextMessage({ ...common, messageText: "Receipt" });
  const image = await messageService.sendImageMessage({ ...common, imageUrl: "https://example.invalid/invoice.png", caption: "Invoice" });
  const preparedRecipient = { recipientNumber: "923001234567", knownMonth: null };
  assert.deepEqual(calls, [
    ["923001234567@s.whatsapp.net", { text: "Receipt" }, 41, preparedRecipient],
    ["923001234567@s.whatsapp.net", { image: { url: "https://example.invalid/invoice.png" }, caption: "Invoice" }, 41, preparedRecipient]
  ]);
  assert.deepEqual(text, { messageId: 41, status: "SENT", whatsappMessageId: "original-whatsapp-id" });
  assert.deepEqual(image, text);
  assert.deepEqual(statuses, [{ id: 41, status: "SENT" }, { id: 41, status: "SENT" }]);
  assert.deepEqual(presence, ["available", "composing", "paused", "available", "composing", "paused"]);
});

test("retry storage failure has a specific API error and keeps the message unsent", async (t) => {
  const { statuses, presence } = setup(t, async () => {
    throw Object.assign(new Error("Retry storage unavailable"), { code: "WHATSAPP_RETRY_STORAGE_FAILED" });
  });
  await assert.rejects(messageService.sendTextMessage({
    userId: 1, recipientNumber: "923001234567", messageText: "Receipt", sourceApplication: "test"
  }), (err) => err.statusCode === 503 && err.details.code === "WHATSAPP_RETRY_STORAGE_FAILED");
  assert.deepEqual(statuses, [{ id: 41, status: "FAILED" }]);
  assert.equal(presence.at(-1), "paused");
});

test("a quota rejection preserves the same API error across text and image sends", async (t) => {
  const error = recipientLimitError({ limit: 1, used: 1, remaining: 0 });
  const { statuses } = setup(t, async () => { throw error; });
  const common = { userId: 1, recipientNumber: "+92 300 1234567", sourceApplication: "test" };
  await assert.rejects(messageService.sendTextMessage({ ...common, messageText: "Receipt" }), error);
  await assert.rejects(messageService.sendImageMessage({ ...common, imageUrl: "https://example.invalid/a.png" }), error);
  assert.deepEqual(statuses, [{ id: 41, status: "FAILED" }, { id: 41, status: "FAILED" }]);
});

test("an exhausted quota stops a new send before accessing WhatsApp or creating a message log", async (t) => {
  const { statuses, presence } = setup(t, () => assert.fail("Send must stop at the quota precheck"));
  const error = recipientLimitError({ limit: 1, used: 1, remaining: 0 });
  t.mock.method(recipientQuota, "prepareRecipient", async () => { throw error; });
  await assert.rejects(messageService.sendTextMessage({
    userId: 1, recipientNumber: "923001234567", messageText: "Receipt", sourceApplication: "test"
  }), error);
  assert.equal(clientRepository.findByUserId.mock.callCount(), 0);
  assert.equal(messageRepository.createMessage.mock.callCount(), 0);
  assert.deepEqual(statuses, []);
  assert.deepEqual(presence, []);
});

test("a failed status write does not mask the storage failure for text or image sends", async (t) => {
  setup(t, async () => {
    throw Object.assign(new Error("Retry storage unavailable"), { code: "WHATSAPP_RETRY_STORAGE_FAILED" });
  });
  t.mock.method(messageRepository, "updateMessageStatus", async () => {
    throw new Error("Database connection lost during status update");
  });
  const common = { userId: 1, recipientNumber: "923001234567", sourceApplication: "test" };
  const expected = (err) => err.statusCode === 503 && err.details.code === "WHATSAPP_RETRY_STORAGE_FAILED";
  await assert.rejects(messageService.sendTextMessage({ ...common, messageText: "Receipt" }), expected);
  await assert.rejects(messageService.sendImageMessage({ ...common, imageUrl: "https://example.invalid/invoice.png" }), expected);
});
