-- ONDC plugin: how much the network uses each part of the website, per hour. Safe to re-run.

CREATE TABLE IF NOT EXISTS `ondcp_switch_usage` (
  `hour`         CHAR(13)        NOT NULL,              -- 2026-11-25T11 (UTC)
  `op`           VARCHAR(32)     NOT NULL,              -- switch operation
  `part`         VARCHAR(32)     NOT NULL DEFAULT '',   -- website part; '' is the operation itself
  `runs`         BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `rows_read`    BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `rows_written` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (`hour`, `op`, `part`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
