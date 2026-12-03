ALTER TABLE `import_job` ADD `dataset_result` text;--> statement-breakpoint
UPDATE `import_job`
SET `status` = 'failed', `error` = 'Superseded before active-import constraint'
WHERE `status` IN ('pending', 'running')
  AND `id` NOT IN (
    SELECT `id` FROM (
      SELECT `id`,
             row_number() OVER (
               PARTITION BY `tree_id`
               ORDER BY coalesce(`updated_at`, `created_at`, 0) DESC, `rowid` DESC
             ) AS `is_newest`
      FROM `import_job`
      WHERE `status` IN ('pending', 'running')
    )
    WHERE `is_newest` = 1
  );--> statement-breakpoint
CREATE UNIQUE INDEX `idx_import_job_tree_active` ON `import_job` (`tree_id`) WHERE status in ('pending', 'running');
