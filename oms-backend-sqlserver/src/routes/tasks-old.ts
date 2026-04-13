import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

async function getTaskWithAssignees(taskId: number): Promise<any> {
  const tResult = await pool.request()
    .input("id", mssql.Int, taskId)
    .query("SELECT TOP 1 * FROM tasks WHERE id = @id");
  if (!tResult.recordset.length) return null;
  const task = mapRow(tResult.recordset[0]);

  let assignees: any[] = [];
  try {
    const aResult = await pool.request()
      .input("tid", mssql.Int, taskId)
      .query("SELECT u.* FROM task_assignees ta INNER JOIN users u ON ta.user_id = u.id WHERE ta.task_id = @tid");
    assignees = mapRows(aResult.recordset);
  } catch {}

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
  } catch {}

  return { ...task, assignees, submissions };
}

router.get("/", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const projectId = req.query.projectId ? parseInt(req.query.projectId as string) : undefined;
    const assignedTo = req.query.assignedTo ? parseInt(req.query.assignedTo as string) : undefined;
    const r = pool.request();
    let q = "SELECT DISTINCT t.* FROM tasks t";
    const conditions: string[] = [];
    if (assignedTo) {
      q = "SELECT DISTINCT t.* FROM tasks t INNER JOIN task_assignees ta ON t.id = ta.task_id";
      conditions.push("ta.user_id = @uid");
      r.input("uid", mssql.Int, assignedTo);
    }
    if (projectId) { conditions.push("t.project_id = @pid"); r.input("pid", mssql.Int, projectId); }
    if (conditions.length > 0) q += " WHERE " + conditions.join(" AND ");
    const result = await r.query(q);
    const tasks = await Promise.all(result.recordset.map((t: any) => getTaskWithAssignees(t.id)));
    res.json(tasks.filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const { title, description, projectId, startDate, endDate, assigneeIds, priority, githubUrl } = req.body;
    if (!title) { res.status(400).json({ error: "Bad request", message: "Title required" }); return; }

    let result: any;
    try {
      result = await pool.request()
        .input("title", mssql.NVarChar, title)
        .input("description", mssql.NVarChar, description || null)
        .input("projectId", mssql.Int, projectId ? parseInt(projectId) : null)
        .input("startDate", mssql.DateTime2, startDate ? new Date(startDate) : null)
        .input("endDate", mssql.DateTime2, endDate ? new Date(endDate) : null)
        .input("priority", mssql.NVarChar, priority || "medium")
        .input("status", mssql.NVarChar, "pending")
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .query(`INSERT INTO tasks (title, description, project_id, start_date, end_date, priority, status, github_url)
                OUTPUT INSERTED.*
                VALUES (@title, @description, @projectId, @startDate, @endDate, @priority, @status, @githubUrl)`);
    } catch {
      result = await pool.request()
        .input("title", mssql.NVarChar, title)
        .input("description", mssql.NVarChar, description || null)
        .input("projectId", mssql.Int, projectId ? parseInt(projectId) : null)
        .input("startDate", mssql.DateTime2, startDate ? new Date(startDate) : null)
        .input("endDate", mssql.DateTime2, endDate ? new Date(endDate) : null)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .query(`INSERT INTO tasks (title, description, project_id, start_date, end_date, github_url)
                OUTPUT INSERTED.*
                VALUES (@title, @description, @projectId, @startDate, @endDate, @githubUrl)`);
    }
    const taskId = result.recordset[0].id;

    const parsedAssigneeIds: number[] = assigneeIds && Array.isArray(assigneeIds) ? assigneeIds : [];
    for (const uid of parsedAssigneeIds) {
      try {
        await pool.request().input("tid", mssql.Int, taskId).input("uid", mssql.Int, uid)
          .query("INSERT INTO task_assignees (task_id, user_id) VALUES (@tid, @uid)");
      } catch {}
    }
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_created")
        .input("desc", mssql.NVarChar, `Task "${title}" was created`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, req.session?.userId || null)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}
    try {
      await notify({ type: "task_created", title: "Task Created", message: `New task "${title}" was created`, entityId: taskId, entityType: "task", notifyManagers: true, excludeUserId: req.session?.userId });
      if (parsedAssigneeIds.length > 0) {
        await notify({ type: "task_assigned", title: "Task Assigned to You", message: `You have been assigned to task "${title}"`, entityId: taskId, entityType: "task", recipientIds: parsedAssigneeIds, excludeUserId: req.session?.userId });
      }
    } catch {}
    const r2 = await getTaskWithAssignees(taskId);
    res.status(201).json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await getTaskWithAssignees(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Task not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { title, description, projectId, startDate, endDate, status, assigneeIds, priority, githubUrl } = req.body;
    const oldTask = await getTaskWithAssignees(id);
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (title) { sets.push("title = @title"); r.input("title", mssql.NVarChar, title); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (projectId !== undefined) { sets.push("project_id = @pid"); r.input("pid", mssql.Int, projectId ? parseInt(projectId) : null); }
    if (startDate !== undefined) { sets.push("start_date = @sd"); r.input("sd", mssql.DateTime2, startDate ? new Date(startDate) : null); }
    if (endDate !== undefined) { sets.push("end_date = @ed"); r.input("ed", mssql.DateTime2, endDate ? new Date(endDate) : null); }
    if (priority) { sets.push("priority = @priority"); r.input("priority", mssql.NVarChar, priority); }
    if (status) {
      sets.push("status = @status"); r.input("status", mssql.NVarChar, status);
    }
    if (githubUrl !== undefined) {
      sets.push("github_url = @ghUrl"); r.input("ghUrl", mssql.NVarChar, githubUrl || null);
    }
    if (sets.length > 0) {
      try { await r.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = @id`); }
      catch {
        const safeSets = sets.filter(s => !s.startsWith("priority") && !s.startsWith("status"));
        if (safeSets.length > 0) await pool.request().input("id", mssql.Int, id).query(`UPDATE tasks SET ${safeSets.join(", ")} WHERE id = @id`);
      }
    }
    if (status === "completed" && oldTask) {
      try {
        const aIds = ((oldTask.assignees ?? []) as any[]).map((a: any) => a.id);
        await notify({ type: "task_approved", title: "Task Completed", message: `Task "${oldTask.title}" has been marked as completed`, entityId: id, entityType: "task", notifyManagers: true, recipientIds: aIds, excludeUserId: req.session?.userId });
      } catch {}
    }
    if (assigneeIds && Array.isArray(assigneeIds)) {
      try {
        await pool.request().input("tid", mssql.Int, id).query("DELETE FROM task_assignees WHERE task_id = @tid");
        for (const uid of assigneeIds) {
          await pool.request().input("tid", mssql.Int, id).input("uid", mssql.Int, uid)
            .query("INSERT INTO task_assignees (task_id, user_id) VALUES (@tid, @uid)");
        }
        if (assigneeIds.length > 0) {
          await notify({ type: "task_assigned", title: "Task Assigned to You", message: `You have been assigned to task "${oldTask?.title || title}"`, entityId: id, entityType: "task", recipientIds: assigneeIds, excludeUserId: req.session?.userId });
        }
      } catch {}
    }
    const result = await getTaskWithAssignees(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Task not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { title, description, status, priority, githubUrl } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (title) { sets.push("title = @title"); r.input("title", mssql.NVarChar, title); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (priority) { sets.push("priority = @priority"); r.input("priority", mssql.NVarChar, priority); }
    if (githubUrl !== undefined) { sets.push("github_url = @ghUrl"); r.input("ghUrl", mssql.NVarChar, githubUrl || null); }
    if (sets.length > 0) {
      try { await r.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = @id`); }
      catch {
        const safeSets = sets.filter(s => !s.startsWith("priority") && !s.startsWith("status"));
        if (safeSets.length > 0) await pool.request().input("id", mssql.Int, id).query(`UPDATE tasks SET ${safeSets.join(", ")} WHERE id = @id`);
      }
    }
    const result = await getTaskWithAssignees(id);
    if (!result) { res.status(404).json({ error: "Not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/:id/complete", async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }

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
        .input("id", mssql.Int, taskId)
        .query("UPDATE tasks SET status = 'completed' WHERE id = @id");
    } catch {}

    const task = await getTaskWithAssignees(taskId);
    let username = "Someone";
    try {
      const userResult = await pool.request().input("uid", mssql.Int, userId).query("SELECT username FROM users WHERE id = @uid");
      username = userResult.recordset[0]?.username || "Someone";
    } catch {}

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
    } catch {}

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "task_completed")
        .input("desc", mssql.NVarChar, `${username} completed task #${taskId}`)
        .input("entityId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    res.status(200).json({ success: true, message: "Task completed successfully", task });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/:id/submit", async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const { type, content, fileName } = req.body;
    if (!type || !content) {
      res.status(400).json({ error: "Bad request", message: "type and content required" });
      return;
    }
    if (!["file", "link", "text", "github"].includes(type)) {
      res.status(400).json({ error: "Bad request", message: "type must be file, link, text, or github" });
      return;
    }
    try {
      await pool.request()
        .input("taskId", mssql.Int, taskId)
        .input("userId", mssql.Int, userId)
        .input("type", mssql.NVarChar, type)
        .input("content", mssql.NVarChar, content)
        .input("fileName", mssql.NVarChar, fileName || null)
        .query(`INSERT INTO task_submissions (task_id, user_id, type, content, file_name)
                VALUES (@taskId, @userId, @type, @content, @fileName)`);
    } catch (tableErr: any) {
      try {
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
        await pool.request()
          .input("taskId", mssql.Int, taskId)
          .input("userId", mssql.Int, userId)
          .input("type", mssql.NVarChar, type)
          .input("content", mssql.NVarChar, content)
          .input("fileName", mssql.NVarChar, fileName || null)
          .query(`INSERT INTO task_submissions (task_id, user_id, type, content, file_name)
                  VALUES (@taskId, @userId, @type, @content, @fileName)`);
      } catch (e2: any) {
        res.status(500).json({ error: "Failed to submit", message: e2?.message });
        return;
      }
    }

    try {
      await pool.request()
        .input("id", mssql.Int, taskId)
        .input("status", mssql.NVarChar, "submitted")
        .query("UPDATE tasks SET status = @status WHERE id = @id");
    } catch {}

    const task = await getTaskWithAssignees(taskId);
    let username = "Someone";
    try {
      const userResult = await pool.request().input("uid", mssql.Int, userId).query("SELECT username FROM users WHERE id = @uid");
      username = userResult.recordset[0]?.username || "Someone";
    } catch {}

    try {
      await notify({
        type: "task_approved", title: "Task Submitted",
        message: `${username} submitted task "${task?.title}" (${type})`,
        entityId: taskId, entityType: "task", notifyManagers: true, excludeUserId: userId,
      });
    } catch {}

    res.status(201).json({ success: true, message: "Task submitted successfully" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id/submissions", async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id);
    const result = await pool.request()
      .input("tid", mssql.Int, taskId)
      .query(`SELECT ts.*, u.username AS submitter_username FROM task_submissions ts
              LEFT JOIN users u ON ts.user_id = u.id WHERE ts.task_id = @tid ORDER BY ts.id DESC`);
    const submissions = result.recordset.map((s: any) => ({
      id: s.id, taskId: g(s, "task_id"), userId: g(s, "user_id"),
      submitterUsername: g(s, "submitter_username") || "", type: s.type,
      content: s.content, fileName: g(s, "file_name"), createdAt: g(s, "created_at"),
    }));
    res.json(submissions);
  } catch {
    res.json([]);
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM tasks WHERE id = @id");
    res.json({ success: true, message: "Task deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
