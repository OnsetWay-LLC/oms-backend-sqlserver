import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow } from "../../lib/db/index";
import { comparePassword, hashPassword } from "../lib/auth";
import { authenticate } from "../middlewares/auth";
import { logger } from "../lib/logger";

declare module "express-session" {
  interface SessionData {
    userId?: number;
  }
}

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

const router: IRouter = Router();

router.post("/login", async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      res.status(400).json({ error: "Bad request", message: "Username and password required" });
      return;
    }
    const result = await pool.request()
      .input("username", mssql.NVarChar, username)
      .query("SELECT TOP 1 * FROM users WHERE username = @username");
    if (!result.recordset.length) {
      res.status(401).json({ error: "Unauthorized", message: "Invalid credentials" });
      return;
    }
    const row = result.recordset[0];
    const hash = g(row, "password_hash");
    const valid = await comparePassword(password, hash);
    if (!valid) {
      logger.warn({ username }, "Login failed: invalid credentials");
      res.status(401).json({ error: "Unauthorized", message: "Invalid credentials" });
      return;
    }
    req.session.userId = row.id;
    const user = mapRow(row);
    delete (user as any).passwordHash;
    logger.info({ userId: row.id, username }, "User logged in successfully");
    res.json({ user, message: "Login successful" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/logout", (req: Request, res: Response) => {
  const userId = req.session?.userId;
  req.session.destroy(() => {
    logger.info({ userId }, "User logged out");
    res.json({ success: true, message: "Logged out" });
  });
});

router.patch("/change-password", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: "Bad request", message: "currentPassword and newPassword required" });
      return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: "Bad request", message: "New password must be at least 6 characters" });
      return;
    }
    const result = await pool.request()
      .input("id", mssql.Int, userId)
      .query("SELECT TOP 1 * FROM users WHERE id = @id");
    if (!result.recordset.length) { res.status(404).json({ error: "Not found" }); return; }
    const hash = g(result.recordset[0], "password_hash");
    const valid = await comparePassword(currentPassword, hash);
    if (!valid) {
      logger.warn({ userId }, "Change password failed: invalid current password");
      res.status(401).json({ error: "Unauthorized", message: "Current password is incorrect" });
      return;
    }
    const newHash = await hashPassword(newPassword);
    const colName = result.recordset[0].password_hash !== undefined ? "password_hash" : "passwordHash";
    await pool.request()
      .input("id", mssql.Int, userId)
      .input("hash", mssql.NVarChar, newHash)
      .query(`UPDATE users SET ${colName} = @hash WHERE id = @id`);
    logger.info({ userId }, "Password changed successfully");
    res.json({ success: true, message: "Password changed successfully" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/me", authenticate, async (req: Request, res: Response) => {
  try {
    const result = await pool.request()
      .input("id", mssql.Int, req.session.userId)
      .query("SELECT TOP 1 * FROM users WHERE id = @id");
    if (!result.recordset.length) {
      res.status(401).json({ error: "Unauthorized", message: "User not found" });
      return;
    }
    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    res.json(user);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
