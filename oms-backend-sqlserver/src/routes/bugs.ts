import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  try {
    const storyId = req.query.storyId ? parseInt(req.query.storyId as string) : undefined;
    const r = pool.request();
    let q = "SELECT * FROM bugs";
    if (storyId) { q += " WHERE story_id = @sid"; r.input("sid", mssql.Int, storyId); }
    const result = await r.query(q);
    res.json(mapRows(result.recordset));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const { summary, description, storyId } = req.body;
    if (!summary || !storyId) {
      res.status(400).json({ error: "Bad request", message: "Summary and storyId required" });
      return;
    }
    const sid = parseInt(storyId);
    const result = await pool.request()
      .input("summary", mssql.NVarChar, summary)
      .input("description", mssql.NVarChar, description || null)
      .input("storyId", mssql.Int, sid)
      .input("reportedById", mssql.Int, req.session?.userId || null)
      .query(`INSERT INTO bugs (summary, description, story_id, reported_by_id)
              OUTPUT INSERTED.*
              VALUES (@summary, @description, @storyId, @reportedById)`);
    const bug = mapRow(result.recordset[0]);

    try {
      await pool.request().input("sid", mssql.Int, sid)
        .query("UPDATE stories SET has_bugs = 1, status = 'todo' WHERE id = @sid");
    } catch {}

    try {
      await pool.request()
        .input("sid", mssql.Int, sid)
        .input("userId", mssql.Int, req.session?.userId || null)
        .input("text", mssql.NVarChar, description ? `Bug reported: ${summary}\n\n${description}` : `Bug reported: ${summary}`)
        .query("INSERT INTO comments (story_id, user_id, text) VALUES (@sid, @userId, @text)");
    } catch {}

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "bug_reported")
        .input("desc", mssql.NVarChar, `Bug "${summary}" was reported`)
        .input("entityId", mssql.Int, result.recordset[0].id)
        .input("userId", mssql.Int, req.session?.userId || null)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    try {
      const assigneeResult = await pool.request().input("sid", mssql.Int, sid)
        .query("SELECT user_id FROM story_assignees WHERE story_id = @sid");
      const assigneeIds = assigneeResult.recordset.map((r: any) => r.user_id);
      await notify({
        type: "bug_reported", title: "Bug Reported",
        message: `Bug reported on story: "${summary}".`,
        entityId: sid, entityType: "story", recipientIds: assigneeIds, notifyManagers: true, excludeUserId: req.session?.userId,
      });
    } catch {}

    res.status(201).json(bug);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { summary, description, status } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (summary) { sets.push("summary = @summary"); r.input("summary", mssql.NVarChar, summary); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (sets.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    const result = await r.query(`UPDATE bugs SET ${sets.join(", ")} OUTPUT INSERTED.* WHERE id = @id`);
    if (!result.recordset.length) { res.status(404).json({ error: "Not found", message: "Bug not found" }); return; }
    const bug = mapRow(result.recordset[0]);

    if (status === "resolved") {
      try {
        const storyIdVal = result.recordset[0].story_id || result.recordset[0].storyId;
        const openBugs = await pool.request().input("sid", mssql.Int, storyIdVal)
          .query("SELECT id, status FROM bugs WHERE story_id = @sid");
        const hasOpen = openBugs.recordset.some((b: any) => b.status !== "resolved");
        if (!hasOpen) {
          await pool.request().input("sid", mssql.Int, storyIdVal)
            .query("UPDATE stories SET has_bugs = 0 WHERE id = @sid");
        }
      } catch {}
    }
    res.json(bug);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM bugs WHERE id = @id");
    res.json({ success: true, message: "Bug deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
