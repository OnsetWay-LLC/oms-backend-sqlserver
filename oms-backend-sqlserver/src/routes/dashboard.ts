import { Router, type IRouter, type Request, type Response } from "express";
import { pool, mssql, mapRows } from "../../lib/db/index";
import { authenticate, requireRole } from "../middlewares/auth";

const router: IRouter = Router();

function g(row: any, snake: string): any {
  if (row[snake] !== undefined) return row[snake];
  const camel = snake.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  return row[camel];
}

router.get("/kpis", authenticate, requireRole("admin"), async (_req: Request, res: Response) => {
  try {
    const q = await pool.request().query(`
      SELECT
        (SELECT COUNT(*) FROM projects) AS totalProjects,
        (SELECT COUNT(*) FROM projects WHERE status = 'active') AS activeProjects,
        (SELECT COUNT(*) FROM tasks) AS totalTasks,
        (SELECT COUNT(*) FROM tasks WHERE status = 'completed') AS completedTasks,
        (SELECT COUNT(*) FROM tasks WHERE status = 'pending') AS pendingTasks,
        (SELECT COUNT(*) FROM tasks WHERE status = 'in_progress') AS inProgressTasks,
        (SELECT COUNT(*) FROM users) AS totalUsers,
        (SELECT COUNT(*) FROM stories) AS totalStories,
        (SELECT COUNT(*) FROM stories WHERE status = 'done') AS completedStories,
        (SELECT COUNT(*) FROM stories WHERE status = 'in_progress') AS inProgressStories,
        (SELECT COUNT(*) FROM stories WHERE status = 'testing') AS testingStories,
        (SELECT COUNT(*) FROM sprints WHERE status = 'active') AS activeSprints,
        (SELECT COUNT(*) FROM bugs WHERE status = 'open') AS openBugs,
        (SELECT COUNT(*) FROM bugs WHERE status = 'resolved') AS resolvedBugs
    `);
    const row = q.recordset[0];

    let overdueTasks = 0;
    try {
      const overdueResult = await pool.request().query(
        "SELECT COUNT(*) AS cnt FROM tasks WHERE status != 'completed' AND COALESCE(end_date, endDate) < GETDATE()"
      );
      overdueTasks = overdueResult.recordset[0].cnt;
    } catch {
      try {
        const overdueResult = await pool.request().query(
          "SELECT COUNT(*) AS cnt FROM tasks WHERE status != 'completed' AND endDate < GETDATE()"
        );
        overdueTasks = overdueResult.recordset[0].cnt;
      } catch { }
    }

    res.json({
      totalProjects: row.totalProjects,
      activeProjects: row.activeProjects,
      totalTasks: row.totalTasks,
      completedTasks: row.completedTasks,
      pendingTasks: row.pendingTasks,
      inProgressTasks: row.inProgressTasks,
      overdueTasks,
      totalUsers: row.totalUsers,
      totalStories: row.totalStories,
      completedStories: row.completedStories,
      inProgressStories: row.inProgressStories,
      testingStories: row.testingStories,
      activeSprints: row.activeSprints,
      openBugs: row.openBugs,
      resolvedBugs: row.resolvedBugs,
    });
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/employee-performance", authenticate, requireRole("admin"), async (_req: Request, res: Response) => {
  try {
    const usersResult = await pool.request().query("SELECT * FROM users");
    const now = new Date();

    const result = await Promise.all(
      usersResult.recordset.map(async (user: any) => {
        const taskIdsResult = await pool.request()
          .input("uid", mssql.Int, user.id)
          .query("SELECT * FROM task_assignees WHERE user_id = @uid");
        const taskIds = taskIdsResult.recordset.map((r: any) => g(r, "task_id"));
        let assignedTasks = taskIds.length;
        let completedTasks = 0;
        let overdueTasks = 0;
        if (taskIds.length > 0) {
          const tasksResult = await pool.request().query(`SELECT * FROM tasks WHERE id IN (${taskIds.join(",")})`);
          completedTasks = tasksResult.recordset.filter((t: any) => t.status === "completed").length;
          overdueTasks = tasksResult.recordset.filter(
            (t: any) => t.status !== "completed" && g(t, "end_date") && new Date(g(t, "end_date")) < now
          ).length;
        }
        const performance = assignedTasks > 0 ? Math.round((completedTasks / assignedTasks) * 100) : 0;
        return { userId: user.id, fullName: g(user, "full_name"), jobPosition: g(user, "job_position"), assignedTasks, completedTasks, overdueTasks, performance };
      })
    );
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/project-progress", authenticate, requireRole("admin"), async (_req: Request, res: Response) => {
  try {
    const projectsResult = await pool.request().query("SELECT * FROM projects");

    const result = await Promise.all(
      projectsResult.recordset.map(async (project: any) => {
        const q = await pool.request().input("pid", mssql.Int, project.id).query(`
          SELECT
            (SELECT COUNT(*) FROM stories WHERE project_id = @pid) AS totalStories,
            (SELECT COUNT(*) FROM stories WHERE project_id = @pid AND status = 'done') AS completedStories,
            (SELECT COUNT(*) FROM tasks WHERE project_id = @pid AND status != 'completed') AS openTasks,
            (SELECT COUNT(*) FROM tasks WHERE project_id = @pid AND status = 'completed') AS closedTasks,
            (SELECT COUNT(*) FROM stories WHERE project_id = @pid AND status = 'todo') AS todoStories,
            (SELECT COUNT(*) FROM stories WHERE project_id = @pid AND status = 'in_progress') AS inProgressStories,
            (SELECT COUNT(*) FROM stories WHERE project_id = @pid AND status = 'testing') AS testingStories
        `);
        const r = q.recordset[0];
        const progress = r.totalStories > 0 ? Math.round((r.completedStories / r.totalStories) * 100) : 0;
        return {
          projectId: project.id, projectName: project.name,
          totalStories: r.totalStories, completedStories: r.completedStories,
          openTasks: r.openTasks, closedTasks: r.closedTasks,
          todoStories: r.todoStories, inProgressStories: r.inProgressStories,
          testingStories: r.testingStories,
          progress, status: project.status,
        };
      })
    );
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/recent-activity", authenticate, requireRole("admin"), async (_req: Request, res: Response) => {
  try {
    const result = await pool.request().query("SELECT TOP 20 * FROM activity ORDER BY id DESC");
    const rows = await Promise.all(result.recordset.map(async (r: any) => {
      let userName = "";
      const userId = g(r, "user_id");
      if (userId) {
        try {
          const uResult = await pool.request().input("uid", mssql.Int, userId).query("SELECT * FROM users WHERE id = @uid");
          if (uResult.recordset.length) userName = g(uResult.recordset[0], "full_name") || "";
        } catch {}
      }
      return {
        id: r.id, type: r.type, description: r.description,
        entityId: g(r, "entity_id"), userId, createdAt: g(r, "created_at"),
        userName,
      };
    }));
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

router.get("/employee-kpis", authenticate, requireRole("admin"), async (_req: Request, res: Response) => {
  try {
    const usersResult = await pool.request().query("SELECT * FROM users");
    const now = new Date();

    const result = await Promise.all(
      usersResult.recordset.map(async (user: any) => {
        const taskIdsResult = await pool.request().input("uid", mssql.Int, user.id)
          .query("SELECT * FROM task_assignees WHERE user_id = @uid");
        const taskIds = taskIdsResult.recordset.map((r: any) => g(r, "task_id"));
        let myTasks: any[] = [];
        if (taskIds.length > 0) {
          const t = await pool.request().query(`SELECT * FROM tasks WHERE id IN (${taskIds.join(",")})`);
          myTasks = t.recordset;
        }
        const completedTasks = myTasks.filter((t: any) => t.status === "completed");
        const overdueTasks = myTasks.filter((t: any) => t.status !== "completed" && g(t, "end_date") && new Date(g(t, "end_date")) < now);
        let avgCompletionHours = 0;
        if (completedTasks.length > 0) {
          const times = completedTasks
            .filter((t: any) => g(t, "start_date") && g(t, "end_date"))
            .map((t: any) => new Date(g(t, "end_date")).getTime() - new Date(g(t, "start_date")).getTime());
          if (times.length > 0) avgCompletionHours = Math.round(times.reduce((a: number, b: number) => a + b, 0) / times.length / 3_600_000);
        }

        const storyIdsResult = await pool.request().input("uid", mssql.Int, user.id)
          .query("SELECT * FROM story_assignees WHERE user_id = @uid");
        const storyIds = storyIdsResult.recordset.map((r: any) => g(r, "story_id"));
        let myStories: any[] = [];
        if (storyIds.length > 0) {
          const s = await pool.request().query(`SELECT * FROM stories WHERE id IN (${storyIds.join(",")})`);
          myStories = s.recordset;
        }
        const doneStories = myStories.filter((s: any) => s.status === "done").length;
        const testingStories = myStories.filter((s: any) => s.status === "testing").length;

        let bugsFound = 0;
        if (myStories.length > 0) {
          try {
            const bResult = await pool.request().query(`SELECT * FROM bugs WHERE story_id IN (${storyIds.join(",")})`);
            bugsFound = bResult.recordset.filter((b: any) => b.status !== "closed").length;
          } catch {}
        }

        const completionPct = myTasks.length > 0 ? Math.round((completedTasks.length / myTasks.length) * 100) : 0;

        return {
          userId: user.id, fullName: g(user, "full_name"), jobPosition: g(user, "job_position"),
          assignedTasks: myTasks.length, completedTasks: completedTasks.length,
          overdueTasks: overdueTasks.length, currentTasks: myTasks.filter((t: any) => t.status === "in_progress").length,
          avgCompletionHours, completionPct,
          assignedStories: myStories.length, doneStories, testingStories, bugsFound,
        };
      })
    );
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: "Internal Server Error", message: e?.message || "Unknown error" });
  }
});

export default router;
