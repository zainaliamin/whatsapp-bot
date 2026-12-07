const { ApiError } = require("./ApiError");

const DEFAULT_MONTHLY_RECIPIENT_LIMIT = 500;
const MAX_MONTHLY_RECIPIENT_LIMIT = 2000;
const RECIPIENT_LIMIT_REACHED = "RECIPIENT_LIMIT_REACHED";
const RECIPIENT_LIMIT_MESSAGE = "Your monthly recipient limit has been reached.";
const quotaCalendar = new Intl.DateTimeFormat("en", {
  timeZone: "Asia/Karachi",
  year: "numeric",
  month: "2-digit"
});

function getQuotaMonth(date = new Date()) {
  const parts = quotaCalendar.formatToParts(date);
  const year = parts.find((part) => part.type === "year").value;
  const month = parts.find((part) => part.type === "month").value;
  return `${year}-${month}-01`;
}

function normalizeRecipientNumber(value) {
  const phone = String(value ?? "").trim();
  const digits = phone.replace(/[^0-9]/g, "");
  const number = phone.startsWith("+") ? digits : digits.replace(/^00/, "");
  if (!/^\+?[0-9 .()-]+$/.test(phone) || !/^[1-9][0-9]{7,19}$/.test(number)) {
    throw new ApiError(400, "Enter a valid recipient phone number with its country code.", {
      code: "INVALID_RECIPIENT_NUMBER"
    });
  }
  return number;
}

function recipientLimitError(quota) {
  return new ApiError(403, RECIPIENT_LIMIT_MESSAGE, { code: RECIPIENT_LIMIT_REACHED, ...quota });
}

module.exports = {
  DEFAULT_MONTHLY_RECIPIENT_LIMIT,
  MAX_MONTHLY_RECIPIENT_LIMIT,
  RECIPIENT_LIMIT_REACHED,
  RECIPIENT_LIMIT_MESSAGE,
  getQuotaMonth,
  normalizeRecipientNumber,
  recipientLimitError
};
