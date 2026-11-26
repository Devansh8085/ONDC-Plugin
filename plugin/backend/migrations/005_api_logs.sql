-- ONDC plugin: what the transaction log shows beside each message. Safe to re-run.

SET @sql := IF((SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ondcp_messages'
                  AND COLUMN_NAME = 'response_ms') = 0,
            'ALTER TABLE `ondcp_messages` ADD COLUMN `response_ms` INT NULL, ADD COLUMN `provider_id` VARCHAR(64) NULL, ADD COLUMN `error_code` VARCHAR(32) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- messages logged before these columns existed
UPDATE `ondcp_messages` SET `provider_id` = LEFT(JSON_UNQUOTE(JSON_EXTRACT(`payload`, '$.message.order.provider.id')), 64)
 WHERE `provider_id` IS NULL AND JSON_EXTRACT(`payload`, '$.message.order.provider.id') IS NOT NULL;
UPDATE `ondcp_messages` SET `error_code` = LEFT(JSON_UNQUOTE(JSON_EXTRACT(`payload`, '$.error.code')), 32)
 WHERE `error_code` IS NULL AND `direction` = 'BPP' AND JSON_EXTRACT(`payload`, '$.error.code') IS NOT NULL;
UPDATE `ondcp_messages` m JOIN `ondcp_transactions` t ON t.`transaction_id` = m.`transaction_id` AND t.`message_id` = m.`message_id` AND t.`action` = m.`action`
   SET m.`response_ack` = 'NACK', m.`error_code` = LEFT(t.`error_code`, 32), m.`response_error` = t.`error_message`
 WHERE m.`direction` = 'BAP' AND m.`response_ack` IS NULL AND t.`status` = 'NACK';
