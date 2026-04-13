import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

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

const ALLOWED_TYPES = [
  "application/pdf",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/svg+xml",
];

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) { cb(null, true); }
    else { cb(new Error("Only PDF, Excel, Word, and image files are allowed")); }
  },
});

router.get("/", async (req: Request, res: Response) => {
  try {
    const { taskId, projectId, storyId, bugId } = req.query;
    const r = pool.request();
    let q = "SELECT * FROM files";
    if (bugId) { q += " WHERE bug_id = @bugId"; r.input("bugId", mssql.Int, parseInt(bugId as string)); }
    else if (taskId) { q += " WHERE task_id = @taskId"; r.input("taskId", mssql.Int, parseInt(taskId as string)); }
    else if (projectId) { q += " WHERE project_id = @pid"; r.input("pid", mssql.Int, parseInt(projectId as string)); }
    else if (storyId) { q += " WHERE story_id = @sid"; r.input("sid", mssql.Int, parseInt(storyId as string)); }
    const result = await r.query(q);
    const files = mapRows(result.recordset).map((f: any) => ({ ...f, downloadUrl: `/api/files/${f.id}/download` }));
    res.json(files);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", upload.single("file"), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: "Bad request", message: "File required" }); return; }
    const { taskId, projectId, storyId, bugId } = req.body;
    const result = await pool.request()
      .input("filename", mssql.NVarChar, req.file.filename)
      .input("originalName", mssql.NVarChar, req.file.originalname)
      .input("fileSize", mssql.Int, req.file.size)
      .input("mimeType", mssql.NVarChar, req.file.mimetype)
      .input("taskId", mssql.Int, taskId ? parseInt(taskId) : null)
      .input("projectId", mssql.Int, projectId ? parseInt(projectId) : null)
      .input("storyId", mssql.Int, storyId ? parseInt(storyId) : null)
      .input("bugId", mssql.Int, bugId ? parseInt(bugId) : null)
      .input("uploadedById", mssql.Int, req.session?.userId || null)
      .query(`INSERT INTO files (filename, original_name, file_size, mime_type, task_id, project_id, story_id, bug_id, uploaded_by_id)
              OUTPUT INSERTED.*
              VALUES (@filename, @originalName, @fileSize, @mimeType, @taskId, @projectId, @storyId, @bugId, @uploadedById)`);
    const file = mapRow(result.recordset[0]);
    res.status(201).json({ ...file, downloadUrl: `/api/files/${file.id}/download` });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id/download", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM files WHERE id = @id");
    if (!result.recordset.length) { res.status(404).json({ error: "Not found", message: "File not found" }); return; }
    const file = result.recordset[0];
    const filePath = path.join(uploadDir, file.filename);
    if (!fs.existsSync(filePath)) { res.status(404).json({ error: "Not found", message: "File not found on disk" }); return; }
    res.download(filePath, g(file, "original_name") || file.filename);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 filename FROM files WHERE id = @id");
    if (result.recordset.length) {
      const filePath = path.join(uploadDir, result.recordset[0].filename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM files WHERE id = @id");
    res.json({ success: true, message: "File deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
