import mssql from "mssql";
import bcrypt from "bcryptjs";
import { readFileSync } from "fs";

function loadEnv() {
  try {
    const env = readFileSync(".env", "utf8");
    const vars = {};
    for (const line of env.split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) vars[m[1]] = m[2].trim();
    }
    return vars;
  } catch { return {}; }
}

async function main() {
  const envFile = loadEnv();
  const host = process.env.MSSQL_HOST || envFile.MSSQL_HOST || "localhost";
  const port = parseInt(process.env.MSSQL_PORT || envFile.MSSQL_PORT || "1433");
  const user = process.env.MSSQL_USER || envFile.MSSQL_USER || "sa";
  const password = process.env.MSSQL_PASSWORD || envFile.MSSQL_PASSWORD || "";
  const database = process.env.MSSQL_DATABASE || envFile.MSSQL_DATABASE || "oms";
  const trusted = (process.env.MSSQL_TRUSTED || envFile.MSSQL_TRUSTED || "false") === "true";

  const serverName = host.split("\\")[0];
  const instanceName = host.includes("\\") ? host.split("\\")[1] : undefined;

  const baseConfig = (db) => ({
    server: serverName,
    port,
    database: db,
    authentication: trusted
      ? { type: "ntlm", options: { userName: "", password: "", domain: "" } }
      : { type: "default", options: { userName: user, password } },
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true, instanceName },
  });

  console.log("\nConnecting to SQL Server (master)...");
  let masterPool;
  try {
    masterPool = await mssql.connect(baseConfig("master"));
    console.log("Connected.");
  } catch (e) {
    console.error("Connection failed:", e.message);
    console.error("Check your MSSQL_* variables in .env");
    process.exit(1);
  }

  const exists = await masterPool.request().query(
    `SELECT name FROM sys.databases WHERE name = '${database}'`
  );
  if (exists.recordset.length === 0) {
    console.log(`Creating database "${database}"...`);
    await masterPool.request().query(`CREATE DATABASE [${database}]`);
    console.log("Database created.");
  } else {
    console.log(`Database "${database}" already exists.`);
  }
  await masterPool.close();

  console.log("\nConnecting to " + database + "...");
  const pool = await mssql.connect(baseConfig(database));
  console.log("Connected.\n");

  async function run(sql) {
    try { await pool.request().query(sql); }
    catch(e) { if (!e.message.includes("already exists")) throw e; }
  }

  async function columnExists(table, col) {
    const r = await pool.request()
      .input("t", mssql.NVarChar, table)
      .input("c", mssql.NVarChar, col)
      .query("SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @t AND COLUMN_NAME = @c");
    return r.recordset.length > 0;
  }

  async function renameCol(table, oldCol, newCol) {
    if (await columnExists(table, oldCol) && !(await columnExists(table, newCol))) {
      await pool.request().query(`EXEC sp_rename '${table}.${oldCol}', '${newCol}', 'COLUMN'`);
      console.log(`  Renamed ${table}.${oldCol} -> ${newCol}`);
    }
  }

  console.log("Creating tables...");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'users')
CREATE TABLE users (
  id           INT IDENTITY(1,1) PRIMARY KEY,
  full_name    NVARCHAR(255) NOT NULL,
  email        NVARCHAR(255) NOT NULL UNIQUE,
  phone        NVARCHAR(50),
  job_position NVARCHAR(50)  NOT NULL CHECK (job_position IN ('admin','product_owner','qa','frontend','backend','developer','frontend_developer','backend_developer')),
  username     NVARCHAR(100) NOT NULL UNIQUE,
  password_hash NVARCHAR(255) NOT NULL,
  created_at   DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  users");

  await renameCol("users", "name", "full_name");
  await renameCol("users", "fullName", "full_name");
  await renameCol("users", "password", "password_hash");
  await renameCol("users", "passwordHash", "password_hash");
  await renameCol("users", "position", "job_position");
  await renameCol("users", "jobPosition", "job_position");
  await renameCol("users", "role", "job_position");

  if (!(await columnExists("users", "full_name"))) {
    await run("ALTER TABLE users ADD full_name NVARCHAR(255) NOT NULL DEFAULT ''");
    console.log("  Added users.full_name");
  }
  if (!(await columnExists("users", "password_hash"))) {
    await run("ALTER TABLE users ADD password_hash NVARCHAR(255) NOT NULL DEFAULT ''");
    console.log("  Added users.password_hash");
  }
  if (!(await columnExists("users", "job_position"))) {
    await run("ALTER TABLE users ADD job_position NVARCHAR(50) NOT NULL DEFAULT 'developer'");
    console.log("  Added users.job_position");
  }
  if (!(await columnExists("users", "username"))) {
    await run("ALTER TABLE users ADD username NVARCHAR(100)");
    console.log("  Added users.username");
  }
  if (!(await columnExists("users", "email"))) {
    await run("ALTER TABLE users ADD email NVARCHAR(255)");
    console.log("  Added users.email");
  }
  if (!(await columnExists("users", "phone"))) {
    await run("ALTER TABLE users ADD phone NVARCHAR(50)");
    console.log("  Added users.phone");
  }
  if (!(await columnExists("users", "created_at"))) {
    await run("ALTER TABLE users ADD created_at DATETIME2 NOT NULL DEFAULT GETDATE()");
    console.log("  Added users.created_at");
  }

  if (await columnExists("notifications", "id") && !(await columnExists("notifications", "title"))) {
    await run("ALTER TABLE notifications ADD title NVARCHAR(500) NOT NULL DEFAULT ''");
    console.log("  Added notifications.title");
  }
  if (await columnExists("notifications", "id") && !(await columnExists("notifications", "entity_type"))) {
    await run("ALTER TABLE notifications ADD entity_type NVARCHAR(50)");
    console.log("  Added notifications.entity_type");
  }
  if (await columnExists("notifications", "id") && !(await columnExists("notifications", "entity_id"))) {
    await run("ALTER TABLE notifications ADD entity_id INT");
    console.log("  Added notifications.entity_id");
  }

  if (await columnExists("bugs", "id") && !(await columnExists("bugs", "assigned_to_id"))) {
    await run("ALTER TABLE bugs ADD assigned_to_id INT REFERENCES users(id)");
  }
  if (await columnExists("bugs", "id") && !(await columnExists("bugs", "bug_id"))) {
    await run("ALTER TABLE bugs ADD bug_id NVARCHAR(50)");
  }

  // Tasks table migrations
  if (await columnExists("tasks", "id")) {
    if (!(await columnExists("tasks", "created_by_id"))) {
      await run("ALTER TABLE tasks ADD created_by_id INT REFERENCES users(id) ON DELETE SET NULL");
      console.log("  Added tasks.created_by_id");
    }
    if (!(await columnExists("tasks", "updated_by_id"))) {
      await run("ALTER TABLE tasks ADD updated_by_id INT REFERENCES users(id) ON DELETE SET NULL");
      console.log("  Added tasks.updated_by_id");
    }
    if (!(await columnExists("tasks", "is_archived"))) {
      await run("ALTER TABLE tasks ADD is_archived BIT NOT NULL DEFAULT 0");
      console.log("  Added tasks.is_archived");
    }
    if (!(await columnExists("tasks", "updated_at"))) {
      await run("ALTER TABLE tasks ADD updated_at DATETIME2 NOT NULL DEFAULT GETDATE()");
      console.log("  Added tasks.updated_at");
    }
    if (!(await columnExists("tasks", "github_url"))) {
      await run("ALTER TABLE tasks ADD github_url NVARCHAR(500)");
      console.log("  Added tasks.github_url");
    }
  }

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'projects')
CREATE TABLE projects (
  id          INT IDENTITY(1,1) PRIMARY KEY,
  name        NVARCHAR(255)  NOT NULL,
  description NVARCHAR(2000),
  duration    INT NOT NULL,
  start_date  DATE,
  end_date    DATE,
  status      NVARCHAR(50) NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','on_hold')),
  github_url  NVARCHAR(500),
  created_by_id INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  projects");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'project_members')
CREATE TABLE project_members (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  project_id INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  project_members");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'sprints')
CREATE TABLE sprints (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  name       NVARCHAR(255) NOT NULL,
  duration   INT NOT NULL,
  start_date DATE,
  end_date   DATE,
  goal       NVARCHAR(1000),
  status     NVARCHAR(50) NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed')),
  project_id INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  sprints");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'epics')
CREATE TABLE epics (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  epic_id    NVARCHAR(50)  NOT NULL UNIQUE,
  name       NVARCHAR(255) NOT NULL,
  summary    NVARCHAR(2000),
  project_id INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  epics");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'stories')
CREATE TABLE stories (
  id           INT IDENTITY(1,1) PRIMARY KEY,
  story_id     NVARCHAR(50)   NOT NULL UNIQUE,
  summary      NVARCHAR(500)  NOT NULL,
  description  NVARCHAR(MAX),
  priority     NVARCHAR(50)   NOT NULL DEFAULT 'medium' CHECK (priority IN ('highest','high','medium','low','lowest')),
  story_points INT,
  status       NVARCHAR(50)   NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','testing','done')),
  epic_id      INT REFERENCES epics(id)    ON DELETE SET NULL,
  project_id   INT NOT NULL REFERENCES projects(id),
  sprint_id    INT REFERENCES sprints(id)  ON DELETE SET NULL,
  is_backlog   BIT NOT NULL DEFAULT 1,
  has_bugs     BIT NOT NULL DEFAULT 0,
  github_url   NVARCHAR(500),
  created_at   DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  stories");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'story_assignees')
CREATE TABLE story_assignees (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  story_id   INT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id),
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  story_assignees");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'tasks')
CREATE TABLE tasks (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  title         NVARCHAR(255)  NOT NULL,
  description   NVARCHAR(MAX),
  project_id    INT REFERENCES projects(id) ON DELETE SET NULL,
  start_date    DATETIME2,
  end_date      DATETIME2,
  priority      NVARCHAR(20) DEFAULT 'medium',
  status        NVARCHAR(50) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','submitted','completed')),
  created_by_id INT REFERENCES users(id) ON DELETE SET NULL,
  updated_by_id INT REFERENCES users(id) ON DELETE SET NULL,
  is_archived   BIT NOT NULL DEFAULT 0,
  github_url    NVARCHAR(500),
  created_at    DATETIME2 NOT NULL DEFAULT GETDATE(),
  updated_at    DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  tasks");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'task_assignees')
CREATE TABLE task_assignees (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  task_id    INT NOT NULL REFERENCES tasks(id)  ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id),
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  task_assignees");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'task_submissions')
CREATE TABLE task_submissions (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  task_id    INT NOT NULL,
  user_id    INT NOT NULL,
  type       NVARCHAR(20) NOT NULL,
  content    NVARCHAR(MAX) NOT NULL,
  file_name  NVARCHAR(500),
  created_at DATETIME2 DEFAULT GETDATE()
)`);
  console.log("  task_submissions");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'bugs')
CREATE TABLE bugs (
  id             INT IDENTITY(1,1) PRIMARY KEY,
  bug_id         NVARCHAR(50)   NOT NULL UNIQUE,
  summary        NVARCHAR(500)  NOT NULL,
  description    NVARCHAR(MAX),
  status         NVARCHAR(50) NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  story_id       INT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  reported_by_id INT REFERENCES users(id) ON DELETE SET NULL,
  assigned_to_id INT REFERENCES users(id),
  created_at     DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  bugs");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'subtasks')
CREATE TABLE subtasks (
  id          INT IDENTITY(1,1) PRIMARY KEY,
  story_id    INT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  title       NVARCHAR(500) NOT NULL,
  completed   BIT NOT NULL DEFAULT 0,
  assignee_id INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  subtasks");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'subtask_assignees')
CREATE TABLE subtask_assignees (
  id          INT IDENTITY(1,1) PRIMARY KEY,
  subtask_id  INT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
  user_id     INT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  UNIQUE(subtask_id, user_id)
)`);
  console.log("  subtask_assignees");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'files')
CREATE TABLE files (
  id             INT IDENTITY(1,1) PRIMARY KEY,
  filename       NVARCHAR(500) NOT NULL,
  original_name  NVARCHAR(500) NOT NULL,
  file_size      INT NOT NULL,
  mime_type      NVARCHAR(255) NOT NULL,
  task_id        INT REFERENCES tasks(id)    ON DELETE SET NULL,
  project_id     INT REFERENCES projects(id) ON DELETE SET NULL,
  story_id       INT REFERENCES stories(id)  ON DELETE SET NULL,
  bug_id         INT REFERENCES bugs(id)     ON DELETE SET NULL,
  uploaded_by_id INT REFERENCES users(id)    ON DELETE SET NULL,
  uploaded_at    DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  files");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'activity')
CREATE TABLE activity (
  id          INT IDENTITY(1,1) PRIMARY KEY,
  type        NVARCHAR(100)  NOT NULL,
  description NVARCHAR(2000) NOT NULL,
  entity_id   INT,
  user_id     INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  activity");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'comments')
CREATE TABLE comments (
  id         INT IDENTITY(1,1) PRIMARY KEY,
  text       NVARCHAR(MAX) NOT NULL,
  user_id    INT NOT NULL REFERENCES users(id),
  story_id   INT REFERENCES stories(id) ON DELETE CASCADE,
  task_id    INT REFERENCES tasks(id)   ON DELETE NO ACTION,
  bug_id     INT REFERENCES bugs(id)    ON DELETE NO ACTION,
  created_at DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  comments");

  await run(`
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'notifications')
CREATE TABLE notifications (
  id           INT IDENTITY(1,1) PRIMARY KEY,
  recipient_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type         NVARCHAR(100)  NOT NULL,
  title        NVARCHAR(500)  NOT NULL,
  message      NVARCHAR(2000) NOT NULL,
  entity_id    INT,
  entity_type  NVARCHAR(50),
  is_read      BIT NOT NULL DEFAULT 0,
  created_at   DATETIME2 NOT NULL DEFAULT GETDATE()
)`);
  console.log("  notifications");

  console.log("\nSeeding default users...");

  const users = [
    { fullName: "System Admin",  email: "admin@onsetway.com",  username: "admin",     job: "admin",         pw: "admin123" },
    { fullName: "Sara Ahmed",    email: "sara@onsetway.com",   username: "sara.po",   job: "product_owner", pw: "pw123"    },
    { fullName: "Omar Hassan",   email: "omar@onsetway.com",   username: "omar.dev",  job: "frontend",      pw: "pw123"    },
    { fullName: "Layla Mahmoud", email: "layla@onsetway.com",  username: "layla.dev", job: "backend",       pw: "pw123"    },
    { fullName: "Khalid Tester", email: "tester@onsetway.com", username: "tester",    job: "qa",            pw: "pw123"    },
    { fullName: "Dena Nasser",   email: "dena@onsetway.com",   username: "dena",      job: "frontend",      pw: "pw123"    },
  ];

  for (const u of users) {
    const chk = await pool.request()
      .input("un", mssql.NVarChar, u.username)
      .query("SELECT id FROM users WHERE username = @un");
    if (chk.recordset.length > 0) {
      console.log("  Skipped (exists):", u.username);
      continue;
    }
    const hash = await bcrypt.hash(u.pw, 10);
    await pool.request()
      .input("fn",  mssql.NVarChar, u.fullName)
      .input("em",  mssql.NVarChar, u.email)
      .input("un",  mssql.NVarChar, u.username)
      .input("jp",  mssql.NVarChar, u.job)
      .input("pw",  mssql.NVarChar, hash)
      .query(`INSERT INTO users (full_name, email, username, job_position, password_hash)
               VALUES (@fn, @em, @un, @jp, @pw)`);
    console.log("  Created:", u.username);
  }

  await pool.close();

  console.log(`
Setup complete!
  Database: ${database}
  Tables:   19 created
  Users:    seeded (admin / admin123)

Start the server:
  npm run dev
  API: http://localhost:${process.env.PORT || 8080}
`);
}

main().catch((err) => { console.error(err); process.exit(1); });
