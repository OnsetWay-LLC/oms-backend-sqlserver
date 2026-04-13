import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow } from "../../lib/db/index";
import { authenticate, requireRole, canAccessEpic } from "../middlewares/auth";

const router: IRouter = Router();

async function getEpicWithCount(epicId: number) {
  const eResult = await pool.request()
    .input("id", mssql.Int, epicId)
    .query("SELECT TOP 1 * FROM epics WHERE id = @id");
  if (!eResult.recordset.length) return null;
  const cResult = await pool.request()
    .input("eid", mssql.Int, epicId)
    .query("SELECT COUNT(*) AS cnt FROM stories WHERE epic_id = @eid");
  return { ...mapRow(eResult.recordset[0]), storiesCount: cResult.recordset[0].cnt };
}

// Get all epics
router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const projectId = req.query.projectId ? parseInt(req.query.projectId as string) : undefined;
    const r = pool.request();
    let q = "SELECT * FROM epics";
    if (projectId) { q += " WHERE project_id = @pid"; r.input("pid", mssql.Int, projectId); }
    const result = await r.query(q);
    const epics = await Promise.all(result.recordset.map((e: any) => getEpicWithCount(e.id)));
    res.json(epics.filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Create epic - only PO or admin
router.post("/", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check access
    const hasAccess = await canAccessEpic(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can create epics" });
      return;
    }

    const { name, summary, projectId } = req.body;
    if (!name || !projectId) {
      res.status(400).json({ error: "Bad request", message: "Name and projectId required" });
      return;
    }

    const countResult = await pool.request().query("SELECT COUNT(*) AS cnt FROM epics");
    const epicId = `EP-${String((countResult.recordset[0]?.cnt ?? 0) + 1).padStart(3, "0")}`;
    const result = await pool.request()
      .input("name", mssql.NVarChar, name)
      .input("summary", mssql.NVarChar, summary || null)
      .input("projectId", mssql.Int, parseInt(projectId))
      .input("epicId", mssql.NVarChar, epicId)
      .query(`INSERT INTO epics (name, summary, project_id, epic_id)
              OUTPUT INSERTED.*
              VALUES (@name, @summary, @projectId, @epicId)`);
    const r2 = await getEpicWithCount(result.recordset[0].id);
    res.status(201).json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Get single epic
router.get("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await getEpicWithCount(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Epic not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Update epic - only PO or admin
router.put("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check access
    const hasAccess = await canAccessEpic(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can update epics" });
      return;
    }

    const id = parseInt(req.params.id);
    const { name, summary } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (name) { sets.push("name = @name"); r.input("name", mssql.NVarChar, name); }
    if (summary !== undefined) { sets.push("summary = @summary"); r.input("summary", mssql.NVarChar, summary); }
    if (sets.length > 0) await r.query(`UPDATE epics SET ${sets.join(", ")} WHERE id = @id`);
    const result = await getEpicWithCount(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Epic not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Delete epic - only admin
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
      res.status(403).json({ error: "Forbidden", message: "Only admins can delete epics" });
      return;
    }

    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM epics WHERE id = @id");
    res.json({ success: true, message: "Epic deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
