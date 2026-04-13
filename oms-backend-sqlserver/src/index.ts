import "dotenv/config";
import app from "./app";
import { logger } from "./lib/logger";
import { pool, poolConnect, mssql } from "../lib/db/index";

const port = Number(process.env.PORT ?? 8080);

async function migrateColumns() {
  try {
    const colExists = async (table: string, col: string) => {
      try {
        const r = await pool.request()
          .input("t", mssql.NVarChar, table)
          .input("c", mssql.NVarChar, col)
          .query("SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @t AND COLUMN_NAME = @c");
        return r.recordset.length > 0;
      } catch { return false; }
    };

    const tableExists = async (table: string) => {
      try {
        const r = await pool.request()
          .input("t", mssql.NVarChar, table)
          .query("SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = @t");
        return r.recordset.length > 0;
      } catch { return false; }
    };

    const rename = async (table: string, oldCol: string, newCol: string) => {
      try {
        if (!(await tableExists(table))) return;
        if (await colExists(table, oldCol) && !(await colExists(table, newCol))) {
          await pool.request().query(`EXEC sp_rename '${table}.${oldCol}', '${newCol}', 'COLUMN'`);
          logger.info(`Migrated column: ${table}.${oldCol} → ${newCol}`);
        }
      } catch {}
    };

    await rename("users", "fullName", "full_name");
    await rename("users", "name", "full_name");
    await rename("users", "passwordHash", "password_hash");
    await rename("users", "password", "password_hash");
    await rename("users", "jobPosition", "job_position");
    await rename("users", "position", "job_position");
    await rename("users", "role", "job_position");
    await rename("users", "avatarColor", "avatar_color");
    await rename("users", "createdAt", "created_at");

    await rename("notifications", "recipientId", "recipient_id");
    await rename("notifications", "entityId", "entity_id");
    await rename("notifications", "entityType", "entity_type");
    await rename("notifications", "isRead", "is_read");
    await rename("notifications", "createdAt", "created_at");

    await rename("projects", "startDate", "start_date");
    await rename("projects", "endDate", "end_date");
    await rename("projects", "githubUrl", "github_url");
    await rename("projects", "createdAt", "created_at");

    await rename("sprints", "startDate", "start_date");
    await rename("sprints", "endDate", "end_date");
    await rename("sprints", "projectId", "project_id");
    await rename("sprints", "createdAt", "created_at");

    await rename("epics", "epicId", "epic_id");
    await rename("epics", "projectId", "project_id");
    await rename("epics", "createdAt", "created_at");

    await rename("stories", "storyId", "story_id");
    await rename("stories", "storyPoints", "story_points");
    await rename("stories", "epicId", "epic_id");
    await rename("stories", "projectId", "project_id");
    await rename("stories", "sprintId", "sprint_id");
    await rename("stories", "isBacklog", "is_backlog");
    await rename("stories", "hasBugs", "has_bugs");
    await rename("stories", "githubUrl", "github_url");
    await rename("stories", "createdAt", "created_at");

    await rename("story_assignees", "storyId", "story_id");
    await rename("story_assignees", "userId", "user_id");
    await rename("story_assignees", "createdAt", "created_at");

    await rename("tasks", "projectId", "project_id");
    await rename("tasks", "startDate", "start_date");
    await rename("tasks", "endDate", "end_date");
    await rename("tasks", "createdAt", "created_at");

    await rename("task_assignees", "taskId", "task_id");
    await rename("task_assignees", "userId", "user_id");
    await rename("task_assignees", "createdAt", "created_at");

    await rename("bugs", "storyId", "story_id");
    await rename("bugs", "reportedById", "reported_by_id");
    await rename("bugs", "assignedToId", "assigned_to_id");
    await rename("bugs", "createdAt", "created_at");

    await rename("subtasks", "storyId", "story_id");
    await rename("subtasks", "assigneeId", "assignee_id");
    await rename("subtasks", "createdAt", "created_at");

    await rename("subtask_assignees", "subtaskId", "subtask_id");
    await rename("subtask_assignees", "userId", "user_id");

    await rename("project_members", "projectId", "project_id");
    await rename("project_members", "userId", "user_id");
    await rename("project_members", "createdAt", "created_at");

    await rename("files", "originalName", "original_name");
    await rename("files", "fileSize", "file_size");
    await rename("files", "mimeType", "mime_type");
    await rename("files", "taskId", "task_id");
    await rename("files", "projectId", "project_id");
    await rename("files", "storyId", "story_id");
    await rename("files", "bugId", "bug_id");
    await rename("files", "uploadedById", "uploaded_by_id");
    await rename("files", "uploadedAt", "uploaded_at");

    await rename("activity", "entityId", "entity_id");
    await rename("activity", "userId", "user_id");
    await rename("activity", "createdAt", "created_at");

    await rename("comments", "userId", "user_id");
    await rename("comments", "storyId", "story_id");
    await rename("comments", "taskId", "task_id");
    await rename("comments", "bugId", "bug_id");
    await rename("comments", "createdAt", "created_at");

    if (!(await colExists("notifications", "title"))) {
      await pool.request().query("ALTER TABLE notifications ADD title NVARCHAR(500) NOT NULL DEFAULT ''");
      logger.info("Added notifications.title column");
    }
    if (!(await colExists("notifications", "entity_type")) && !(await colExists("notifications", "entityType"))) {
      await pool.request().query("ALTER TABLE notifications ADD entity_type NVARCHAR(50)");
      logger.info("Added notifications.entity_type column");
    }
    if (!(await colExists("notifications", "entity_id")) && !(await colExists("notifications", "entityId"))) {
      await pool.request().query("ALTER TABLE notifications ADD entity_id INT");
      logger.info("Added notifications.entity_id column");
    }
    if (!(await colExists("users", "phone"))) {
      await pool.request().query("ALTER TABLE users ADD phone NVARCHAR(50)");
      logger.info("Added users.phone column");
    }

    if (!(await colExists("tasks", "priority"))) {
      try { await pool.request().query("ALTER TABLE tasks ADD priority NVARCHAR(20) DEFAULT 'medium'"); logger.info("Added tasks.priority"); } catch {}
    }
    if (!(await colExists("tasks", "status"))) {
      try { await pool.request().query("ALTER TABLE tasks ADD status NVARCHAR(20) DEFAULT 'pending'"); logger.info("Added tasks.status"); } catch {}
    }
    if (!(await colExists("sprints", "goal"))) {
      try { await pool.request().query("ALTER TABLE sprints ADD goal NVARCHAR(1000)"); logger.info("Added sprints.goal"); } catch {}
    }
    if (!(await colExists("sprints", "status"))) {
      try { await pool.request().query("ALTER TABLE sprints ADD status NVARCHAR(20) DEFAULT 'planned'"); logger.info("Added sprints.status"); } catch {}
    }
    if (!(await colExists("projects", "status"))) {
      try { await pool.request().query("ALTER TABLE projects ADD status NVARCHAR(20) DEFAULT 'active'"); logger.info("Added projects.status"); } catch {}
    }

    if (!(await tableExists("project_members"))) {
      try {
        await pool.request().query(`
          CREATE TABLE project_members (
            id INT IDENTITY(1,1) PRIMARY KEY,
            project_id INT NOT NULL,
            user_id INT NOT NULL,
            created_at DATETIME2 DEFAULT GETDATE()
          )
        `);
        logger.info("Created project_members table");
      } catch {}
    }

    try {
      const tblCheck = await pool.request().query(
        "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'task_submissions'"
      );
      if (tblCheck.recordset.length === 0) {
        await pool.request().query(`
          CREATE TABLE task_submissions (
            id INT IDENTITY(1,1) PRIMARY KEY,
            task_id INT NOT NULL,
            user_id INT NOT NULL,
            type NVARCHAR(20) NOT NULL,
            content NVARCHAR(MAX) NOT NULL,
            file_name NVARCHAR(500),
            created_at DATETIME2 DEFAULT GETDATE()
          )
        `);
        logger.info("Created task_submissions table");
      }
    } catch {}

  } catch (e) {
    logger.warn("Column migration check completed with warnings (non-critical)");
  }
}

async function main() {
  try {
    await poolConnect;
    logger.info("Connected to SQL Server");
  } catch (err) {
    logger.error({ err }, "Failed to connect to SQL Server. Check MSSQL_* env vars in .env");
    process.exit(1);
  }

  await migrateColumns();

  app.listen(port, () => {
    logger.info({ port }, "OMS API Server listening");
  });

  process.on("SIGTERM", async () => {
    await pool.close();
    process.exit(0);
  });

  process.on("unhandledRejection", (reason: any) => {
    logger.error({ err: reason?.message || reason }, "Unhandled promise rejection (server kept alive)");
  });

  process.on("uncaughtException", (err: Error) => {
    logger.error({ err: err.message, stack: err.stack }, "Uncaught exception (server kept alive)");
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
