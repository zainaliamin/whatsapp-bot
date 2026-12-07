CREATE TABLE IF NOT EXISTS monthly_recipients (
  user_id BIGINT NOT NULL,
  month_start DATE NOT NULL,
  recipient_number VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  slot_number SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, month_start, slot_number),
  UNIQUE KEY uniq_monthly_recipient_number (user_id, month_start, recipient_number),
  INDEX idx_monthly_recipients_month (month_start),
  CONSTRAINT fk_monthly_recipients_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

ALTER TABLE users ADD COLUMN monthly_recipient_limit SMALLINT UNSIGNED NULL;
