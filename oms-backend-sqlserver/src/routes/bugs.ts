import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";
import { authenticate, isQA } from "../middlewares/auth";
import { isValidBugStatus, VALID_BUG_STATUSES } from "../lib/constants";

const router: IRouter = Router();

const uploadDir = path.join(process.cwd(), "uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${unique}${path.extname(file.originalname)}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
});

router.get("/", authenticate, async (req: Request, res: Response) => {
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

router.post("/", authenticate, upload.single("file"), async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if QA or admin
    const hasAccess = await isQA(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only QA can report bugs" });
      return;
    }

    const { summary, description, storyId } = req.body;
    if (!summary || !storyId) {
      res.status(400).json({ error: "Bad request", message: "Summary and storyId required" });
      return;
    }
    const sid = parseInt(storyId);

    let bugIdStr = "BUG-001";
    try {
      const maxResult = await pool.request().query(
        "SELECT ISNULL(MAX(CAST(SUBSTRING(bug_id, 5, 10) AS INT)), 0) AS maxNum FROM bugs WHERE bug_id LIKE 'BUG-%'"
      );
      const nextNum = (maxResult.recordset[0]?.maxNum ?? 0) + 1;
      bugIdStr = `BUG-${String(nextNum).padStart(3, "0")}`;
    } catch {
      bugIdStr = `BUG-${Date.now()}`;
    }

    // Start transaction or just execute sequential queries
    const result = await pool.request()
      .input("bugId", mssql.NVarChar, bugIdStr)
      .input("summary", mssql.NVarChar, summary)
      .input("description", mssql.NVarChar, description || null)
      .input("storyId", mssql.Int, sid)
      .input("reportedById", mssql.Int, userId)
      .query(`INSERT INTO bugs (bug_id, summary, description, story_id, reported_by_id, status)
              OUTPUT INSERTED.*
              VALUES (@bugId, @summary, @description, @storyId, @reportedById, 'open')`);
    
    if (!result.recordset.length) {
      throw new Error("Failed to create bug");
    }
    
    const bug = mapRow(result.recordset[0]);
    const bugId = result.recordset[0].id;

    // Handle file upload if present
    if (req.file) {
      try {
        await pool.request()
          .input("filename", mssql.NVarChar, req.file.filename)
          .input("originalName", mssql.NVarChar, req.file.originalname)
          .input("fileSize", mssql.Int, req.file.size)
          .input("mimeType", mssql.NVarChar, req.file.mimetype)
          .input("bugId", mssql.Int, bugId)
          .input("uploadedById", mssql.Int, userId)
          .query(`INSERT INTO files (filename, original_name, file_size, mime_type, bug_id, uploaded_by_id)
                  VALUES (@filename, @originalName, @fileSize, @mimeType, @bugId, @uploadedById)`);
      } catch (fileError: any) {
        console.error("Error saving bug attachment:", fileError);
        // We don't fail the whole request if only the file metadata fails, 
        // but in a real app we might want to.
      }
    }

    try {
      await pool.request().input("sid", mssql.Int, sid)
        .query("UPDATE stories SET has_bugs = 1, status = 'todo' WHERE id = @sid");
    } catch (e) {
      console.error("Error updating story status:", e);
    }

    try {
      await pool.request()
        .input("sid", mssql.Int, sid)
        .input("userId", mssql.Int, userId)
        .input("text", mssql.NVarChar, description ? `Bug reported: ${summary}\n\n${description}` : `Bug reported: ${summary}`)
        .query("INSERT INTO comments (story_id, user_id, text) VALUES (@sid, @userId, @text)");
    } catch {}

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "bug_reported")
        .input("desc", mssql.NVarChar, `Bug "${summary}" was reported`)
        .input("entityId", mssql.Int, bugId)
        .input("userId", mssql.Int, userId)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    try {
      const assigneeResult = await pool.request().input("sid", mssql.Int, sid)
        .query("SELECT user_id FROM story_assignees WHERE story_id = @sid");
      const assigneeIds = assigneeResult.recordset.map((r: any) => r.user_id);
      await notify({
        type: "bug_reported", title: "Bug Reported",
        message: `Bug reported on story: "${summary}".`,
        entityId: sid, entityType: "story", recipientIds: assigneeIds, notifyManagers: true, excludeUserId: userId,
      });
    } catch {}

    res.status(201).json(bug);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if QA or admin
    const hasAccess = await isQA(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only QA can update bugs" });
      return;
    }

    const id = parseInt(req.params.id);
    const { summary, description, status } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (summary) { sets.push("summary = @summary"); r.input("summary", mssql.NVarChar, summary); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (status) { 
      if (!isValidBugStatus(status)) {
        res.status(400).json({ error: "Bad request", message: `Invalid status. Valid: ${VALID_BUG_STATUSES.join(', ')}` });
        return;
      }
      sets.push("status = @status"); 
      r.input("status", mssql.NVarChar, status); 
    }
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

router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if admin
    const userResult = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!userResult.recordset.length || userResult.recordset[0].job_position !== 'admin') {
      res.status(403).json({ error: "Forbidden", message: "Only admins can delete bugs" });
      return;
    }

    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM bugs WHERE id = @id");
    res.json({ success: true, message: "Bug deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
