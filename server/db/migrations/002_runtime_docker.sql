-- P2 (docs/design/portable-runtime.md): the ECS/Fargate runtime is gone. Drop its rows: remembered task ARNs and the
-- {access_point, task_def} provisioned marker; the docker backend re-provisions (home volume) on the next start.
DELETE FROM user_kv WHERE key = '_mam_sandbox_task';
DELETE FROM user_kv WHERE key = '_mam_sandbox_provisioned' AND value LIKE '%task_def%';
