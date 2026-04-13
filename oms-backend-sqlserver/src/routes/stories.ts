import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRow, mapRows } from "../../lib/db/index";
import { notify, getQaUsers } from "../lib/notify";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (!row) return undefined;
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

async function getStoryWithDetails(storyId: number) {
  const sResult = await pool.request()
    .input("id", mssql.Int, storyId)
    .query("SELECT TOP 1 * FROM stories WHERE id = @id");
  if (!sResult.recordset.length) return null;
  const story = mapRow(sResult.recordset[0]);
  const title = (story.summary as string) || (story.title as string) || "";

  let assignees: any[] = [];
  try {
    const aResult = await pool.request()
      .input("sid", mssql.Int, storyId)
      .query("SELECT u.* FROM story_assignees sa INNER JOIN users u ON sa.user_id = u.id WHERE sa.story_id = @sid");
    assignees = mapRows(aResult.recordset);
  } catch {}

  let epic = null;
  if (story.epicId) {
    try {
      const eResult = await pool.request()
        .input("eid", mssql.Int, story.epicId as number)
        .query("SELECT TOP 1 * FROM epics WHERE id = @eid");
      if (eResult.recordset.length) {
        const cResult = await pool.request()
          .input("eid", mssql.Int, story.epicId as number)
          .query("SELECT COUNT(*) AS cnt FROM stories WHERE epic_id = @eid");
        epic = { ...mapRow(eResult.recordset[0]), storiesCount: cResult.recordset[0].cnt };
      }
    } catch {}
  }
  return { ...story, title, assignees, epic };
}

router.get("/", async (req: Request, res: Response) => {
  try {
    const { epicId, sprintId, projectId, backlog, status } = req.query;
    const conditions: string[] = [];
    const r = pool.request();
    if (epicId) { conditions.push("epic_id = @epicId"); r.input("epicId", mssql.Int, parseInt(epicId as string)); }
    if (sprintId && sprintId !== "null") { conditions.push("sprint_id = @sprintId"); r.input("sprintId", mssql.Int, parseInt(sprintId as string)); }
    if (sprintId === "null") { conditions.push("sprint_id IS NULL"); }
    if (projectId) { conditions.push("project_id = @projectId"); r.input("projectId", mssql.Int, parseInt(projectId as string)); }
    if (backlog === "true") conditions.push("sprint_id IS NULL");
    if (backlog === "false") conditions.push("sprint_id IS NOT NULL");
    if (status && status !== "all") { conditions.push("status = @status"); r.input("status", mssql.NVarChar, status as string); }
    const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
    const result = await r.query("SELECT * FROM stories" + where);
    const stories = await Promise.all(result.recordset.map((s: any) => getStoryWithDetails(s.id)));
    res.json(stories.filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const summary = req.body.summary || req.body.title;
    const { description, priority, storyPoints, epicId, projectId, sprintId, githubUrl, assigneeIds } = req.body;
    if (!summary || !projectId) {
      res.status(400).json({ error: "Bad request", message: "Title/summary and projectId required" });
      return;
    }
    let storyId = "ST-001";
    try {
      const maxResult = await pool.request().query(
        "SELECT ISNULL(MAX(CAST(SUBSTRING(story_id, 4, 10) AS INT)), 0) AS maxNum FROM stories WHERE story_id LIKE 'ST-%'"
      );
      const nextNum = (maxResult.recordset[0]?.maxNum ?? 0) + 1;
      storyId = `ST-${String(nextNum).padStart(3, "0")}`;
    } catch {
      storyId = `ST-${Date.now()}`;
    }

    const result = await pool.request()
      .input("storyId", mssql.NVarChar, storyId)
      .input("summary", mssql.NVarChar, summary)
      .input("description", mssql.NVarChar, description || null)
      .input("priority", mssql.NVarChar, priority || "medium")
      .input("storyPoints", mssql.Int, storyPoints ? parseInt(storyPoints) : null)
      .input("epicId", mssql.Int, epicId ? parseInt(epicId) : null)
      .input("projectId", mssql.Int, parseInt(projectId))
      .input("sprintId", mssql.Int, sprintId ? parseInt(sprintId) : null)
      .input("githubUrl", mssql.NVarChar, githubUrl || null)
      .query(`INSERT INTO stories (story_id, summary, description, priority, story_points, epic_id, project_id, sprint_id, github_url, status)
              OUTPUT INSERTED.*
              VALUES (@storyId, @summary, @description, @priority, @storyPoints, @epicId, @projectId, @sprintId, @githubUrl, 'todo')`);
    const newId = result.recordset[0].id;

    const parsedAssigneeIds: number[] = assigneeIds && Array.isArray(assigneeIds) ? assigneeIds : [];
    for (const uid of parsedAssigneeIds) {
      try {
        await pool.request()
          .input("sid", mssql.Int, newId).input("uid", mssql.Int, uid)
          .query("INSERT INTO story_assignees (story_id, user_id) VALUES (@sid, @uid)");
      } catch {}
    }

    try {
      await notify({
        type: "task_created", title: "Story Created",
        message: `New story "${summary}" (${storyId}) was created`,
        entityId: newId, entityType: "story", notifyManagers: true, excludeUserId: req.session?.userId,
      });
      if (parsedAssigneeIds.length > 0) {
        await notify({
          type: "task_assigned", title: "Story Assigned to You",
          message: `You have been assigned to story "${summary}" (${storyId})`,
          entityId: newId, entityType: "story", recipientIds: parsedAssigneeIds, excludeUserId: req.session?.userId,
        });
      }
    } catch {}

    const r2 = await getStoryWithDetails(newId);
    res.status(201).json(r2);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const result = await getStoryWithDetails(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Story not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const summary = req.body.summary || req.body.title;
    const { description, priority, storyPoints, epicId, sprintId, status, githubUrl, assigneeIds } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (summary) { sets.push("summary = @summary"); r.input("summary", mssql.NVarChar, summary); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (priority) { sets.push("priority = @priority"); r.input("priority", mssql.NVarChar, priority); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (storyPoints !== undefined) { sets.push("story_points = @sp"); r.input("sp", mssql.Int, storyPoints ? parseInt(storyPoints) : null); }
    if (epicId !== undefined) { sets.push("epic_id = @epicId"); r.input("epicId", mssql.Int, epicId ? parseInt(epicId) : null); }
    if (sprintId !== undefined) {
      if (sprintId === null || sprintId === "null") {
        sets.push("sprint_id = NULL");
      } else {
        sets.push("sprint_id = @sprintId"); r.input("sprintId", mssql.Int, parseInt(sprintId));
      }
    }
    if (githubUrl !== undefined) { sets.push("github_url = @ghUrl"); r.input("ghUrl", mssql.NVarChar, githubUrl); }
    if (sets.length > 0) await r.query(`UPDATE stories SET ${sets.join(", ")} WHERE id = @id`);

    if (assigneeIds && Array.isArray(assigneeIds)) {
      try {
        await pool.request().input("sid", mssql.Int, id).query("DELETE FROM story_assignees WHERE story_id = @sid");
        for (const uid of assigneeIds) {
          await pool.request()
            .input("sid", mssql.Int, id).input("uid", mssql.Int, uid)
            .query("INSERT INTO story_assignees (story_id, user_id) VALUES (@sid, @uid)");
        }
      } catch {}
    }

    const result = await getStoryWithDetails(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Story not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const summary = req.body.summary || req.body.title;
    const { description, priority, storyPoints, epicId, sprintId, status, githubUrl, assigneeIds } = req.body;
    const sets: string[] = [];
    const r = pool.request().input("id", mssql.Int, id);
    if (summary) { sets.push("summary = @summary"); r.input("summary", mssql.NVarChar, summary); }
    if (description !== undefined) { sets.push("description = @desc"); r.input("desc", mssql.NVarChar, description); }
    if (priority) { sets.push("priority = @priority"); r.input("priority", mssql.NVarChar, priority); }
    if (status) { sets.push("status = @status"); r.input("status", mssql.NVarChar, status); }
    if (storyPoints !== undefined) { sets.push("story_points = @sp"); r.input("sp", mssql.Int, storyPoints ? parseInt(storyPoints) : null); }
    if (epicId !== undefined) { sets.push("epic_id = @epicId"); r.input("epicId", mssql.Int, epicId ? parseInt(epicId) : null); }
    if (sprintId !== undefined) {
      if (sprintId === null || sprintId === "null") {
        sets.push("sprint_id = NULL");
      } else {
        sets.push("sprint_id = @sprintId"); r.input("sprintId", mssql.Int, parseInt(sprintId));
      }
    }
    if (githubUrl !== undefined) { sets.push("github_url = @ghUrl"); r.input("ghUrl", mssql.NVarChar, githubUrl); }
    if (sets.length > 0) await r.query(`UPDATE stories SET ${sets.join(", ")} WHERE id = @id`);

    if (assigneeIds && Array.isArray(assigneeIds)) {
      try {
        await pool.request().input("sid", mssql.Int, id).query("DELETE FROM story_assignees WHERE story_id = @sid");
        for (const uid of assigneeIds) {
          await pool.request()
            .input("sid", mssql.Int, id).input("uid", mssql.Int, uid)
            .query("INSERT INTO story_assignees (story_id, user_id) VALUES (@sid, @uid)");
        }
      } catch {}
    }

    const actorId = req.session?.userId;

    if (status) {
      try {
        const result = await getStoryWithDetails(id);
        if (!result) { res.status(404).json({ error: "Not found" }); return; }
        const storyName = `"${result.title}" (${result.storyId})`;
        const aIds = (result.assignees as any[]).map((a: any) => a.id);

        if (status === "testing") {
          const qaUsers = await getQaUsers();
          await notify({ type: "moved_to_testing", title: "Story Ready for Testing", message: `Story ${storyName} is ready for QA testing`, entityId: id, entityType: "story", recipientIds: qaUsers.map((q: any) => q.id), excludeUserId: actorId });
        } else if (status === "done") {
          await notify({ type: "task_approved", title: "Story Approved", message: `Story ${storyName} has been marked as Done`, entityId: id, entityType: "story", notifyManagers: true, recipientIds: aIds, excludeUserId: actorId });
        } else {
          await notify({ type: "kanban_action", title: "Story Status Changed", message: `Story ${storyName} moved to ${status.replace("_", " ")}`, entityId: id, entityType: "story", notifyManagers: true, excludeUserId: actorId });
        }
      } catch {}
    }

    if (sprintId !== undefined && !status) {
      try {
        if (sprintId && sprintId !== null && sprintId !== "null") {
          await notify({ type: "task_assigned", title: "Story Added to Sprint", message: `A story was added to your sprint`, entityId: id, entityType: "story", notifyManagers: true, excludeUserId: actorId });
        }
      } catch {}
    }

    const result = await getStoryWithDetails(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Story not found" }); return; }
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.patch("/:id/status", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { status } = req.body;
    if (!status) { res.status(400).json({ error: "Bad request", message: "Status required" }); return; }

    await pool.request()
      .input("id", mssql.Int, id).input("status", mssql.NVarChar, status)
      .query("UPDATE stories SET status = @status WHERE id = @id");
    const result = await getStoryWithDetails(id);
    if (!result) { res.status(404).json({ error: "Not found", message: "Story not found" }); return; }

    try {
      const actorId = req.session?.userId;
      const storyName = `"${result.title}" (${result.storyId})`;
      const aIds = (result.assignees as any[]).map((a: any) => a.id);

      if (status === "testing") {
        const qaUsers = await getQaUsers();
        await notify({ type: "moved_to_testing", title: "Story Ready for Testing", message: `Story ${storyName} is ready for QA testing`, entityId: id, entityType: "story", recipientIds: qaUsers.map((q: any) => q.id), excludeUserId: actorId });
      } else if (status === "done") {
        await notify({ type: "task_approved", title: "Story Approved", message: `Story ${storyName} approved`, entityId: id, entityType: "story", notifyManagers: true, recipientIds: aIds, excludeUserId: actorId });
      } else {
        await notify({ type: "kanban_action", title: "Story Status Changed", message: `Story ${storyName} moved to ${status.replace("_", " ")}`, entityId: id, entityType: "story", notifyManagers: true, excludeUserId: actorId });
      }
    } catch {}

    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await pool.request().input("id", mssql.Int, id).query("DELETE FROM stories WHERE id = @id");
    res.json({ success: true, message: "Story deleted" });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
