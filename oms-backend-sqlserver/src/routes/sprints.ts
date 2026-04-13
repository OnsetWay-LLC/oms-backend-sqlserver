import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify } from "../lib/notify";
import { authenticate, canAccessSprint } from "../middlewares/auth";
import { isValidSprintStatus, VALID_SPRINT_STATUSES, VALID_SPRINT_DURATIONS } from "../lib/constants";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

async function getSprintWithCount(sprintId: number) {
  const sResult = await pool.request()
    .input("id", mssql.Int, sprintId)
    .query("SELECT TOP 1 * FROM sprints WHERE id = @id");
  if (!sResult.recordset.length) return null;
  let storiesCount = 0;
  try {
    const cResult = await pool.request()
      .input("sid", mssql.Int, sprintId)
      .query("SELECT COUNT(*) AS cnt FROM stories WHERE sprint_id = @sid");
    storiesCount = cResult.recordset[0].cnt;
  } catch {}
  return { ...mapRow(sResult.recordset[0]), storiesCount };
}

router.get("/", authenticate, async (req: Request, res: Response) => {
  try {
    const projectId = req.query.projectId ? parseInt(req.query.projectId as string) : undefined;
    const r = pool.request();
    let q = "SELECT * FROM sprints";
    if (projectId) { q += " WHERE project_id = @pid"; r.input("pid", mssql.Int, projectId); }
    const result = await r.query(q);
    const sprints = await Promise.all(result.recordset.map((s: any) => getSprintWithCount(s.id)));
    res.json(sprints.filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if PO or admin
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can create sprints" });
      return;
    }

    const { name, duration, startDate, endDate, projectId, goal, status } = req.body;
    if (!name || !projectId) {
      res.status(400).json({ error: "Bad request", message: "Name and projectId are required" });
      return;
    }

    // Validate duration
    if (duration && !VALID_SPRINT_DURATIONS.includes(duration)) {
      res.status(400).json({ error: "Bad request", message: `Invalid duration. Valid: ${VALID_SPRINT_DURATIONS.join(', ')} weeks` });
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
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("projectId", mssql.Int, parseInt(projectId))
        .input("goal", mssql.NVarChar, goal || null)
        .input("status", mssql.NVarChar, status || "planned")
        .query(`INSERT INTO sprints (name, duration, start_date, end_date, project_id, goal, status)
                OUTPUT INSERTED.*
                VALUES (@name, @duration, @startDate, @endDate, @projectId, @goal, @status)`);
    } catch {
      result = await pool.request()
        .input("name", mssql.NVarChar, name)
        .input("duration", mssql.Int, calcDuration || null)
        .input("startDate", mssql.NVarChar, startDate || null)
        .input("endDate", mssql.NVarChar, calcEndDate)
        .input("projectId", mssql.Int, parseInt(projectId))
        .query(`INSERT INTO sprints (name, duration, start_date, end_date, project_id)
                OUTPUT INSERTED.*
                VALUES (@name, @duration, @startDate, @endDate, @projectId)`);
    }
    const r2 = await getSprintWithCount(result.recordset[0].id);
    res.status(201).json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id/report", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);

    const sprintResult = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM sprints WHERE id = @id");
    if (!sprintResult.recordset.length) { res.status(404).json({ error: "Not found" }); return; }
    const sprint = mapRow(sprintResult.recordset[0]);
    const projectIdVal = g(sprintResult.recordset[0], "project_id");

    let project = null;
    try {
      const projectResult = await pool.request().input("pid", mssql.Int, projectIdVal).query("SELECT TOP 1 * FROM projects WHERE id = @pid");
      if (projectResult.recordset.length) project = mapRow(projectResult.recordset[0]);
    } catch {}

    let members: any[] = [];
    try {
      const membersResult = await pool.request()
        .input("pid", mssql.Int, projectIdVal)
        .query("SELECT u.* FROM project_members pm INNER JOIN users u ON pm.user_id = u.id WHERE pm.project_id = @pid");
      members = mapRows(membersResult.recordset);
    } catch {}

    const storiesResult = await pool.request().input("sid", mssql.Int, id).query("SELECT * FROM stories WHERE sprint_id = @sid");
    const stories = storiesResult.recordset;
    const storyIds = stories.map((s: any) => s.id);

    let assigneeRows: any[] = [];
    let bugs: any[] = [];
    let subtaskRows: any[] = [];
    if (storyIds.length > 0) {
      const idList = storyIds.join(",");
      try {
        const aResult = await pool.request().query(
          `SELECT sa.*, u.* FROM story_assignees sa LEFT JOIN users u ON sa.user_id = u.id WHERE sa.story_id IN (${idList})`
        );
        assigneeRows = aResult.recordset;
      } catch {}
      try {
        const bResult = await pool.request().query(`SELECT * FROM bugs WHERE story_id IN (${idList})`);
        bugs = bResult.recordset;
      } catch {}
      try {
        const stResult = await pool.request().query(
          `SELECT st.*, u.* FROM subtasks st LEFT JOIN users u ON st.assignee_id = u.id WHERE st.story_id IN (${idList})`
        );
        subtaskRows = stResult.recordset;
      } catch {}
    }

    const epicIds = [...new Set(stories.map((s: any) => g(s, "epic_id")).filter(Boolean))] as number[];
    let epicMap: Record<number, string> = {};
    if (epicIds.length > 0) {
      try {
        const eResult = await pool.request().query(`SELECT id, name FROM epics WHERE id IN (${epicIds.join(",")})`);
        epicMap = Object.fromEntries(eResult.recordset.map((e: any) => [e.id, e.name]));
      } catch {}
    }

    const enrichedStories = stories.map((s: any) => ({
      ...mapRow(s),
      title: s.summary || s.title || "",
      assignees: assigneeRows.filter((a: any) => g(a, "story_id") === s.id).map((a: any) => g(a, "full_name") ?? ""),
      assigneeIds: assigneeRows.filter((a: any) => g(a, "story_id") === s.id).map((a: any) => g(a, "user_id")),
      epicName: g(s, "epic_id") ? epicMap[g(s, "epic_id")] ?? null : null,
      bugs: bugs.filter((b: any) => g(b, "story_id") === s.id).map((b: any) => mapRow(b)),
      bugCount: bugs.filter((b: any) => g(b, "story_id") === s.id).length,
      subtasks: subtaskRows.filter((t: any) => g(t, "story_id") === s.id).map((t: any) => mapRow(t)),
      subtaskCount: subtaskRows.filter((t: any) => g(t, "story_id") === s.id).length,
      subtaskDoneCount: subtaskRows.filter((t: any) => g(t, "story_id") === s.id && t.completed).length,
    }));

    const statusCounts = {
      todo: stories.filter((s: any) => s.status === "todo").length,
      in_progress: stories.filter((s: any) => s.status === "in_progress").length,
      testing: stories.filter((s: any) => s.status === "testing").length,
      done: stories.filter((s: any) => s.status === "done").length,
    };
    const totalPoints = stories.reduce((sum: number, s: any) => sum + (g(s, "story_points") ?? 0), 0);
    const donePoints = stories.filter((s: any) => s.status === "done").reduce((sum: number, s: any) => sum + (g(s, "story_points") ?? 0), 0);

    res.json({
      sprint, project, members,
      stories: enrichedStories,
      statusCounts, totalPoints, donePoints,
      bugCount: bugs.length,
      generatedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await getSprintWithCount(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Sprint not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can modify sprints" });
      return;
    }

    const id = parseInt(req.params.id);
    const { name, duration, startDate, endDate, goal, status } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (name) { sets.push("name = @name"); r.input("name", mssql.NVarChar, name); }
    if (goal !== undefined) { sets.push("goal = @goal"); r.input("goal", mssql.NVarChar, goal); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (endDate !== undefined) { sets.push("end_date = @endDate"); r.input("endDate", mssql.NVarChar, endDate); }
    if (duration) {
      sets.push("duration = @duration"); r.input("duration", mssql.Int, parseInt(duration));
      if (startDate && !endDate) {
        const end = new Date(startDate); end.setDate(end.getDate() + parseInt(duration) * 7);
        sets.push("end_date = @calcEndDate"); r.input("calcEndDate", mssql.NVarChar, end.toISOString().split("T")[0]);
      }
    }
    if (startDate !== undefined) { sets.push("start_date = @startDate"); r.input("startDate", mssql.NVarChar, startDate); }
    if (sets.length > 0) {
      try { await r.query(`UPDATE sprints SET ${sets.join(", ")} WHERE id = @id`); }
      catch {
        const safeSets = sets.filter(s => !s.startsWith("goal") && !s.startsWith("status"));
        if (safeSets.length > 0) {
          const r2 = pool.request().input("id", mssql.Int, id);
          if (name) r2.input("name", mssql.NVarChar, name);
          if (endDate !== undefined) r2.input("endDate", mssql.NVarChar, endDate);
          if (startDate !== undefined) r2.input("startDate", mssql.NVarChar, startDate);
          if (duration) r2.input("duration", mssql.Int, parseInt(duration));
          await r2.query(`UPDATE sprints SET ${safeSets.join(", ")} WHERE id = @id`);
        }
      }
    }
    const result = await getSprintWithCount(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Sprint not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can modify sprints" });
      return;
    }

    const id = parseInt(req.params.id);
    const { name, duration, startDate, endDate, goal, status } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (name) { sets.push("name = @name"); r.input("name", mssql.NVarChar, name); }
    if (goal !== undefined) { sets.push("goal = @goal"); r.input("goal", mssql.NVarChar, goal); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (endDate !== undefined) { sets.push("end_date = @endDate"); r.input("endDate", mssql.NVarChar, endDate); }
    if (startDate !== undefined) { sets.push("start_date = @startDate"); r.input("startDate", mssql.NVarChar, startDate); }
    if (duration) { sets.push("duration = @duration"); r.input("duration", mssql.Int, parseInt(duration)); }
    if (sets.length > 0) {
      try { await r.query(`UPDATE sprints SET ${sets.join(", ")} WHERE id = @id`); }
      catch {
        const safeSets = sets.filter(s => !s.startsWith("goal") && !s.startsWith("status"));
        if (safeSets.length > 0) {
          const r2 = pool.request().input("id", mssql.Int, id);
          if (name) r2.input("name", mssql.NVarChar, name);
          if (endDate !== undefined) r2.input("endDate", mssql.NVarChar, endDate);
          if (startDate !== undefined) r2.input("startDate", mssql.NVarChar, startDate);
          if (duration) r2.input("duration", mssql.Int, parseInt(duration));
          await r2.query(`UPDATE sprints SET ${safeSets.join(", ")} WHERE id = @id`);
        }
      }
    }

    if (status === "active") {
      try {
        const sprintResult = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 name FROM sprints WHERE id = @id");
        const sprintName = sprintResult.recordset[0]?.name || "";
        await notify({
          type: "sprint_started", title: "Sprint Started",
          message: `Sprint "${sprintName}" has started`,
          entityId: id, entityType: "sprint", notifyManagers: true, excludeUserId: req.session?.userId,
        });
      } catch {}
    }

    const result = await getSprintWithCount(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Sprint not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can delete sprints" });
      return;
    }

    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM sprints WHERE id = @id");
    res.json({ success: true, message: "Sprint deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/:id/start", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can start sprints" });
      return;
    }

    const id = parseInt(req.params.id);
    let result: any;
    try {
      result = await pool.request()
        .input("id", mssql.Int, id)
        .query("UPDATE sprints SET status = 'active' OUTPUT INSERTED.* WHERE id = @id");
    } catch {
      result = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM sprints WHERE id = @id");
    }
    if (!result.recordset.length) { res.status(404).json({ error: "Not found", message: "Sprint not found" }); return; }
    const sprintName = result.recordset[0].name;
    try {
      await notify({
        type: "sprint_started", title: "Sprint Started",
        message: `Sprint "${sprintName}" has started`,
        entityId: id, entityType: "sprint", notifyManagers: true, excludeUserId: req.session?.userId,
      });
    } catch {}
    const r2 = await getSprintWithCount(id);
    res.json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/:id/complete", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.userId!;
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can complete sprints" });
      return;
    }

    const id = parseInt(req.params.id);
    try {
      await pool.request().input("sid", mssql.Int, id)
        .query("UPDATE stories SET sprint_id = NULL, status = 'todo' WHERE sprint_id = @sid AND status != 'done'");
    } catch {}
    let result: any;
    try {
      result = await pool.request()
        .input("id", mssql.Int, id)
        .query("UPDATE sprints SET status = 'completed' OUTPUT INSERTED.* WHERE id = @id");
    } catch {
      result = await pool.request().input("id", mssql.Int, id).query("SELECT TOP 1 * FROM sprints WHERE id = @id");
    }
    if (!result.recordset.length) { res.status(404).json({ error: "Not found", message: "Sprint not found" }); return; }
    const sprintName = result.recordset[0].name;
    try {
      await notify({
        type: "sprint_completed", title: "Sprint Completed",
        message: `Sprint "${sprintName}" has been completed`,
        entityId: id, entityType: "sprint", notifyManagers: true, excludeUserId: req.session?.userId,
      });
    } catch {}
    const r2 = await getSprintWithCount(id);
    res.json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/:id/stories", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if PO or admin
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can add stories to sprint" });
      return;
    }

    const id = parseInt(req.params.id);
    const { storyId } = req.body;
    await pool.request()
      .input("sid", mssql.Int, id).input("storyId", mssql.Int, parseInt(storyId))
      .query("UPDATE stories SET sprint_id = @sid, status = 'todo' WHERE id = @storyId");
    res.json({ success: true, message: "Story added to sprint" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Drag & Drop endpoints for Agile board
router.patch("/:id/move-story", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if PO or admin
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can move stories" });
      return;
    }

    const sprintId = parseInt(req.params.id);
    const { storyId, position } = req.body;
    
    if (!storyId || position === undefined) {
      res.status(400).json({ error: "Bad request", message: "storyId and position required" });
      return;
    }

    await pool.request()
      .input("sprintId", mssql.Int, sprintId)
      .input("storyId", mssql.Int, storyId)
      .query("UPDATE stories SET sprint_id = @sprintId WHERE id = @storyId");
    
    res.json({ success: true, message: "Story moved successfully" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

// Move story from sprint to backlog
router.patch("/:id/move-to-backlog", authenticate, async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized", message: "User ID required" });
      return;
    }

    // Check if PO or admin
    const hasAccess = await canAccessSprint(userId);
    if (!hasAccess) {
      res.status(403).json({ error: "Forbidden", message: "Only Product Owners can move stories" });
      return;
    }

    const { storyId } = req.body;
    if (!storyId) {
      res.status(400).json({ error: "Bad request", message: "storyId required" });
      return;
    }

    await pool.request()
      .input("storyId", mssql.Int, storyId)
      .query("UPDATE stories SET sprint_id = NULL, status = 'todo' WHERE id = @storyId");
    
    res.json({ success: true, message: "Story moved to backlog successfully" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
