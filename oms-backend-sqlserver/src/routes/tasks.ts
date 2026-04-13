import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";
import { authenticate } from "../middlewares/auth";
import { canAccessTask, isTaskOwner, validateAssignees, validateDates } from "../middlewares/auth";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

async function getTaskWithAssignees(taskId: number) {
  const tResult = await pool.request()
    .input("id", mssql.Int, taskId)
    .query("SELECT TOP 1 * FROM tasks WHERE id = @id");
  if (!tResult.recordset.length) return null;
  const task = mapRow(tResult.recordset[0]) as any;

  let assignees: any[] = [];
  try {
    const aResult = await pool.request()
      .input("tid", mssql.Int, taskId)
      .query("SELECT u.* FROM task_assignees ta INNER JOIN users u ON ta.user_id = u.id WHERE ta.task_id = @tid");
    assignees = mapRows(aResult.recordset);
    assignees.forEach(a => delete (a as any).passwordHash);
  } catch { }

  let submissions: any[] = [];
  try {
    const sResult = await pool.request()
      .input("tid", mssql.Int, taskId)
      .query("SELECT ts.*, u.username AS submitter_username FROM task_submissions ts LEFT JOIN users u ON ts.user_id = u.id WHERE ts.task_id = @tid ORDER BY ts.id DESC");
    submissions = sResult.recordset.map((s: any) => ({
      id: s.id,
      taskId: g(s, "task_id"),
      userId: g(s, "user_id"),
      submitterUsername: g(s, "submitter_username") || "",
      type: s.type,
      content: s.content,
      fileName: g(s, "file_name"),
      createdAt: g(s, "created_at"),
    }));
  } catch { }

  return { ...task, assignees, submissions } as any;
}

/**
 * GET /api/tasks
 * List tasks based on user role and access
 */
router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const projectId = req.query.projectId ? parseInt(req.query.projectId as string) : undefined;
    const assignedTo = req.query.assignedTo ? parseInt(req.query.assignedTo as string) : undefined;
    const includeArchived = req.query.includeArchived === "true";

    const excludeStatus = req.query.excludeStatus as string;

    const r = pool.request();
    let q = "SELECT DISTINCT t.* FROM tasks t";
    const baseConditions: string[] = [];

    // Get user role
    const userRoleResult = await pool.request()
      .input("uidRole", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @uidRole");
    const isAdmin = userRoleResult.recordset.length && userRoleResult.recordset[0].job_position === 'admin';
    const isPO = userRoleResult.recordset.length && userRoleResult.recordset[0].job_position === 'product_owner';

    // Access control conditions
    if (assignedTo) {
      q = "SELECT DISTINCT t.* FROM tasks t INNER JOIN task_assignees ta ON t.id = ta.task_id";
      baseConditions.push("ta.user_id = @uid");
      r.input("uid", mssql.Int, assignedTo);
    } else if (!isAdmin && !isPO) {
      q = "SELECT DISTINCT t.* FROM tasks t LEFT JOIN task_assignees ta ON t.id = ta.task_id";
      baseConditions.push("(t.created_by_id = @uid2 OR ta.user_id = @uid2)");
      r.input("uid2", mssql.Int, userId);
    }

    // Filter by archive status
    if (!includeArchived) {
      baseConditions.push("t.is_archived = 0");
    }
    if (excludeStatus) {
      baseConditions.push("t.status != @excludeStatus");
      r.input("excludeStatus", mssql.NVarChar, excludeStatus);
    }

    if (projectId) {
      baseConditions.push("t.project_id = @pid");
      r.input("pid", mssql.Int, projectId);
    }

    if (baseConditions.length > 0) {
      q += " WHERE " + baseConditions.join(" AND ");
    }

    const result = await r.query(q);
    const tasks = await Promise.all(result.recordset.map((t: any) => getTaskWithAssignees(t.id)));
    res.json(tasks.filter(Boolean));
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to list tasks");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/tasks
 * Create new task
 */
router.post("/", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;

    // Check if user is Admin or Product Owner directly
    const roleCheck = await pool.request()
      .input("uid", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @uid");

    if (!roleCheck.recordset.length) {
      res.status(401).json({ error: "Unauthorized", message: "User not found" });
      return;
    }

    const role = roleCheck.recordset[0].job_position;
    if (role !== "admin" && role !== "product_owner") {
      res.status(403).json({ error: "Forbidden", message: "Only Admin and Product Owner can create tasks" });
      return;
    }
    const { title, description, projectId, startDate, endDate, assigneeIds, priority, githubUrl } = req.body;

    if (!title || title.trim().length === 0) {
      res.status(400).json({ error: "Bad request", message: "Title is required" });
      return;
    }

    // Validate dates
    const dateValidation = validateDates(startDate, endDate);
    if (!dateValidation.isValid) {
      res.status(400).json({ error: "Bad request", message: "End date must be after start date" });
      return;
    }

    // Validate assignees
    const parsedAssigneeIds = assigneeIds && Array.isArray(assigneeIds) ? assigneeIds.map((id: any) => parseInt(id)) : [];
    if (parsedAssigneeIds.length > 0) {
      const assigneesValid = await validateAssignees(parsedAssigneeIds);
      if (!assigneesValid) {
        res.status(400).json({ error: "Bad request", message: "Some assignee IDs are invalid" });
        return;
      }
    }

    let result: any;
    try {
      result = await pool.request()
        .input("title", mssql.NVarChar, title.trim())
        .input("description", mssql.NVarChar, description || null)
        .input("projectId", mssql.Int, projectId ? parseInt(projectId) : null)
        .input("startDate", mssql.DateTime2, startDate ? new Date(startDate) : null)
        .input("endDate", mssql.DateTime2, endDate ? new Date(endDate) : null)
        .input("priority", mssql.NVarChar, priority || "medium")
        .input("status", mssql.NVarChar, "pending")
        .input("createdById", mssql.Int, userId)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .query(`INSERT INTO tasks (title, description, project_id, start_date, end_date, priority, status, created_by_id, github_url, created_at, updated_at)
                OUTPUT INSERTED.*
                VALUES (@title, @description, @projectId, @startDate, @endDate, @priority, @status, @createdById, @githubUrl, GETDATE(), GETDATE())`);
    } catch {
      result = await pool.request()
        .input("title", mssql.NVarChar, title.trim())
        .input("description", mssql.NVarChar, description || null)
        .input("projectId", mssql.Int, projectId ? parseInt(projectId) : null)
        .input("startDate", mssql.DateTime2, startDate ? new Date(startDate) : null)
        .input("endDate", mssql.DateTime2, endDate ? new Date(endDate) : null)
        .input("createdById", mssql.Int, userId)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .query(`INSERT INTO tasks (title, description, project_id, start_date, end_date, created_by_id, github_url, created_at, updated_at)
                OUTPUT INSERTED.*
                VALUES (@title, @description, @projectId, @startDate, @endDate, @createdById, @githubUrl, GETDATE(), GETDATE())`);
    }

    const taskId = result.recordset[0].id;

    // Add assignees
    for (const uid of parsedAssigneeIds) {
      try {
        await pool.request()
          .input("tid", mssql.Int, taskId)
          .input("uid", mssql.Int, uid)
          .query("INSERT INTO task_assignees (task_id, user_id, created_at) VALUES (@tid, @uid, GETDATE())");
      } catch { }
    }

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_created")
        .input("desc", mssql.NVarChar, `Task "${title}" was created`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log task creation");
    }

    // Notify
    try {
      await notify({
        type: "task_created",
        title: "Task Created",
        message: `New task "${title}" was created`,
        entityId: taskId,
        entityType: "task",
        notifyManagers: true,
        excludeUserId: userId,
      });
      if (parsedAssigneeIds.length > 0) {
        await notify({
          type: "task_assigned",
          title: "Task Assigned to You",
          message: `You have been assigned to task "${title}"`,
          entityId: taskId,
          entityType: "task",
          recipientIds: parsedAssigneeIds,
          excludeUserId: userId,
        });
      }
    } catch (e) {
      logger.warn({ error: e }, "Failed to send notifications");
    }

    const task = await getTaskWithAssignees(taskId);
    logger.info({ userId, taskId, title }, "Task created");
    res.status(201).json(task);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to create task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * GET /api/tasks/:id
 * Get task by ID with access check
 */
router.get("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;

    // Check access
    const hasAccess = await canAccessTask(userId, taskId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "You do not have access to this task" });
      return;
    }

    const result = await getTaskWithAssignees(taskId);
    if (!result) {
      res.status(404).json({ error: "Not found", message: "Task not found" });
      return;
    }

    res.json(result);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to get task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * PUT /api/tasks/:id
 * Update task (owner or admin only)
 */
router.put("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;
    const { title, description, projectId, startDate, endDate, status, priority, assigneeIds, githubUrl } = req.body;

    // Check authorization
    const isOwner = await isTaskOwner(userId, taskId);
    if (!isOwner) {
      res.status(403).json({ error: "Forbidden", message: "Only task creator or admin can update this task" });
      return;
    }

    // Validate dates
    if (startDate || endDate) {
      const dateValidation = validateDates(startDate, endDate);
      if (!dateValidation.isValid) {
        res.status(400).json({ error: "Bad request", message: "End date must be after start date" });
        return;
      }
    }

    // Validate assignees if provided
    const parsedAssigneeIds = assigneeIds && Array.isArray(assigneeIds) ? assigneeIds.map((id: any) => parseInt(id)) : [];
    if (parsedAssigneeIds.length > 0) {
      const assigneesValid = await validateAssignees(parsedAssigneeIds);
      if (!assigneesValid) {
        res.status(400).json({ error: "Bad request", message: "Some assignee IDs are invalid" });
        return;
      }
    }

    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, taskId);

    if (title && title.trim().length > 0) {
      sets.push("title = @title");
      r.input("title", mssql.NVarChar, title.trim());
    }
    if (description !== undefined) {
      sets.push("description = @desc");
      r.input("desc", mssql.NVarChar, description || null);
    }
    if (projectId !== undefined) {
      sets.push("project_id = @pid");
      r.input("pid", mssql.Int, projectId ? parseInt(projectId) : null);
    }
    if (startDate !== undefined) {
      sets.push("start_date = @sd");
      r.input("sd", mssql.DateTime2, startDate ? new Date(startDate) : null);
    }
    if (endDate !== undefined) {
      sets.push("end_date = @ed");
      r.input("ed", mssql.DateTime2, endDate ? new Date(endDate) : null);
    }
    if (priority) {
      sets.push("priority = @priority");
      r.input("priority", mssql.NVarChar, priority);
    }
    if (status && ["pending", "in_progress", "submitted", "completed"].includes(status)) {
      sets.push("status = @status");
      r.input("status", mssql.NVarChar, status);
    }
    if (githubUrl !== undefined) {
      sets.push("github_url = @ghUrl");
      r.input("ghUrl", mssql.NVarChar, githubUrl || null);
    }

    sets.push("updated_by_id = @updatedById");
    sets.push("updated_at = GETDATE()");
    r.input("updatedById", mssql.Int, userId);

    if (sets.length > 0) {
      try {
        await r.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = @id`);
      } catch (e) {
        logger.warn({ error: e }, "Failed to update task fields");
      }
    }

    // Update assignees if provided
    if (assigneeIds !== undefined && Array.isArray(assigneeIds)) {
      try {
        await pool.request()
          .input("tid", mssql.Int, taskId)
          .query("DELETE FROM task_assignees WHERE task_id = @tid");

        for (const uid of parsedAssigneeIds) {
          await pool.request()
            .input("tid", mssql.Int, taskId)
            .input("uid", mssql.Int, uid)
            .query("INSERT INTO task_assignees (task_id, user_id, created_at) VALUES (@tid, @uid, GETDATE())");
        }

        if (parsedAssigneeIds.length > 0) {
          const taskTitle = title || "task";
          await notify({
            type: "task_assigned",
            title: "Task Assigned to You",
            message: `You have been assigned to task "${taskTitle}"`,
            entityId: taskId,
            entityType: "task",
            recipientIds: parsedAssigneeIds,
            excludeUserId: userId,
          });
        }
      } catch (e) {
        logger.warn({ error: e }, "Failed to update assignees");
      }
    }

    // Notify about status change
    if (status === "completed") {
      try {
        const oldTask = await getTaskWithAssignees(taskId);
        const assigneeIds = ((oldTask?.assignees ?? []) as any[]).map((a: any) => a.id).filter((id: number) => id !== userId);

        await notify({
          type: "task_approved",
          title: "Task Completed",
          message: `Task "${oldTask?.title}" has been marked as completed`,
          entityId: taskId,
          entityType: "task",
          notifyManagers: true,
          recipientIds: assigneeIds,
          excludeUserId: userId,
        });
      } catch (e) {
        logger.warn({ error: e }, "Failed to notify about completion");
      }
    }

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_updated")
        .input("desc", mssql.NVarChar, `Task #${taskId} was updated`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log task update");
    }

    const result = await getTaskWithAssignees(taskId);
    if (!result) {
      res.status(404).json({ error: "Not found", message: "Task not found" });
      return;
    }

    logger.info({ userId, taskId }, "Task updated");
    res.json(result);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to update task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * PATCH /api/tasks/:id
 * Partial update task
 */
router.patch("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;
    const { title, description, status, priority, githubUrl } = req.body;

    // Check authorization
    const isOwner = await isTaskOwner(userId, taskId);
    if (!isOwner) {
      res.status(403).json({ error: "Forbidden", message: "Only task creator or admin can update this task" });
      return;
    }

    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, taskId);

    if (title && title.trim().length > 0) {
      sets.push("title = @title");
      r.input("title", mssql.NVarChar, title.trim());
    }
    if (description !== undefined) {
      sets.push("description = @desc");
      r.input("desc", mssql.NVarChar, description || null);
    }
    if (status && ["pending", "in_progress", "submitted", "completed"].includes(status)) {
      sets.push("status = @status");
      r.input("status", mssql.NVarChar, status);
    }
    if (priority) {
      sets.push("priority = @priority");
      r.input("priority", mssql.NVarChar, priority);
    }
    if (githubUrl !== undefined) {
      sets.push("github_url = @ghUrl");
      r.input("ghUrl", mssql.NVarChar, githubUrl || null);
    }

    sets.push("updated_by_id = @updatedById");
    sets.push("updated_at = GETDATE()");
    r.input("updatedById", mssql.Int, userId);

    if (sets.length > 0) {
      try {
        await r.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = @id`);
      } catch (e) {
        logger.warn({ error: e }, "Failed to patch task");
      }
    }

    const result = await getTaskWithAssignees(taskId);
    if (!result) {
      res.status(404).json({ error: "Not found", message: "Task not found" });
      return;
    }

    res.json(result);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to patch task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * DELETE /api/tasks/:id
 * Delete task (admin only)
 */
router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;

    // Check if admin
    const userResult = await pool.request()
      .input("uid", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @uid");

    if (!userResult.recordset.length || userResult.recordset[0].job_position !== "admin") {
      res.status(403).json({ error: "Forbidden", message: "Only admins can delete tasks" });
      return;
    }

    const delResult = await pool.request()
      .input("id", mssql.Int, taskId)
      .query("DELETE FROM tasks WHERE id = @id");

    if (delResult.rowsAffected[0] === 0) {
      res.status(404).json({ error: "Not found", message: "Task not found" });
      return;
    }

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_deleted")
        .input("desc", mssql.NVarChar, `Task #${taskId} was deleted`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log task deletion");
    }

    logger.info({ userId, taskId }, "Task deleted");
    res.json({ success: true, message: "Task deleted" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to delete task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/tasks/:id/archive
 * Archive task (owner or admin only)
 */
router.post("/:id/archive", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;

    // Check authorization
    const isOwner = await isTaskOwner(userId, taskId);
    if (!isOwner) {
      res.status(403).json({ error: "Forbidden", message: "Only task creator or admin can archive this task" });
      return;
    }

    await pool.request()
      .input("id", mssql.Int, taskId)
      .input("updated_by_id", mssql.Int, userId)
      .query("UPDATE tasks SET is_archived = 1, updated_by_id = @updated_by_id, updated_at = GETDATE() WHERE id = @id");

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_archived")
        .input("desc", mssql.NVarChar, `Task #${taskId} was archived`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log task archival");
    }

    logger.info({ userId, taskId }, "Task archived");
    res.json({ success: true, message: "Task archived" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to archive task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/tasks/:id/complete
 * Complete task (assignee only)
 */
router.post("/:id/complete", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;

    // Check if user is assignee
    const assigneeCheck = await pool.request()
      .input("tid", mssql.Int, taskId)
      .input("uid", mssql.Int, userId)
      .query("SELECT 1 FROM task_assignees WHERE task_id = @tid AND user_id = @uid");

    if (!assigneeCheck.recordset.length) {
      res.status(403).json({ error: "Forbidden", message: "You are not assigned to this task" });
      return;
    }

    // Update task status
    try {
      await pool.request()
        .input("id", mssql.Int, taskId)
        .query("UPDATE tasks SET status = 'completed', updated_at = GETDATE() WHERE id = @id");
    } catch (e) {
      logger.warn({ error: e }, "Failed to update task status to completed");
    }

    const task = await getTaskWithAssignees(taskId);
    let username = "Someone";
    try {
      const userResult = await pool.request()
        .input("uid", mssql.Int, userId)
        .query("SELECT username FROM users WHERE id = @uid");
      username = userResult.recordset[0]?.username || "Someone";
    } catch { }

    // Notify task owner or managers
    try {
      await notify({
        type: "task_approved",
        title: "Task Completed",
        message: `${username} completed task "${task?.title}"`,
        entityId: taskId,
        entityType: "task",
        notifyManagers: true,
        excludeUserId: userId,
      });
    } catch (e) {
      logger.warn({ error: e }, "Failed to send completion notification");
    }

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_completed")
        .input("desc", mssql.NVarChar, `${username} completed task #${taskId}`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log completion");
    }

    res.status(200).json({ success: true, message: "Task completed successfully", task });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to complete task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/tasks/:id/submit
 * Submit task (assignee only)
 */
router.post("/:id/submit", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;
    const { type, content, fileName } = req.body;

    if (!type || !content) {
      res.status(400).json({ error: "Bad request", message: "type and content required" });
      return;
    }

    if (!["file", "link", "text", "github"].includes(type)) {
      res.status(400).json({ error: "Bad request", message: "type must be file, link, text, or github" });
      return;
    }

    // Check if user is assignee
    const assigneeCheck = await pool.request()
      .input("tid", mssql.Int, taskId)
      .input("uid", mssql.Int, userId)
      .query("SELECT 1 FROM task_assignees WHERE task_id = @tid AND user_id = @uid");

    if (!assigneeCheck.recordset.length) {
      res.status(403).json({ error: "Forbidden", message: "You are not assigned to this task" });
      return;
    }

    try {
      await pool.request()
        .input("taskId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .input("type", mssql.NVarChar, type)
        .input("content", mssql.NVarChar, content)
        .input("fileName", mssql.NVarChar, fileName || null)
        .query(`INSERT INTO task_submissions (task_id, user_id, type, content, file_name, created_at)
                VALUES (@taskId, @userId, @type, @content, @fileName, GETDATE())`);
    } catch (e: any) {
      if (e.message.includes("task_submissions")) {
        try {
          await pool.request().query(`
            CREATE TABLE task_submissions (
              id         INT IDENTITY(1,1) PRIMARY KEY,
              task_id    INT NOT NULL,
              user_id    INT NOT NULL,
              type       NVARCHAR(20) NOT NULL,
              content    NVARCHAR(MAX) NOT NULL,
              file_name  NVARCHAR(500),
              created_at DATETIME2 DEFAULT GETDATE()
            )
          `);

          await pool.request()
            .input("taskId", mssql.Int, taskId)
            .input("userId", mssql.Int, userId)
            .input("type", mssql.NVarChar, type)
            .input("content", mssql.NVarChar, content)
            .input("fileName", mssql.NVarChar, fileName || null)
            .query(`INSERT INTO task_submissions (task_id, user_id, type, content, file_name, created_at)
                    VALUES (@taskId, @userId, @type, @content, @fileName, GETDATE())`);
        } catch (e2: any) {
          res.status(500).json({ error: "Failed to submit", message: e2?.message });
          return;
        }
      }
    }

    // Update task status
    try {
      await pool.request()
        .input("id", mssql.Int, taskId)
        .query("UPDATE tasks SET status = 'submitted', updated_at = GETDATE() WHERE id = @id");
    } catch (e) {
      logger.warn({ error: e }, "Failed to update task status");
    }

    const task = await getTaskWithAssignees(taskId);
    let username = "Someone";
    try {
      const userResult = await pool.request()
        .input("uid", mssql.Int, userId)
        .query("SELECT username FROM users WHERE id = @uid");
      username = userResult.recordset[0]?.username || "Someone";
    } catch { }

    // Notify
    try {
      await notify({
        type: "task_approved",
        title: "Task Submitted",
        message: `${username} submitted task "${task?.title}" (${type})`,
        entityId: taskId,
        entityType: "task",
        notifyManagers: true,
        excludeUserId: userId,
      });
    } catch (e) {
      logger.warn({ error: e }, "Failed to send submission notification");
    }

    // Log activity
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_submitted")
        .input("desc", mssql.NVarChar, `${username} submitted task #${taskId} (${type})`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id, created_at) VALUES (@type, @desc, @entityId, @userId, GETDATE())");
    } catch (e) {
      logger.warn({ error: e }, "Failed to log submission");
    }

    res.status(201).json({ success: true, message: "Task submitted successfully" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to submit task");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * GET /api/tasks/:id/submissions
 * Get task submissions (access check required)
 */
router.get("/:id/submissions", authenticate, async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.userId!;

    // Check access
    const hasAccess = await canAccessTask(userId, taskId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "You do not have access to this task" });
      return;
    }

    const result = await pool.request()
      .input("tid", mssql.Int, taskId)
      .query(`SELECT ts.*, u.username AS submitter_username FROM task_submissions ts
              LEFT JOIN users u ON ts.user_id = u.id WHERE ts.task_id = @tid ORDER BY ts.id DESC`);

    const submissions = result.recordset.map((s: any) => ({
      id: s.id,
      taskId: g(s, "task_id"),
      userId: g(s, "user_id"),
      submitterUsername: g(s, "submitter_username") || "",
      type: s.type,
      content: s.content,
      fileName: g(s, "file_name"),
      createdAt: g(s, "created_at"),
    }));

    res.json(submissions);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
