const test = require("node:test");
const assert = require("node:assert/strict");
const { createRecipientQuotaService } = require("../src/services/recipientQuotaService");
const { getQuotaMonth } = require("../src/utils/recipientQuota");

function setup(initialLimit = 2) {
  const limits = new Map([[1, initialLimit], [2, initialLimit]]);
  let month = "2026-12-01";
  let rows = [];
  let next = Promise.resolve();
  const queries = [];

  function executeOn(data, sql, args) {
    queries.push(sql);
    if (sql.includes("AS quota_limit")) {
      const [usageMonth, accountId] = args;
      const latest = data.filter((row) => row.userId === accountId && row.monthStart === usageMonth).at(-1);
      return [{ quota_limit: limits.get(accountId), used: latest?.slot }];
    }
    if (sql.includes("DELETE FROM monthly_recipients")) {
      const [cutoffMonth] = args;
      rows = rows.filter((row) => row.monthStart >= cutoffMonth);
      return { affectedRows: data.length - rows.length };
    }
    const [userId, monthStart, number, slot] = args;
    const monthly = data.filter((row) => row.userId === userId && row.monthStart === monthStart);
    if (sql.includes("FOR UPDATE")) return [{ monthly_recipient_limit: limits.get(userId) }];
    if (sql.includes("INSERT INTO monthly_recipients")) {
      data.push({ userId, monthStart, number, slot });
      return {};
    }
    if (sql.includes("recipient_number = ?")) {
      return monthly.filter((row) => row.number === number);
    }
    if (sql.includes("recipient_number IN")) {
      return [{ total: monthly.filter((row) => args.slice(2).includes(row.number)).length }];
    }
    assert.match(sql, /ORDER BY slot_number DESC LIMIT 1/);
    return monthly.slice(-1).map((row) => ({ slot_number: row.slot }));
  }

  const quota = createRecipientQuotaService({
    currentMonth: () => month,
    execute: async (sql, args) => executeOn(rows, sql, args),
    transact: (work) => {
      const transaction = next.then(async () => {
        const draft = [...rows];
        const result = await work(async (sql, args) => executeOn(draft, sql, args));
        rows = draft;
        return result;
      });
      next = transaction.catch(() => {});
      return transaction;
    }
  });

  return {
    ...quota,
    send: (recipientNumber, userId = 1, save = async () => {}) => quota.persistAuthorizedSend({ userId, recipientNumber, save }),
    rows: () => rows,
    queries,
    setLimit: (limit) => limits.set(1, limit),
    setMonth: (nextMonth) => { month = nextMonth; }
  };
}

const limitReached = (error) => error.statusCode === 403 && error.details.code === "RECIPIENT_LIMIT_REACHED";

test("concurrent sends to distinct recipients compete for the last slot and repeats still send", async () => {
  const quota = setup(1);
  let persisted = 0;
  const save = async () => { persisted += 1; };
  const results = await Promise.allSettled([
    quota.send("+92 300 1234567", 1, save),
    quota.send("923001234568", 1, save)
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.ok(limitReached(results.find((result) => result.status === "rejected").reason));
  assert.equal(persisted, 1);
  await quota.send(`00${quota.rows()[0].number}`, 1, save);
  assert.equal(persisted, 2);
  assert.equal(quota.rows().length, 1);
});

test("a repeated number shares a slot across concurrent attempts and accounts are independent", async () => {
  const quota = setup(1);
  await Promise.all([quota.send("+92 300 1234567"), quota.send("923001234567")]);
  await quota.send("923001234567", 2);
  assert.deepEqual(quota.rows().map(({ userId, slot }) => [userId, slot]), [[1, 1], [2, 1]]);
});

test("limit changes, rollover, and cleanup preserve active slots", async () => {
  const quota = setup(2);
  await quota.send("923001234567");
  await quota.send("923001234568");
  quota.setLimit(1);
  await quota.send("923001234568");
  assert.equal((await quota.getUsage(1)).remaining, 0);
  await assert.rejects(quota.send("923001234569"), limitReached);
  quota.setLimit(3);
  await quota.send("923001234569");
  quota.setMonth("2027-01-01");
  assert.equal((await quota.getUsage(1)).used, 0);
  await quota.send("923001234567");
  await quota.deleteExpired();
  assert.deepEqual(quota.rows(), [{ userId: 1, monthStart: "2027-01-01", number: "923001234567", slot: 1 }]);
});

test("an invalid number or failed durable write leaves the slot available", async () => {
  const quota = setup(1);
  await assert.rejects(quota.send("123abc45678"), { statusCode: 400 });
  await assert.rejects(quota.send("923001234567", 1, async () => { throw new Error("Storage failed"); }), /Storage failed/);
  assert.equal(quota.rows().length, 0);
  await quota.send("923001234568");
  assert.equal(quota.rows()[0].slot, 1);
});

test("the quota calendar switches months at midnight in Pakistan", () => {
  assert.equal(getQuotaMonth(new Date("2026-12-31T18:59:59.999Z")), "2026-12-01");
  assert.equal(getQuotaMonth(new Date("2026-12-31T19:00:00.000Z")), "2027-01-01");
});

test("repeat prechecks use one indexed lookup and their authorization expires at rollover", async () => {
  const quota = setup(1);
  await quota.send("923001234567");
  const before = quota.queries.length;
  const recipient = await quota.prepareRecipient(1, "+92 300 1234567");
  await quota.persistAuthorizedSend({ userId: 1, ...recipient, save: async () => {} });
  const queries = quota.queries.slice(before);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /recipient_number = \?/);
  await assert.rejects(quota.prepareRecipient(1, "923001234568"), limitReached);
  quota.setMonth("2027-01-01");
  await quota.send("923001234568");
  await assert.rejects(quota.persistAuthorizedSend({ userId: 1, ...recipient, save: async () => {} }), limitReached);
});

test("bulk suggestions count distinct new numbers without consuming slots", async () => {
  const quota = setup(2);
  await quota.send("923001234567");
  const preview = await quota.previewBulk(1, ["923001234567", "923001234568", "923001234568", "923001234569"]);
  assert.equal(preview.exceedsBy, 1);
  assert.equal(preview.remaining, 1);
  assert.equal(quota.rows().length, 1);
});
