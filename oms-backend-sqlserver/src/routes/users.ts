import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { hashPassword } from "../lib/auth";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

router.get("/", async (_req: Request, res: Response) => {
  try {
    const result = await pool.request().query("SELECT * FROM users");
    const users = result.recordset.map((r: any) => {
      const mapped = mapRow(r);
      delete (mapped as any).passwordHash;
      return mapped;
    });
    res.json(users);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const sessionUserId = req.session?.userId;
    if (!sessionUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const callerResult = await pool.request()
      .input("id", mssql.Int, sessionUserId)
      .query("SELECT TOP 1 * FROM users WHERE id = @id");
    if (g(callerResult.recordset[0], "job_position") !== "admin") {
      res.status(403).json({ error: "Forbidden", message: "Only admins can add users" });
      return;
    }
    const { fullName, email, phone, jobPosition, username, password } = req.body;
    if (!fullName || !email || !jobPosition || !username || !password) {
      res.status(400).json({ error: "Bad request", message: "Missing required fields" });
      return;
    }
    const pwHash = await hashPassword(password);
    const result = await pool.request()
      .input("fullName", mssql.NVarChar, fullName)
      .input("email", mssql.NVarChar, email)
      .input("phone", mssql.NVarChar, phone || null)
      .input("jobPosition", mssql.NVarChar, jobPosition)
      .input("username", mssql.NVarChar, username)
      .input("pwHash", mssql.NVarChar, pwHash)
      .query(`INSERT INTO users (full_name, email, phone, job_position, username, password_hash)
              OUTPUT INSERTED.*
              VALUES (@fullName, @email, @phone, @jobPosition, @username, @pwHash)`);
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "user_added")
        .input("desc", mssql.NVarChar, `New user ${fullName} was added as ${jobPosition}`)
        .input("entityId", mssql.Int, result.recordset[0].id)
        .input("userId", mssql.Int, sessionUserId)
        .query(`INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)`);
    } catch {}
    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    res.status(201).json(user);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await pool.request()
      .input("id", mssql.Int, id)
      .query("SELECT TOP 1 * FROM users WHERE id = @id");
    if (!result.recordset.length) {
      res.status(404).json({ error: "Not found", message: "User not found" });
      return;
    }
    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    res.json(user);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { fullName, email, phone, jobPosition, username, password } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (fullName) { sets.push("full_name = @fullName"); r.input("fullName", mssql.NVarChar, fullName); }
    if (email) { sets.push("email = @email"); r.input("email", mssql.NVarChar, email); }
    if (phone !== undefined) { sets.push("phone = @phone"); r.input("phone", mssql.NVarChar, phone || null); }
    if (jobPosition) { sets.push("job_position = @jobPosition"); r.input("jobPosition", mssql.NVarChar, jobPosition); }
    if (username) { sets.push("username = @username"); r.input("username", mssql.NVarChar, username); }
    if (password) { const h = await hashPassword(password); sets.push("password_hash = @pwHash"); r.input("pwHash", mssql.NVarChar, h); }
    if (sets.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    const result = await r.query(`UPDATE users SET ${sets.join(", ")} OUTPUT INSERTED.* WHERE id = @id`);
    if (!result.recordset.length) {
      res.status(404).json({ error: "Not found", message: "User not found" });
      return;
    }
    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    res.json(user);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const sessionUserId = req.session?.userId;
    if (!sessionUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
    const callerResult = await pool.request()
      .input("id", mssql.Int, sessionUserId)
      .query("SELECT TOP 1 * FROM users WHERE id = @id");
    if (g(callerResult.recordset[0], "job_position") !== "admin") {
      res.status(403).json({ error: "Forbidden", message: "Only admins can delete users" });
      return;
    }
    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM users WHERE id = @id");
    res.json({ success: true, message: "User deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
