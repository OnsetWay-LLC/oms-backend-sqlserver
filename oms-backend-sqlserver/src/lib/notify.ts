import { pool, mssql } from "../../lib/db/index";

type NotifType =
  | "task_created" | "task_assigned" | "status_changed" | "comment_added"
  | "moved_to_testing" | "returned_to_dev" | "task_approved" | "kanban_action"
  | "bug_reported" | "sprint_started" | "sprint_completed" | "sprint_ending"
  | "added_to_project" | "deadline_approaching" | "overdue";

interface NotifyOptions {
  type: NotifType;
  title: string;
  message: string;
  entityId?: number;
  entityType?: "story" | "task" | "bug" | "sprint" | "project";
  recipientIds?: number[];
  notifyManagers?: boolean;
  excludeUserId?: number;
}

export async function notify(opts: NotifyOptions) {
  try {
    const {
      type, title, message, entityId, entityType,
      recipientIds = [], notifyManagers = false, excludeUserId,
    } = opts;

    const targets = new Set<number>(recipientIds);

    if (notifyManagers) {
      const result = await pool.request().query(
        `SELECT id FROM users WHERE job_position IN ('admin', 'product_owner')`
      );
      result.recordset.forEach((m: any) => targets.add(m.id));
    }

    if (excludeUserId) targets.delete(excludeUserId);
    if (targets.size === 0) return;

    for (const recipientId of targets) {
      await pool.request()
        .input("recipientId", mssql.Int, recipientId)
        .input("type", mssql.NVarChar, type)
        .input("title", mssql.NVarChar, title)
        .input("message", mssql.NVarChar, message)
        .input("entityId", mssql.Int, entityId ?? null)
        .input("entityType", mssql.NVarChar, entityType ?? null)
        .query(`INSERT INTO notifications (recipient_id, type, title, message, entity_id, entity_type, is_read)
                VALUES (@recipientId, @type, @title, @message, @entityId, @entityType, 0)`);
    }
  } catch {
    // Non-critical
  }
}

export async function getQaUsers() {
  const result = await pool.request().query(
    `SELECT id FROM users WHERE job_position = 'qa'`
  );
  return result.recordset;
}
