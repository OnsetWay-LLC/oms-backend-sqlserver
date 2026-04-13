import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { hashPassword } from "../lib/auth";
import { authenticate, requireAdmin, validateRole } from "../middlewares/auth";
import { logger } from "../lib/logger";
import { VALID_ROLES } from "../lib/constants";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

/**
 * GET /api/users
 * List all users (public - filtered list without passwords)
 */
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

/**
 * POST /api/users
 * Create a new user (Admin only)
 */
router.post("/", authenticate, requireAdmin, validateRole, async (req: Request, res: Response) => {
  try {
    const { fullName, email, phone, jobPosition, username, password } = req.body;
    if (!fullName || !email || !jobPosition || !username || !password) {
      res.status(400).json({ error: "Bad request", message: "Missing required fields" });
      return;
    }
    
    // Validate role
    if (!VALID_ROLES.includes(jobPosition)) {
      res.status(400).json({ 
        error: "Bad request", 
        message: `Invalid role. Valid roles: ${VALID_ROLES.join(', ')}` 
      });
      return;
    }

    if (password.length < 6) {
      res.status(400).json({ error: "Bad request", message: "Password must be at least 6 characters" });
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
        .input("type", mssql.NVarChar, "user_created")
        .input("desc", mssql.NVarChar, `User "${username}" (${jobPosition}) created`)
        .input("entityId", mssql.Int, result.recordset[0].id)
        .input("userId", mssql.Int, req.userId)
        .query(`INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)`);
    } catch {}
    
    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    logger.info({ adminId: req.userId, newUserId: result.recordset[0].id, username }, "User created");
    res.status(201).json(user);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to create user");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * GET /api/users/:id
 * Get user by ID (authenticated users only)
 */
router.get("/:id", authenticate, async (req: Request, res: Response) => {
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

/**
 * PUT /api/users/:id
 * Update user (Admin only, or user updating their own data)
 */
router.put("/:id", authenticate, validateRole, async (req: Request, res: Response) => {
  try {
    const targetId = parseInt(req.params.id);
    const userId = req.userId;

    // Get current user role
    const userResult = await pool.request()
      .input("id", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @id");
    
    if (!userResult.recordset.length) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const userRole = userResult.recordset[0].job_position;
    
    // Check permissions: only admin or self
    if (userRole !== "admin" && userId !== targetId) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "You can only update your own profile" 
      });
      return;
    }

    const { fullName, email, phone, jobPosition, username, password } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, targetId);

    if (fullName) { sets.push("full_name = @fullName"); r.input("fullName", mssql.NVarChar, fullName); }
    if (email) { sets.push("email = @email"); r.input("email", mssql.NVarChar, email); }
    if (phone !== undefined) { sets.push("phone = @phone"); r.input("phone", mssql.NVarChar, phone || null); }
    
    // Only admins can change roles
    if (jobPosition) {
      if (userRole !== "admin") {
        res.status(403).json({ error: "Forbidden", message: "Only admins can change roles" });
        return;
      }
      if (!VALID_ROLES.includes(jobPosition)) {
        res.status(400).json({ 
          error: "Bad request", 
          message: `Invalid role. Valid roles: ${VALID_ROLES.join(', ')}` 
        });
        return;
      }
      sets.push("job_position = @jobPosition");
      r.input("jobPosition", mssql.NVarChar, jobPosition);
    }
    
    if (username) { sets.push("username = @username"); r.input("username", mssql.NVarChar, username); }
    if (password) { 
      if (password.length < 6) {
        res.status(400).json({ error: "Bad request", message: "Password must be at least 6 characters" });
        return;
      }
      const h = await hashPassword(password); 
      sets.push("password_hash = @pwHash"); 
      r.input("pwHash", mssql.NVarChar, h); 
    }
    
    if (sets.length === 0) { 
      res.status(400).json({ error: "No fields to update" }); 
      return; 
    }
    
    const result = await r.query(`UPDATE users SET ${sets.join(", ")} OUTPUT INSERTED.* WHERE id = @id`);
    if (!result.recordset.length) {
      res.status(404).json({ error: "Not found", message: "User not found" });
      return;
    }
    
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "user_updated")
        .input("desc", mssql.NVarChar, `User #${targetId} updated`)
        .input("entityId", mssql.Int, targetId)
        .input("userId", mssql.Int, userId)
        .query(`INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)`);
    } catch {}

    const user = mapRow(result.recordset[0]);
    delete (user as any).passwordHash;
    logger.info({ adminId: userId, targetUserId: targetId, fields: Object.keys(sets) }, "User updated");
    res.json(user);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to update user");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * DELETE /api/users/:id
 * Delete user (Admin only)
 */
router.delete("/:id", authenticate, requireAdmin, async (req: Request, res: Response) => {
  try {
    const targetId = parseInt(req.params.id);
    
    // Prevent deleting yourself
    if (req.userId === targetId) {
      res.status(400).json({ error: "Bad request", message: "Cannot delete your own account" });
      return;
    }

    const delResult = await pool.request()
      .input("id", mssql.Int, targetId)
      .query("DELETE FROM users WHERE id = @id");
    
    if (delResult.rowsAffected[0] === 0) {
      res.status(404).json({ error: "Not found", message: "User not found" });
      return;
    }

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "user_deleted")
        .input("desc", mssql.NVarChar, `User #${targetId} deleted`)
        .input("entityId", mssql.Int, targetId)
        .input("userId", mssql.Int, req.userId)
        .query(`INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)`);
    } catch {}

    logger.info({ adminId: req.userId, deletedUserId: targetId }, "User deleted");
    res.json({ success: true, message: "User deleted" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to delete user");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
