import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow } from "../../lib/db/index";
import { notify } from "../lib/notify";
import { authenticate } from "../middlewares/auth";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const { storyId, taskId, bugId } = req.query;
    const conditions: string[] = [];
    const r = pool.request();
    if (storyId) { conditions.push("c.story_id = @storyId"); r.input("storyId", mssql.Int, parseInt(storyId as string)); }
    if (taskId)  { conditions.push("c.task_id = @taskId");   r.input("taskId", mssql.Int, parseInt(taskId as string)); }
    if (bugId)   { conditions.push("c.bug_id = @bugId");     r.input("bugId", mssql.Int, parseInt(bugId as string)); }
    const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
    const result = await r.query(`SELECT c.*, u.id AS uid2, u.username AS userUsername FROM comments c LEFT JOIN users u ON c.user_id = u.id${where} ORDER BY c.id`);
    const rows = result.recordset.map((r: any) => ({
      id: r.id, text: r.text, storyId: g(r, "story_id"), taskId: g(r, "task_id"), bugId: g(r, "bug_id"),
      createdAt: g(r, "created_at"), userId: g(r, "user_id"), userName: g(r, "full_name") || g(r, "fullName") || "",
      userPosition: g(r, "job_position") || g(r, "jobPosition") || "", userUsername: r.userUsername || "",
    }));
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", authenticate, async (req: Request, res: Response) => {
  try {
    const { text, storyId, taskId, bugId } = req.body;
    const userId = req.session?.userId;
    if (!text) { res.status(400).json({ error: "Bad request", message: "Comment text required" }); return; }
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    if (!storyId && !taskId && !bugId) {
      res.status(400).json({ error: "Bad request", message: "Must provide storyId, taskId, or bugId" });
      return;
    }
    const result = await pool.request()
      .input("text", mssql.NVarChar, text)
      .input("userId", mssql.Int, userId)
      .input("storyId", mssql.Int, storyId ? parseInt(storyId) : null)
      .input("taskId", mssql.Int, taskId ? parseInt(taskId) : null)
      .input("bugId", mssql.Int, bugId ? parseInt(bugId) : null)
      .query(`INSERT INTO comments (text, user_id, story_id, task_id, bug_id)
              OUTPUT INSERTED.*
              VALUES (@text, @userId, @storyId, @taskId, @bugId)`);
    const row = result.recordset[0];

    const entityType = storyId ? "story" : taskId ? "task" : "bug";
    const entityId = storyId ? parseInt(storyId) : taskId ? parseInt(taskId) : parseInt(bugId!);
    await notify({
      type: "comment_added", title: "New Comment",
      message: `A comment was added to a ${entityType}`,
      entityId, entityType, notifyManagers: true, excludeUserId: userId,
    });

    const uResult = await pool.request().input("uid", mssql.Int, userId).query("SELECT * FROM users WHERE id = @uid");
    const user = uResult.recordset[0] || {};
    res.status(201).json({
      id: row.id, text: row.text, storyId: g(row, "story_id"), taskId: g(row, "task_id"), bugId: g(row, "bug_id"),
      createdAt: g(row, "created_at"), userId, userName: g(user, "full_name") || "",
      userPosition: g(user, "job_position") || "", userUsername: user.username || "",
    });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const userId = req.session?.userId;
    const result = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM comments WHERE id = @id");
    if (!result.recordset.length) { res.status(404).json({ error: "Not found" }); return; }
    const isAuthor = g(result.recordset[0], "user_id") === userId;
    if (!isAuthor) {
      const userResult = await pool.request().input("uid", mssql.Int, userId!).query("SELECT TOP 1 * FROM users WHERE id = @uid");
      if (!userResult.recordset.length || g(userResult.recordset[0], "job_position") !== "admin") {
        res.status(403).json({ error: "Forbidden" }); return;
      }
    }
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM comments WHERE id = @id");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
