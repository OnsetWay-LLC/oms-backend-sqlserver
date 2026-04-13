import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRows } from "../../lib/db/index";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const result = await pool.request().input("uid", mssql.Int, userId)
      .query("SELECT TOP 50 * FROM notifications WHERE recipient_id = @uid ORDER BY id DESC");
    res.json(mapRows(result.recordset));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/unread-count", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const result = await pool.request().input("uid", mssql.Int, userId)
      .query("SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_id = @uid AND is_read = 0");
    res.json({ count: result.recordset[0]?.cnt ?? 0 });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/read-all", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    await pool.request().input("uid", mssql.Int, userId)
      .query("UPDATE notifications SET is_read = 1 WHERE recipient_id = @uid");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/clear-all", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    await pool.request().input("uid", mssql.Int, userId)
      .query("DELETE FROM notifications WHERE recipient_id = @uid");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id/read", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    await pool.request().input("id", mssql.Int, id).input("uid", mssql.Int, userId)
      .query("UPDATE notifications SET is_read = 1 WHERE id = @id AND recipient_id = @uid");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const userId = req.session?.userId;
    if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
    await pool.request().input("id", mssql.Int, id).input("uid", mssql.Int, userId)
      .query("DELETE FROM notifications WHERE id = @id AND recipient_id = @uid");
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
