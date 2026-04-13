import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { authenticate, canAccessSubtask, canAccessStory, canAccessEpic } from "../middlewares/auth";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

async function attachAssignees(subtaskIds: number[]) {
  if (subtaskIds.length === 0) return {} as Record<number, Array<{ id: number; fullName: string }>>;
  try {
    const result = await pool.request().query(`
      SELECT sa.*, u.* FROM subtask_assignees sa INNER JOIN users u ON sa.user_id = u.id
      WHERE sa.subtask_id IN (${subtaskIds.join(",")})
    `);
    const map: Record<number, Array<{ id: number; fullName: string }>> = {};
    for (const r of result.recordset) {
      const sid = g(r, "subtask_id");
      if (!map[sid]) map[sid] = [];
      map[sid].push({ id: g(r, "user_id"), fullName: g(r, "full_name") || "" });
    }
    return map;
  } catch {
    return {} as Record<number, Array<{ id: number; fullName: string }>>;
  }
}

router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const { storyId } = req.query;
    if (!storyId) { res.status(400).json({ error: "Bad request", message: "storyId required" }); return; }
    
    // Check story access
    const hasAccess = await canAccessStory(req.userId!, parseInt(storyId as string));
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "You do not have access to this story's subtasks" });
      return;
    }

    const result = await pool.request()
      .input("sid", mssql.Int, parseInt(storyId as string))
      .query("SELECT * FROM subtasks WHERE story_id = @sid");
    const subtasks = result.recordset;
    const assigneeMap = await attachAssignees(subtasks.map((s: any) => s.id));
    const rows = subtasks.map((s: any) => ({ ...mapRow(s), assignees: assigneeMap[s.id] ?? [] }));
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", authenticate, async (req: Request, res: Response) => {
  try {
    const { storyId, title, assigneeIds } = req.body as { storyId: number; title: string; assigneeIds?: number[] };
    if (!storyId || !title) { res.status(400).json({ error: "Bad request", message: "storyId and title required" }); return; }

    const hasAccess = await canAccessEpic(req.userId!);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners or Admins can create subtasks" });
      return;
    }

    const result = await pool.request()
      .input("storyId", mssql.Int, Number(storyId))
      .input("title", mssql.NVarChar, title.trim())
      .query(`INSERT INTO subtasks (story_id, title, completed, assignee_id)
              OUTPUT INSERTED.*
              VALUES (@storyId, @title, 0, NULL)`);
    const subtaskId = result.recordset[0].id;
    const ids = Array.isArray(assigneeIds) ? assigneeIds.map(Number).filter(Boolean) : [];
    for (const uid of ids) {
      try {
        await pool.request().input("sid", mssql.Int, subtaskId).input("uid", mssql.Int, uid)
          .query("INSERT INTO subtask_assignees (subtask_id, user_id) VALUES (@sid, @uid)");
      } catch {}
    }
    const assigneeMap = await attachAssignees([subtaskId]);
    res.status(201).json({ ...mapRow(result.recordset[0]), assignees: assigneeMap[subtaskId] ?? [] });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    
    const hasAccess = await canAccessSubtask(req.userId!, id);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "You do not have permission to modify this subtask" });
      return;
    }

    const { completed, title, assigneeIds } = req.body as { completed?: boolean; title?: string; assigneeIds?: number[] };
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (completed !== undefined) { sets.push("completed = @completed"); r.input("completed", mssql.Bit, completed ? 1 : 0); }
    if (title !== undefined) { sets.push("title = @title"); r.input("title", mssql.NVarChar, title); }
    if (sets.length > 0) await r.query(`UPDATE subtasks SET ${sets.join(", ")} WHERE id = @id`);

    if (Array.isArray(assigneeIds)) {
      await pool.request().input("sid", mssql.Int, id).query("DELETE FROM subtask_assignees WHERE subtask_id = @sid");
      const ids = assigneeIds.map(Number).filter(Boolean);
      for (const uid of ids) {
        try {
          await pool.request().input("sid", mssql.Int, id).input("uid", mssql.Int, uid)
            .query("INSERT INTO subtask_assignees (subtask_id, user_id) VALUES (@sid, @uid)");
        } catch {}
      }
    }

    const sResult = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM subtasks WHERE id = @id");
    if (!sResult.recordset.length) { res.status(404).json({ error: "Not found", message: "Subtask not found" }); return; }
    const assigneeMap = await attachAssignees([id]);
    res.json({ ...mapRow(sResult.recordset[0]), assignees: assigneeMap[id] ?? [] });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const hasAccess = await canAccessEpic(req.userId!); // PO or Admin can delete
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners or Admins can delete subtasks" });
      return;
    }
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM subtasks WHERE id = @id");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
