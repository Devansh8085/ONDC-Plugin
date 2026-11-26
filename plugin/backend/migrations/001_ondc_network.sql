-- ============================================================================
-- Migration: ONDC seller node (Beckn 1.2.5 retail + IGM 2.0.0 + RSF)
-- Date: 2026-10-22
--
-- Ported from the the earlier ONDC node ONDC node. Adds:
--   • ondcp_transactions        one row per transaction_id (what we answered)
--   • ondcp_messages            every inbound request and outbound callback payload
--   • ondcp_bap_controls        per-buyer-app governance (block / terms accepted)
--   • ondcp_orders              ONDC order + agreed terms, linked to `orders`
--   • ondcp_issues / _actions   IGM complaints and their action history
--   • ondcp_ratings             /rating feedback
--   • ondcp_settlements         RSF settlement + /recon agreement
--   • ondcp_catalog_rejections  items the network refused, with the reason
--
-- Timestamps inside ONDC tables are ISO-8601 UTC strings (VARCHAR(40)), exactly as
-- they travel on the wire. Amounts are in paise (INT).
-- Guarded through INFORMATION_SCHEMA — valid on MySQL 8 and MariaDB, safe to re-run.
-- The legacy ondc_providers / ondc_network_logs / ondc_bap_registry tables are left
-- untouched; nothing reads them any more.
-- ============================================================================

-- The website's own tables are never changed here. Which products are on ONDC, and their ONDC details,
-- are kept in ondcp_product_settings (003).

CREATE TABLE IF NOT EXISTS `ondcp_transactions` (
    `transaction_id` VARCHAR(128) NOT NULL PRIMARY KEY,
    `message_id` VARCHAR(128) NULL,
    `bap_id` VARCHAR(128) NULL,
    `bap_uri` VARCHAR(255) NULL,
    `domain` VARCHAR(32) NOT NULL DEFAULT 'ONDC:RET12',
    `city` VARCHAR(32) NULL,
    `action` VARCHAR(32) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'ACK',          -- ACK / NACK: what we answered
    `error_code` VARCHAR(16) NULL,
    `error_message` VARCHAR(500) NULL,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    `updated_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_otx_bap` (`bap_id`),
    INDEX `idx_otx_domain` (`domain`),
    INDEX `idx_otx_action` (`action`),
    INDEX `idx_otx_status` (`status`),
    INDEX `idx_otx_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_messages` (
    `id` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    `transaction_id` VARCHAR(128) NOT NULL,
    `message_id` VARCHAR(128) NULL,
    `action` VARCHAR(32) NOT NULL,
    `direction` VARCHAR(8) NOT NULL DEFAULT 'BAP',       -- BAP = received, BPP = sent by us
    `http_status` INT NULL,
    `response_ack` VARCHAR(16) NULL,                     -- the buyer app's ACK/NACK to our callback
    `response_error` VARCHAR(500) NULL,
    `payload` JSON NULL,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_omsg_tx` (`transaction_id`),
    INDEX `idx_omsg_msg` (`message_id`),
    INDEX `idx_omsg_action` (`action`),
    INDEX `idx_omsg_dir` (`direction`),
    INDEX `idx_omsg_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_bap_controls` (
    `bap_id` VARCHAR(128) NOT NULL PRIMARY KEY,
    `bap_uri` VARCHAR(255) NULL,
    `is_blocked` TINYINT(1) NOT NULL DEFAULT 0,
    `reason` VARCHAR(255) NULL,
    `terms_accepted` TINYINT(1) NOT NULL DEFAULT 0,
    `first_seen_at` VARCHAR(40) NOT NULL DEFAULT '',
    `last_seen_at` VARCHAR(40) NOT NULL DEFAULT '',
    `updated_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_obap_blocked` (`is_blocked`),
    INDEX `idx_obap_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_orders` (
    `order_id` VARCHAR(128) NOT NULL PRIMARY KEY,        -- the id we put on the network
    `transaction_id` VARCHAR(128) NOT NULL,
    `local_order_id` BIGINT UNSIGNED NULL,               -- orders.id
    `bap_id` VARCHAR(128) NULL,
    `state` VARCHAR(32) NOT NULL DEFAULT 'Created',
    `fulfillment_state` VARCHAR(48) NULL,
    `total_paise` INT NOT NULL DEFAULT 0,
    `currency` VARCHAR(8) NOT NULL DEFAULT 'INR',
    `payment_status` VARCHAR(32) NULL,
    `buyer_name` VARCHAR(160) NULL,
    `buyer_phone` VARCHAR(32) NULL,
    `buyer_email` VARCHAR(255) NULL,
    `shipping_address` JSON NULL,
    `items` JSON NULL,
    `quote` JSON NULL,                                   -- AGREED terms snapshotted at /confirm
    `payment` JSON NULL,
    `billing` JSON NULL,
    `fulfillment_id` VARCHAR(64) NULL,
    `cancellation_reason_id` VARCHAR(16) NULL,
    `cancellation_reason` VARCHAR(255) NULL,
    `bap_uri` VARCHAR(255) NULL,                         -- where unsolicited callbacks go
    `context` JSON NULL,                                 -- original context for unsolicited callbacks
    `pushed_state` VARCHAR(48) NULL,                     -- last fulfilment state told to the buyer
    `delivered_at` VARCHAR(40) NULL,
    `picked_up_at` VARCHAR(40) NULL,
    `amendments` JSON NULL,                              -- returns / part-cancels already told
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    `updated_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_oord_tx` (`transaction_id`),
    INDEX `idx_oord_local` (`local_order_id`),
    INDEX `idx_oord_bap` (`bap_id`),
    INDEX `idx_oord_state` (`state`),
    INDEX `idx_oord_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_issues` (
    `issue_id` VARCHAR(128) NOT NULL PRIMARY KEY,
    `transaction_id` VARCHAR(128) NULL,
    `order_id` VARCHAR(128) NULL,
    `bap_id` VARCHAR(128) NULL,
    `category` VARCHAR(64) NULL,
    `sub_category` VARCHAR(64) NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'OPEN',
    `level` VARCHAR(16) NOT NULL DEFAULT 'ISSUE',        -- ISSUE | GRIEVANCE | DISPUTE
    `short_desc` VARCHAR(500) NULL,
    `long_desc` TEXT NULL,
    `complainant_name` VARCHAR(160) NULL,
    `complainant_phone` VARCHAR(32) NULL,
    `complainant_email` VARCHAR(255) NULL,
    `complainant_id` VARCHAR(64) NULL,
    `source_id` VARCHAR(64) NULL,
    `issue_images` JSON NULL,
    `item_ids` JSON NULL,
    `refs` JSON NULL,
    `actors` JSON NULL,
    `descriptor` JSON NULL,
    `resolution` TEXT NULL,
    `resolution_action` VARCHAR(48) NULL,
    `resolutions` JSON NULL,
    `accepted_resolution_id` VARCHAR(64) NULL,
    `refund_amount_paise` INT NULL,
    `last_action_id` VARCHAR(64) NULL,
    `expected_response_at` VARCHAR(40) NULL,
    `expected_resolution_at` VARCHAR(40) NULL,
    `closed_at` VARCHAR(40) NULL,
    `bap_uri` VARCHAR(255) NULL,
    `context` JSON NULL,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    `updated_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_oiss_tx` (`transaction_id`),
    INDEX `idx_oiss_order` (`order_id`),
    INDEX `idx_oiss_status` (`status`),
    INDEX `idx_oiss_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_issue_actions` (
    `id` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    `issue_id` VARCHAR(128) NOT NULL,
    `actor` VARCHAR(16) NOT NULL DEFAULT 'SELLER',       -- BUYER | SELLER
    `action` VARCHAR(48) NOT NULL,
    `action_id` VARCHAR(64) NULL,
    `ref_id` VARCHAR(64) NULL,
    `ref_type` VARCHAR(32) NULL,
    `name` VARCHAR(64) NULL,
    `action_by` VARCHAR(64) NULL,
    `actor_name` VARCHAR(160) NULL,
    `short_desc` VARCHAR(500) NULL,
    `updated_by` JSON NULL,
    `images` JSON NULL,
    `media` JSON NULL,
    `tags` JSON NULL,
    `cascaded_level` INT NOT NULL DEFAULT 1,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_oia_issue` (`issue_id`),
    INDEX `idx_oia_action_id` (`action_id`),
    INDEX `idx_oia_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_ratings` (
    `id` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    `rating_category` VARCHAR(32) NOT NULL,              -- Order | Fulfillment | Provider | Item | Agent
    `subject_id` VARCHAR(128) NOT NULL,
    `value` VARCHAR(8) NULL,
    `feedback` TEXT NULL,
    `transaction_id` VARCHAR(128) NULL,
    `bap_id` VARCHAR(128) NULL,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    `updated_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_orat_cat` (`rating_category`),
    INDEX `idx_orat_subject` (`subject_id`),
    INDEX `idx_orat_tx` (`transaction_id`),
    INDEX `idx_orat_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_settlements` (
    `id` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    `order_id` VARCHAR(128) NOT NULL,
    `transaction_id` VARCHAR(128) NULL,
    `amount_paise` INT NOT NULL DEFAULT 0,
    `currency` VARCHAR(8) NOT NULL DEFAULT 'INR',
    `status` VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    `settlement_reference` VARCHAR(128) NULL,
    `settled_at` VARCHAR(40) NULL,
    `counterparty_id` VARCHAR(128) NULL,
    `claimed_paise` INT NULL,
    `recon_accord` TINYINT(1) NULL,
    `recon_note` VARCHAR(500) NULL,
    `recon_at` VARCHAR(40) NULL,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_oset_order` (`order_id`),
    INDEX `idx_oset_status` (`status`),
    INDEX `idx_oset_cp` (`counterparty_id`),
    INDEX `idx_oset_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ondcp_catalog_rejections` (
    `id` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    `product_id` VARCHAR(191) NULL,
    `item_id` VARCHAR(128) NULL,
    `bap_id` VARCHAR(128) NULL,
    `reason` TEXT NOT NULL,
    `resolved` TINYINT(1) NOT NULL DEFAULT 0,
    `created_at` VARCHAR(40) NOT NULL DEFAULT '',
    INDEX `idx_orej_product` (`product_id`),
    INDEX `idx_orej_resolved` (`resolved`),
    INDEX `idx_orej_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SELECT 'ONDC migration complete.' AS migration_status;
