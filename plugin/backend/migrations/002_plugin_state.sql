-- ONDC plugin: installer state (setup finished / skipped, schema fixes applied).
-- Key/value so later installer versions can add keys without another migration. Safe to re-run.

CREATE TABLE IF NOT EXISTS `ondc_plugin_state` (
  `state_key`  VARCHAR(64)  NOT NULL,
  `value`      LONGTEXT     NULL,
  `updated_at` TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`state_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
