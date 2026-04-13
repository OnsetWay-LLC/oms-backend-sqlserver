import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";
import { authenticate, requireRole } from "../middlewares/auth";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

/**
 * Check if user is authorized to access project
 * - Admin can access all
 * - Product Owner can access all
 * - Others only if they are members
 */
async function canAccessProject(userId: number, projectId: number): Promise<boolean> {
  try {
    const userResult = await pool.request()
      .input("id", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @id");
    
    if (!userResult.recordset.length) return false;
    
    const jobPosition = userResult.recordset[0].job_position;
    if (jobPosition === "admin" || jobPosition === "product_owner") return true;
    
    // Check if user is a member
    const memberResult = await pool.request()
      .input("pid", mssql.Int, projectId)
      .input("uid", mssql.Int, userId)
      .query("SELECT 1 FROM project_members WHERE project_id = @pid AND user_id = @uid");
    
    return memberResult.recordset.length > 0;
  } catch (e: any) {
    logger.error({ error: e?.message }, "Error checking project access");
    return false;
  }
}

/**
 * Check if user is owner or admin
 */
async function isProjectOwnerOrAdmin(userId: number, projectId: number): Promise<boolean> {
  try {
    const userResult = await pool.request()
      .input("id", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @id");
    
    if (!userResult.recordset.length) return false;
    
    const jobPosition = userResult.recordset[0].job_position;
    if (jobPosition === "admin") return true;
    
    const projectResult = await pool.request()
      .input("pid", mssql.Int, projectId)
      .query("SELECT TOP 1 created_by_id FROM projects WHERE id = @pid");
    
    if (!projectResult.recordset.length) return false;
    return projectResult.recordset[0].created_by_id === userId;
  } catch (e: any) {
    logger.error({ error: e?.message }, "Error checking project ownership");
    return false;
  }
}

async function getProjectWithMembers(projectId: number) {
  const pResult = await pool.request()
    .input("id", mssql.Int, projectId)
    .query("SELECT TOP 1 * FROM projects WHERE id = @id");
  if (!pResult.recordset.length) return null;
  const project = mapRow(pResult.recordset[0]);

  let members: any[] = [];
  try {
    const mResult = await pool.request()
      .input("pid", mssql.Int, projectId)
      .query("SELECT u.* FROM project_members pm INNER JOIN users u ON pm.user_id = u.id WHERE pm.project_id = @pid");
    members = mapRows(mResult.recordset);
    members.forEach(m => delete (m as any).passwordHash);
  } catch {}
  return { ...project, members };
}

/**
 * GET /api/projects
 * List projects based on user role
 * - Admin/PO: all projects
 * - Others: only assigned projects
 */
router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;  // ✅ non-null after authenticate middleware

    // Get user role
    const userResult = await pool.request()
      .input("id", mssql.Int, userId)
      .query("SELECT TOP 1 job_position FROM users WHERE id = @id");
    
    if (!userResult.recordset.length) {
      res.json([]);
      return;
    }

    const jobPosition = userResult.recordset[0].job_position;
    let projectIds: number[];

    if (jobPosition === "admin" || jobPosition === "product_owner") {
      // Get all projects
      const r = await pool.request().query("SELECT id FROM projects");
      projectIds = r.recordset.map((row: any) => row.id);
    } else {
      // Get only assigned projects
      const r = await pool.request()
        .input("uid", mssql.Int, userId)
        .query("SELECT DISTINCT project_id FROM project_members WHERE user_id = @uid");
      projectIds = r.recordset.map((row: any) => row.project_id);
    }

    if (projectIds.length === 0) {
      res.json([]);
      return;
    }

    const result = await Promise.all(projectIds.map((id) => getProjectWithMembers(id)));
    res.json(result.filter(Boolean));
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to list projects");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/projects
 * Create new project (Admin and Product Owner only)
 */
router.post("/", authenticate, requireRole("admin", "product_owner"), async (req: Request, res: Response) => {
  try {
    if (!req.userId) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const { name, description, duration, startDate, endDate, githubUrl, memberIds } = req.body;
    if (!name || name.trim().length === 0) {
      res.status(400).json({ error: "Bad request", message: "Name is required" });
      return;
    }

    let calcDuration = duration ? parseInt(duration) : null;
    let calcEndDate = endDate || null;

    if (!calcDuration && startDate && calcEndDate) {
      const days = Math.ceil((new Date(calcEndDate).getTime() - new Date(startDate).getTime()) / (1000 * 60 * 60 * 24));
      calcDuration = Math.max(1, Math.ceil(days / 7));
    } else if (calcDuration && startDate && !calcEndDate) {
      const end = new Date(startDate);
      end.setDate(end.getDate() + calcDuration * 7);
      calcEndDate = end.toISOString().split("T")[0];
    }

    let result: any;  // ✅ Define result before using it
    try {
      result = await pool.request()
        .input("name", mssql.NVarChar, name.trim())
        .input("description", mssql.NVarChar, description || null)
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .input("createdById", mssql.Int, req.userId!)
        .input("status", mssql.NVarChar, "active")
        .query(`INSERT INTO projects (name, description, duration, start_date, end_date, github_url, created_by_id, status)
                OUTPUT INSERTED.*
                VALUES (@name, @description, @duration, @startDate, @endDate, @githubUrl, @createdById, @status)`);
    } catch {
      result = await pool.request()
        .input("name", mssql.NVarChar, name.trim())
        .input("description", mssql.NVarChar, description || null)
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .input("createdById", mssql.Int, req.userId!)
        .query(`INSERT INTO projects (name, description, duration, start_date, end_date, github_url, created_by_id)
                OUTPUT INSERTED.*
                VALUES (@name, @description, @duration, @startDate, @endDate, @githubUrl, @createdById)`);
    }
    const projectId = result.recordset[0].id;

    if (memberIds && Array.isArray(memberIds) && memberIds.length > 0) {
      try {
        for (const uid of memberIds) {
          await pool.request()
            .input("pid", mssql.Int, projectId)
            .input("uid", mssql.Int, uid)
            .query("INSERT INTO project_members (project_id, user_id) VALUES (@pid, @uid)");
        }
        await notify({
          type: "added_to_project",
          title: "Added to Project",
          message: `You have been added to project "${name}"`,
          entityId: projectId,
          entityType: "project",
          recipientIds: memberIds,
          excludeUserId: req.userId,
        });
      } catch {}
    }

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "project_created")
        .input("desc", mssql.NVarChar, `Project "${name}" was created`)
        .input("entityId", mssql.Int, projectId)
        .input("userId", mssql.Int, req.userId!)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    logger.info({ userId: req.userId!, projectId, name }, "Project created");
    const r = await getProjectWithMembers(projectId);
    res.status(201).json(r);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to create project");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * GET /api/projects/:id
 * Get project by ID (authenticated users only, with access check)
 */
router.get("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const canAccess = await canAccessProject(req.userId!, id);  // ✅ non-null after authenticate
    
    if (!canAccess) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "You do not have access to this project" 
      });
      return;
    }

    const result = await getProjectWithMembers(id);
    if (!result) {
      res.status(404).json({ error: "Not found", message: "Project not found" });
      return;
    }
    res.json(result);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to get project");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * PUT /api/projects/:id
 * Update project (Owner, Admin, and Product Owner only)
 */
router.put("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    if (!req.userId) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const id = parseInt(req.params.id);
    
    // Check authorization
    const isOwner = await isProjectOwnerOrAdmin(req.userId, id);
    if (!isOwner) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "Only project owner or admin can update this project" 
      });
      return;
    }

    const { name, description, duration, startDate, endDate, status, githubUrl, memberIds } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);

    if (name && name.trim().length > 0) {
      sets.push("name = @name");
      r.input("name", mssql.NVarChar, name.trim());
    }
    if (description !== undefined) {
      sets.push("description = @desc");
      r.input("desc", mssql.NVarChar, description || null);
    }
    if (endDate !== undefined) {
      sets.push("end_date = @endDate");
      r.input("endDate", mssql.NVarChar, endDate || null);
    }
    if (duration) {
      sets.push("duration = @duration");
      r.input("duration", mssql.Int, parseInt(duration));
      if (startDate && !endDate) {
        const end = new Date(startDate);
        end.setDate(end.getDate() + parseInt(duration) * 7);
        sets.push("end_date = @calcEndDate");
        r.input("calcEndDate", mssql.NVarChar, end.toISOString().split("T")[0]);
      }
    }
    if (startDate !== undefined) {
      sets.push("start_date = @startDate");
      r.input("startDate", mssql.NVarChar, startDate || null);
    }
    if (status && ["active", "completed", "on_hold"].includes(status)) {
      sets.push("status = @status");
      r.input("status", mssql.NVarChar, status);
    }
    if (githubUrl !== undefined) {
      sets.push("github_url = @ghUrl");
      r.input("ghUrl", mssql.NVarChar, githubUrl || null);
    }

    if (sets.length > 0) {
      try {
        await r.query(`UPDATE projects SET ${sets.join(", ")} WHERE id = @id`);
      } catch (e) {
        const safeSets = sets.filter(s => !s.startsWith("status"));
        if (safeSets.length > 0) {
          await pool.request().input("id", mssql.Int, id).query(`UPDATE projects SET ${safeSets.join(", ")} WHERE id = @id`);
        }
      }
    }

    if (memberIds && Array.isArray(memberIds)) {
      try {
        await pool.request()
          .input("pid", mssql.Int, id)
          .query("DELETE FROM project_members WHERE project_id = @pid");
        
        for (const uid of memberIds) {
          await pool.request()
            .input("pid", mssql.Int, id)
            .input("uid", mssql.Int, uid)
            .query("INSERT INTO project_members (project_id, user_id) VALUES (@pid, @uid)");
        }
      } catch {}
    }

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "project_updated")
        .input("desc", mssql.NVarChar, `Project #${id} was updated`)
        .input("entityId", mssql.Int, id)
        .input("userId", mssql.Int, req.userId!)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    logger.info({ userId: req.userId!, projectId: id }, "Project updated");
    const result = await getProjectWithMembers(id);
    if (!result) {
      res.status(404).json({ error: "Not found", message: "Project not found" });
      return;
    }
    res.json(result);
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to update project");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * DELETE /api/projects/:id
 * Delete project (Owner and Admin only)
 */
router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    if (!req.userId) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const id = parseInt(req.params.id);
    
    // Check authorization
    const isOwner = await isProjectOwnerOrAdmin(req.userId!, id);  // ✅ non-null after middleware
    if (!isOwner) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "Only project owner or admin can delete this project" 
      });
      return;
    }

    const delResult = await pool.request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM projects WHERE id = @id");
    
    if (delResult.rowsAffected[0] === 0) {
      res.status(404).json({ error: "Not found", message: "Project not found" });
      return;
    }

    try {
      await pool.request()
        .input("type", mssql.NVarChar, "project_deleted")
        .input("desc", mssql.NVarChar, `Project #${id} was deleted`)
        .input("entityId", mssql.Int, id)
        .input("userId", mssql.Int, req.userId!)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}

    logger.info({ userId: req.userId!, projectId: id }, "Project deleted");
    res.json({ success: true, message: "Project deleted" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to delete project");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * GET /api/projects/:id/members
 * Get project members (access check required)
 */
router.get("/:id/members", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    
    const canAccess = await canAccessProject(req.userId!, id);  // ✅ non-null after authenticate
    if (!canAccess) {
      res.status(403).json({ error: "Forbidden", message: "You do not have access to this project" });
      return;
    }

    const result = await pool.request()
      .input("pid", mssql.Int, id)
      .query("SELECT u.* FROM project_members pm INNER JOIN users u ON pm.user_id = u.id WHERE pm.project_id = @pid");
    
    const members = mapRows(result.recordset);
    members.forEach(m => delete (m as any).passwordHash);
    res.json(members);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * POST /api/projects/:id/members
 * Add member to project (Project owner, Admin, PO only)
 */
router.post("/:id/members", authenticate, async (req: Request, res: Response) => {
  try {
    if (!req.userId) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const projectId = parseInt(req.params.id);
    const { userId } = req.body;

    if (!userId) {
      res.status(400).json({ error: "Bad request", message: "userId is required" });
      return;
    }

    // Check authorization
    const isOwner = await isProjectOwnerOrAdmin(req.userId!, projectId);  // ✅ non-null after middleware
    if (!isOwner) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "Only project owner or admin can add members" 
      });
      return;
    }

    // Check if user already exists
    const existResult = await pool.request()
      .input("pid", mssql.Int, projectId)
      .input("uid", mssql.Int, userId)
      .query("SELECT 1 FROM project_members WHERE project_id = @pid AND user_id = @uid");
    
    if (existResult.recordset.length > 0) {
      res.status(400).json({ error: "Bad request", message: "User is already a member" });
      return;
    }

    await pool.request()
      .input("pid", mssql.Int, projectId)
      .input("uid", mssql.Int, userId)
      .query("INSERT INTO project_members (project_id, user_id) VALUES (@pid, @uid)");

    logger.info({ userId: req.userId!, projectId, memberId: userId }, "Member added to project");
    res.json({ success: true, message: "Member added" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to add member");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

/**
 * DELETE /api/projects/:id/members/:userId
 * Remove member from project (Project owner, Admin, PO only)
 */
router.delete("/:id/members/:userId", authenticate, async (req: Request, res: Response) => {
  try {
    if (!req.userId) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const projectId = parseInt(req.params.id);
    const userId = parseInt(req.params.userId);

    // Check authorization
    const isOwner = await isProjectOwnerOrAdmin(req.userId!, projectId);  // ✅ non-null after middleware
    if (!isOwner) {
      res.status(403).json({ 
        error: "Forbidden", 
        message: "Only project owner or admin can remove members" 
      });
      return;
    }

    const delResult = await pool.request()
      .input("pid", mssql.Int, projectId)
      .input("uid", mssql.Int, userId)
      .query("DELETE FROM project_members WHERE project_id = @pid AND user_id = @uid");
    
    if (delResult.rowsAffected[0] === 0) {
      res.status(404).json({ error: "Not found", message: "Member not found in project" });
      return;
    }

    logger.info({ userId: req.userId!, projectId, memberId: userId }, "Member removed from project");
    res.json({ success: true, message: "Member removed" });
  } catch (e: any) {
    logger.error({ error: e?.message }, "Failed to remove member");
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
