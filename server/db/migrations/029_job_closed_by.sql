-- Undo of a delete / archive brings a task's scheduled jobs back: a job that
-- the task's closing turned off says so, so that opening the task again turns on exactly those jobs and never one the member turned off.
-- closed_by: NULL (on, or turned off by the member or the scheduler), 'archive' (the task was archived or finished), 'trash' (the task
-- went to the trash; the job is deleted when the task is deleted for good: the jobs.todo foreign key).
ALTER TABLE jobs ADD COLUMN closed_by TEXT;
