-- ONDC plugin: what the mapping connector keeps for itself, so a site connected through
-- ondc.mapping.json never needs a column added to its own tables. Safe to re-run.

-- Per-product ONDC switch, domain and attribute overrides (the native layout keeps these on products).
CREATE TABLE IF NOT EXISTS `ondcp_product_settings` (
  `product_key`   VARCHAR(191) NOT NULL,
  `ondc_enabled`  TINYINT(1)   NULL,
  `ondc_domain`   VARCHAR(32)  NULL,
  `ondc_metadata` LONGTEXT     NULL,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`product_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ONDC order -> the site's order, plus the stock it took, so a retry finds the order and a
-- cancel puts back exactly that stock once.
CREATE TABLE IF NOT EXISTS `ondcp_order_links` (
  `channel_order_id` VARCHAR(191) NOT NULL,
  `local_order_id`   BIGINT UNSIGNED NOT NULL,
  `order_number`     VARCHAR(64)  NULL,
  `stock_moves`      LONGTEXT     NULL,
  `restocked_at`     DATETIME     NULL,
  `created_at`       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`channel_order_id`),
  KEY `idx_ool_local` (`local_order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
