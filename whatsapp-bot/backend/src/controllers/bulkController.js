const { query } = require("../config/database");
const { asyncHandler } = require("../utils/asyncHandler");
const { sendSuccess } = require("../utils/response");
const { ApiError } = require("../utils/ApiError");
const { normalizeRecipientNumber } = require("../utils/recipientQuota");
const recipientQuota = require("../services/recipientQuotaService");

const enqueue = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { messages } = req.body; // Array of { recipientNumber, messageText, mediaUrl, caption }

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    throw new ApiError(400, "Messages array is required");
  }

  const normalized = messages.map((message, index) => {
    if (!message?.recipientNumber) {
      throw new ApiError(400, `Message at index ${index} is missing recipientNumber`);
    }
    if (!message.messageText && !message.mediaUrl) {
      throw new ApiError(400, `Message at index ${index} must have messageText or mediaUrl`);
    }
    try {
      return { ...message, recipientNumber: normalizeRecipientNumber(message.recipientNumber) };
    } catch (error) {
      throw new ApiError(400, `Invalid recipient number in message ${index + 1}. Include the country code.`, error.details);
    }
  });
  const quotaPreview = await recipientQuota.previewBulk(userId, normalized.map((message) => message.recipientNumber));

  // Insert messages into queue
  const values = normalized.map(msg => [
    userId,
    msg.recipientNumber,
    msg.messageText || null,
    msg.mediaUrl || null,
    msg.caption || null,
    'PENDING'
  ]);

  // Insert messages into queue in chunks to avoid MySQL placeholder limits (max 65,535)
  const chunkSize = 1000;
  for (let i = 0; i < values.length; i += chunkSize) {
    const chunk = values.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
    const flatValues = chunk.flat();

    await query(`
      INSERT INTO bulk_message_queue (user_id, recipient_number, message_text, media_url, caption, status)
      VALUES ${placeholders}
    `, flatValues);
  }

  // Set user queue status to ACTIVE and reset next_send_time so it starts immediately
  await query(`
    INSERT INTO bulk_queue_status (user_id, status, next_send_time)
    VALUES (?, 'ACTIVE', NOW())
    ON DUPLICATE KEY UPDATE status = 'ACTIVE', next_send_time = NOW()
  `, [userId]);

  return sendSuccess(res, "Messages added to queue", { count: values.length, quotaPreview }, 201);
});

const getStats = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const statsQuery = await query(`
    SELECT status, COUNT(*) as count 
    FROM bulk_message_queue 
    WHERE user_id = ? 
    GROUP BY status
  `, [userId]);

  const stats = {
    PENDING: 0,
    SENDING: 0,
    SENT: 0,
    FAILED: 0
  };

  statsQuery.forEach(row => {
    if (stats[row.status] !== undefined) {
      stats[row.status] = row.count;
    }
  });

  const statusQuery = await query(`
    SELECT status, next_send_time, send_interval_min_minutes, send_interval_max_minutes
    FROM bulk_queue_status 
    WHERE user_id = ?
  `, [userId]);

  const queueStatus = statusQuery.length > 0 ? statusQuery[0].status : 'PAUSED';
  const nextSendTime = statusQuery.length > 0 ? statusQuery[0].next_send_time : null;
  const sendIntervalMinMinutes = statusQuery.length > 0
    ? Number(statusQuery[0].send_interval_min_minutes || 2)
    : 2;
  const sendIntervalMaxMinutes = statusQuery.length > 0
    ? Number(statusQuery[0].send_interval_max_minutes || 5)
    : 5;

  return sendSuccess(res, "Bulk stats fetched", {
    queueStatus,
    nextSendTime,
    sendIntervalMinMinutes,
    sendIntervalMaxMinutes,
    recipientQuota: await recipientQuota.getUsage(userId),
    ...stats
  });
});

const getMessagesByStatus = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const status = String(req.query.status || "").toUpperCase();
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 200)
    : 100;

  if (!["PENDING", "SENDING", "SENT", "FAILED"].includes(status)) {
    throw new ApiError(400, "A valid message status is required");
  }

  const messages = await query(`
    SELECT id, recipient_number, message_text, media_url, caption, status,
           error_message, created_at, updated_at
    FROM bulk_message_queue
    WHERE user_id = ? AND status = ?
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}
  `, [userId, status]);

  return sendSuccess(res, "Bulk messages fetched", { status, messages, limit });
});

const setStatus = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { status } = req.body; // 'ACTIVE' or 'PAUSED'

  if (status !== 'ACTIVE' && status !== 'PAUSED') {
    throw new ApiError(400, "Invalid status");
  }

  await query(`
    INSERT INTO bulk_queue_status (user_id, status)
    VALUES (?, ?)
    ON DUPLICATE KEY UPDATE status = ?
  `, [userId, status, status]);

  return sendSuccess(res, `Queue status set to ${status}`);
});

const clearPending = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const result = await query(`
    DELETE FROM bulk_message_queue 
    WHERE user_id = ? AND status = 'PENDING'
  `, [userId]);

  // Pause queue as well
  await query(`
    UPDATE bulk_queue_status SET status = 'PAUSED' WHERE user_id = ?
  `, [userId]);

  return sendSuccess(res, "Pending queue cleared", { deletedCount: result.affectedRows });
});

const setSendInterval = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const intervalMin = Number(req.body?.intervalMin);
  const intervalMax = Number(req.body?.intervalMax);

  if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 1440) {
    throw new ApiError(400, "intervalMin must be a whole number between 1 and 1440 minutes");
  }
  if (!Number.isInteger(intervalMax) || intervalMax < intervalMin || intervalMax > 1440) {
    throw new ApiError(400, "intervalMax must be a whole number between intervalMin and 1440 minutes");
  }

  await query(`
    INSERT INTO bulk_queue_status (user_id, status, send_interval_min_minutes, send_interval_max_minutes)
    VALUES (?, 'PAUSED', ?, ?)
    ON DUPLICATE KEY UPDATE send_interval_min_minutes = ?, send_interval_max_minutes = ?
  `, [userId, intervalMin, intervalMax, intervalMin, intervalMax]);

  return sendSuccess(res, "Bulk send interval updated", { intervalMin, intervalMax });
});

const requeueFailed = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const result = await query(`
    UPDATE bulk_message_queue
    SET status = 'PENDING', error_message = NULL
    WHERE user_id = ? AND status = 'FAILED'
  `, [userId]);

  if (result.affectedRows > 0) {
    // Resume immediately so the worker can process the requeued messages.
    await query(`
      INSERT INTO bulk_queue_status (user_id, status, next_send_time)
      VALUES (?, 'ACTIVE', NOW())
      ON DUPLICATE KEY UPDATE status = 'ACTIVE', next_send_time = NOW()
    `, [userId]);
  }

  return sendSuccess(res, "Failed messages requeued", { count: result.affectedRows });
});

module.exports = {
  enqueue,
  getStats,
  getMessagesByStatus,
  setStatus,
  clearPending,
  setSendInterval,
  requeueFailed
};
