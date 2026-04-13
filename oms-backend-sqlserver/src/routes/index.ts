import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import usersRouter from "./users";
import projectsRouter from "./projects";
import tasksRouter from "./tasks";
import epicsRouter from "./epics";
import storiesRouter from "./stories";
import sprintsRouter from "./sprints";
import bugsRouter from "./bugs";
import filesRouter from "./files";
import dashboardRouter from "./dashboard";
import commentsRouter from "./comments";
import notificationsRouter from "./notifications";
import subtasksRouter from "./subtasks";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/users", usersRouter);
router.use("/projects", projectsRouter);
router.use("/tasks", tasksRouter);
router.use("/epics", epicsRouter);
router.use("/stories", storiesRouter);
router.use("/sprints", sprintsRouter);
router.use("/bugs", bugsRouter);
router.use("/files", filesRouter);
router.use("/dashboard", dashboardRouter);
router.use("/comments", commentsRouter);
router.use("/notifications", notificationsRouter);
router.use("/subtasks", subtasksRouter);

export default router;
