CREATE TABLE `activity_log` (
  `id` text PRIMARY KEY NOT NULL,
  `account_id` text NOT NULL,
  `machine_id` text,
  `action` text NOT NULL,
  `summary` text NOT NULL,
  `status` text NOT NULL,
  `created_at` integer NOT NULL
);
CREATE INDEX `activity_log_account_created` ON `activity_log` (`account_id`, `created_at` DESC);
CREATE INDEX `activity_log_account_machine` ON `activity_log` (`account_id`, `machine_id`, `created_at` DESC);
