const { query } = require("../config/database");
const { DEFAULT_MONTHLY_RECIPIENT_LIMIT, getQuotaMonth } = require("../utils/recipientQuota");

async function createUser({ name, email, password, role = "user", messageExpiryDate = null, monthlyRecipientLimit }) {
  const hasMessagingAccess = messageExpiryDate && new Date(messageExpiryDate) >= new Date();
  const limit = monthlyRecipientLimit ?? (hasMessagingAccess ? DEFAULT_MONTHLY_RECIPIENT_LIMIT : null);
  const result = await query(
    `INSERT INTO users (name, email, password, role, message_expiry_date, monthly_recipient_limit)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [name, email, password, role, messageExpiryDate, limit]
  );

  return { id: result.insertId, name, email, role, messageExpiryDate, monthlyRecipientLimit: limit };
}

async function findByEmail(email) {
  const rows = await query("SELECT * FROM users WHERE email = ? LIMIT 1", [email]);
  return rows[0] || null;
}

async function findById(id) {
  const rows = await query("SELECT * FROM users WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

async function countAdmins() {
  const rows = await query("SELECT COUNT(*) AS total FROM users WHERE role = 'admin'");
  return Number(rows[0]?.total || 0);
}

async function listUsers() {
  return query(
    `SELECT
       u.id,
       u.name,
       u.email,
       u.role,
       u.message_expiry_date AS messageExpiryDate,
       u.monthly_recipient_limit AS monthlyRecipientLimit,
       COALESCE((SELECT r.slot_number FROM monthly_recipients r
         WHERE r.user_id = u.id AND r.month_start = ?
         ORDER BY r.slot_number DESC LIMIT 1), 0) AS monthlyRecipientsUsed,
       u.created_at AS createdAt,
       COUNT(m.id) AS totalMessages
     FROM users u
     LEFT JOIN messages m ON m.user_id = u.id
     GROUP BY u.id, u.name, u.email, u.role, u.message_expiry_date, u.monthly_recipient_limit, u.created_at
     ORDER BY u.created_at DESC`,
    [getQuotaMonth()]
  );
}

async function deleteUser(id) {
  const result = await query("DELETE FROM users WHERE id = ?", [id]);
  return result.affectedRows > 0;
}

async function updateUser(id, updates) {
  const fields = [];
  const values = [];

  if (updates.name !== undefined) {
    fields.push("name = ?");
    values.push(updates.name);
  }

  if (updates.email !== undefined) {
    fields.push("email = ?");
    values.push(updates.email);
  }

  if (updates.password !== undefined) {
    fields.push("password = ?");
    values.push(updates.password);
  }

  if (updates.role !== undefined) {
    fields.push("role = ?");
    values.push(updates.role);
  }

  if (updates.monthlyRecipientLimit !== undefined) {
    fields.push("monthly_recipient_limit = ?");
    values.push(updates.monthlyRecipientLimit);
  } else if (updates.messageExpiryDate && new Date(updates.messageExpiryDate) >= new Date()) {
    fields.push(`monthly_recipient_limit = CASE
      WHEN message_expiry_date IS NULL OR message_expiry_date < ?
      THEN COALESCE(monthly_recipient_limit, ?) ELSE monthly_recipient_limit END`);
    values.push(new Date(), DEFAULT_MONTHLY_RECIPIENT_LIMIT);
  }

  if (updates.messageExpiryDate !== undefined) {
    fields.push("message_expiry_date = ?");
    values.push(updates.messageExpiryDate);
  }

  if (!fields.length) {
    return findById(id);
  }

  values.push(id);
  await query(`UPDATE users SET ${fields.join(", ")} WHERE id = ?`, values);
  return findById(id);
}

module.exports = {
  createUser,
  findByEmail,
  findById,
  countAdmins,
  listUsers,
  deleteUser,
  updateUser
};
