-- ONDC plugin: multi-vendor sites. Which sellers are offered on ONDC, and which one an order is from. Safe to re-run.

CREATE TABLE IF NOT EXISTS `ondc_plugin_providers` (
  `provider_key` VARCHAR(191) NOT NULL,
  `is_active`    TINYINT(1)   NOT NULL DEFAULT 0,
  `updated_at`   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`provider_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @sql := IF((SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ondc_orders'
                  AND COLUMN_NAME = 'provider_id') = 0,
            'ALTER TABLE `ondc_orders` ADD COLUMN `provider_id` VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
