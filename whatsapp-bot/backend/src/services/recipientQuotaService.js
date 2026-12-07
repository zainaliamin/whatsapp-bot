const { query, withTransaction } = require("../config/database");
const { ApiError } = require("../utils/ApiError");
const { getQuotaMonth, normalizeRecipientNumber, recipientLimitError } = require("../utils/recipientQuota");

const HIGHEST_MONTHLY_SLOT = `
  SELECT r.slot_number FROM monthly_recipients r
  WHERE r.user_id = u.id AND r.month_start = ?
  ORDER BY r.slot_number DESC LIMIT 1`;

function createRecipientQuotaService({ execute, transact, currentMonth = getQuotaMonth }) {
  async function getUsage(userId, monthStart = currentMonth()) {
    const [row] = await execute(
      `SELECT u.monthly_recipient_limit AS quota_limit, (${HIGHEST_MONTHLY_SLOT}) AS used
       FROM users u WHERE u.id = ?`,
      [monthStart, userId]
    );
    if (!row) throw new ApiError(404, "User not found");
    const limit = row.quota_limit === null ? null : Number(row.quota_limit);
    const used = Number(row.used || 0);
    return { monthStart, limit, used, remaining: limit === null ? null : Math.max(limit - used, 0) };
  }

  async function findRecipient(run, userId, monthStart, number) {
    const [row] = await run(
      `SELECT slot_number FROM monthly_recipients
       WHERE user_id = ? AND month_start = ? AND recipient_number = ?`,
      [userId, monthStart, number]
    );
    return row;
  }

  async function prepareRecipient(userId, input) {
    const recipientNumber = normalizeRecipientNumber(input);
    const monthStart = currentMonth();
    if (await findRecipient(execute, userId, monthStart, recipientNumber)) {
      return { recipientNumber, knownMonth: monthStart };
    }

    const usage = await getUsage(userId, monthStart);
    if (usage.remaining === 0) {
      // Another send to this number may have just claimed the last slot.
      if (await findRecipient(execute, userId, monthStart, recipientNumber)) {
        return { recipientNumber, knownMonth: monthStart };
      }
      if (monthStart === currentMonth()) throw recipientLimitError(usage);
    }
    return { recipientNumber, knownMonth: null };
  }

  async function persistAuthorizedSend({ userId, recipientNumber, knownMonth, save }) {
    const number = normalizeRecipientNumber(recipientNumber);
    const monthStart = currentMonth();
    const known = knownMonth === monthStart ||
      (knownMonth === undefined && await findRecipient(execute, userId, monthStart, number));
    if (known && monthStart === currentMonth()) return save();

    return transact(async (run) => {
      const [account] = await run("SELECT monthly_recipient_limit FROM users WHERE id = ? FOR UPDATE", [userId]);
      if (!account) throw new ApiError(404, "User not found");
      const dispatchMonth = currentMonth();
      if (account.monthly_recipient_limit === null || await findRecipient(run, userId, dispatchMonth, number)) {
        return save(run);
      }

      const [latest] = await run(
        `SELECT slot_number FROM monthly_recipients
         WHERE user_id = ? AND month_start = ? ORDER BY slot_number DESC LIMIT 1`,
        [userId, dispatchMonth]
      );
      const used = Number(latest?.slot_number || 0);
      const limit = Number(account.monthly_recipient_limit);
      if (used >= limit) throw recipientLimitError({ monthStart: dispatchMonth, limit, used, remaining: 0 });
      await run(
        `INSERT INTO monthly_recipients (user_id, month_start, recipient_number, slot_number)
         VALUES (?, ?, ?, ?)`,
        [userId, dispatchMonth, number, used + 1]
      );
      return save(run);
    });
  }

  async function previewBulk(userId, numbers) {
    const usage = await getUsage(userId);
    if (usage.limit === null) return null;
    const uniqueNumbers = [...new Set(numbers)];
    let known = 0;
    for (let offset = 0; offset < uniqueNumbers.length; offset += 1000) {
      const chunk = uniqueNumbers.slice(offset, offset + 1000);
      const [row] = await execute(
        `SELECT COUNT(*) AS total FROM monthly_recipients
         WHERE user_id = ? AND month_start = ? AND recipient_number IN (${chunk.map(() => "?").join(", ")})`,
        [userId, usage.monthStart, ...chunk]
      );
      known += Number(row.total);
    }
    const exceedsBy = Math.max(uniqueNumbers.length - known - usage.remaining, 0);
    return { ...usage, exceedsBy };
  }

  async function assertReady() {
    try {
      await execute(`SELECT u.monthly_recipient_limit, r.month_start, r.recipient_number, r.slot_number
        FROM users u LEFT JOIN monthly_recipients r ON r.user_id = u.id LIMIT 0`);
    } catch (error) {
      if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error.code)) {
        throw new Error("Apply database/migrations/20261207_add_monthly_recipient_quota.sql before starting the backend.", { cause: error });
      }
      throw error;
    }
  }

  async function deleteExpired() {
    const monthStart = currentMonth();
    for (let batch = 0; batch < 10; batch += 1) {
      const result = await execute(
        "DELETE FROM monthly_recipients WHERE month_start < ? ORDER BY month_start LIMIT 1000",
        [monthStart]
      );
      if (result.affectedRows < 1000) break;
    }
  }

  return { getUsage, prepareRecipient, persistAuthorizedSend, previewBulk, assertReady, deleteExpired };
}

module.exports = {
  ...createRecipientQuotaService({ execute: query, transact: withTransaction }),
  createRecipientQuotaService
};
