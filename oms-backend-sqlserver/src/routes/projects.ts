import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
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
  } catch {}
  return { ...project, members };
}

router.get("/", async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) { res.json([]); return; }

    let isPrivileged = true;
    try {
      const userResult = await pool.request()
        .input("id", mssql.Int, userId)
        .query("SELECT TOP 1 * FROM users WHERE id = @id");
      if (userResult.recordset.length > 0) {
        const jobPosition = g(userResult.recordset[0], "job_position");
        isPrivileged = !jobPosition || jobPosition === "admin" || jobPosition === "product_owner";
      }
    } catch {}

    let projectIds: number[];
    if (isPrivileged) {
      const r = await pool.request().query("SELECT id FROM projects");
      projectIds = r.recordset.map((row: any) => row.id);
    } else {
      try {
        const r = await pool.request()
          .input("uid", mssql.Int, userId)
          .query("SELECT * FROM project_members WHERE user_id = @uid");
        projectIds = r.recordset.map((row: any) => g(row, "project_id"));
      } catch {
        const r = await pool.request().query("SELECT id FROM projects");
        projectIds = r.recordset.map((row: any) => row.id);
      }
    }

    if (projectIds.length === 0) { res.json([]); return; }
    const result = await Promise.all(projectIds.map((id) => getProjectWithMembers(id)));
    res.json(result.filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const { name, description, duration, startDate, endDate, githubUrl, memberIds } = req.body;
    if (!name) {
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

    let result: any;
    try {
      result = await pool.request()
        .input("name", mssql.NVarChar, name)
        .input("description", mssql.NVarChar, description || null)
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .input("status", mssql.NVarChar, "active")
        .query(`INSERT INTO projects (name, description, duration, start_date, end_date, github_url, status)
                OUTPUT INSERTED.*
                VALUES (@name, @description, @duration, @startDate, @endDate, @githubUrl, @status)`);
    } catch {
      result = await pool.request()
        .input("name", mssql.NVarChar, name)
        .input("description", mssql.NVarChar, description || null)
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("githubUrl", mssql.NVarChar, githubUrl || null)
        .query(`INSERT INTO projects (name, description, duration, start_date, end_date, github_url)
                OUTPUT INSERTED.*
                VALUES (@name, @description, @duration, @startDate, @endDate, @githubUrl)`);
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
          type: "added_to_project", title: "Added to Project",
          message: `You have been added to project "${name}"`,
          entityId: projectId, entityType: "task",
          recipientIds: memberIds, excludeUserId: req.session?.userId,
        });
      } catch {}
    }
    try {
      await pool.request()
        .input("type", mssql.NVarChar, "project_created")
        .input("desc", mssql.NVarChar, `Project "${name}" was created`)
        .input("entityId", mssql.Int, projectId)
        .input("userId", mssql.Int, req.session?.userId || null)
        .query("INSERT INTO activity (type, description, entity_id, user_id) VALUES (@type, @desc, @entityId, @userId)");
    } catch {}
    const r = await getProjectWithMembers(projectId);
    res.status(201).json(r);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await getProjectWithMembers(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Project not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { name, description, duration, startDate, endDate, status, githubUrl, memberIds } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (name) { sets.push("name = @name"); r.input("name", mssql.NVarChar, name); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (endDate !== undefined) { sets.push("end_date = @endDate"); r.input("endDate", mssql.NVarChar, endDate); }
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
    if (startDate !== undefined) { sets.push("start_date = @startDate"); r.input("startDate", mssql.NVarChar, startDate); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (githubUrl !== undefined) { sets.push("github_url = @ghUrl"); r.input("ghUrl", mssql.NVarChar, githubUrl); }
    if (sets.length > 0) {
      try { await r.query(`UPDATE projects SET ${sets.join(", ")} WHERE id = @id`); }
      catch {
        const safeSets = sets.filter(s => !s.startsWith("status"));
        if (safeSets.length > 0) await pool.request().input("id", mssql.Int, id).query(`UPDATE projects SET ${safeSets.join(", ")} WHERE id = @id`);
      }
    }

    if (memberIds && Array.isArray(memberIds)) {
      try {
        await pool.request().input("pid", mssql.Int, id).query("DELETE FROM project_members WHERE project_id = @pid");
        for (const uid of memberIds) {
          await pool.request()
            .input("pid", mssql.Int, id).input("uid", mssql.Int, uid)
            .query("INSERT INTO project_members (project_id, user_id) VALUES (@pid, @uid)");
        }
      } catch {}
    }
    const result = await getProjectWithMembers(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Project not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM projects WHERE id = @id");
    res.json({ success: true, message: "Project deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id/members", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await pool.request()
      .input("pid", mssql.Int, id)
      .query("SELECT u.* FROM project_members pm INNER JOIN users u ON pm.user_id = u.id WHERE pm.project_id = @pid");
    res.json(mapRows(result.recordset));
  } catch (e: any) {
    res.json([]);
  }
});

router.post("/:id/members", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { userId } = req.body;
    await pool.request()
      .input("pid", mssql.Int, id).input("uid", mssql.Int, userId)
      .query("INSERT INTO project_members (project_id, user_id) VALUES (@pid, @uid)");
    res.json({ success: true, message: "Member added" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id/members/:userId", async (req: Request, res: Response) => {
  try {
    const projectId = parseInt(req.params.id);
    const userId = parseInt(req.params.userId);
    await pool.request()
      .input("pid", mssql.Int, projectId).input("uid", mssql.Int, userId)
      .query("DELETE FROM project_members WHERE project_id = @pid AND user_id = @uid");
    res.json({ success: true, message: "Member removed" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
