# OMS Backend — SQL Server Edition (Windows)

  ## Requirements
  - **Node.js 20+**      → https://nodejs.org/en/download
  - **SQL Server 2019+** → https://www.microsoft.com/en-us/sql-server/sql-server-downloads
    (Express edition is free and sufficient)
  - **npm** (comes with Node.js)

  ---

  ## Quick Start (5 steps)

  ### 1. Install dependencies
  Open a PowerShell / Command Prompt in this folder:
  ```
  npm install
  ```

  ### 2. Create .env file
  Rename `.env.example` to `.env` and edit the connection string:
  ```
  DATABASE_URL=mssql://sa:YourPassword123@localhost:1433/oms_db
  SESSION_SECRET=any-long-random-string-here
  PORT=8080
  ```
  > **Note:** Replace `YourPassword123` with your SQL Server SA password.
  > If using Windows Authentication, see the SQL Server config section below.

  ### 3. Run the automated setup
  This single command creates the database, all tables, and default users:
  ```
  node setup.mjs
  ```

  You should see:
  ```
  ✅ Database created.
  ✅ Table: users
  ✅ Table: projects
  ...
  ✅ Setup complete!
  ```

  ### 4. Build the server
  ```
  npm run build
  ```

  ### 5. Start the server
  ```
  npm run dev
  ```
  API is now running at: **http://localhost:8080**

  ---

  ## Default Login Accounts

  | Username   | Password | Role          |
  |------------|----------|---------------|
  | admin      | admin123 | Admin         |
  | sara.po    | pw123    | Product Owner |
  | omar.dev   | pw123    | Developer     |
  | layla.dev  | pw123    | Developer     |
  | tester     | pw123    | QA            |
  | dena       | pw123    | Developer     |

  ---

  ## SQL Server — Windows Authentication
  If your SQL Server uses Windows Authentication instead of SQL login, use:
  ```
  DATABASE_URL=mssql://localhost:1433/oms_db?trusted_connection=true
  ```
  And edit `lib/db/index.ts` — replace the `authentication` block with:
  ```js
  authentication: { type: 'ntlm', options: { domain: '', userName: '', password: '' } }
  ```

  ---

  ## API Endpoints
  All endpoints prefixed with `/api`

  | Method | Path                    | Description          |
  |--------|-------------------------|----------------------|
  | POST   | /api/auth/login         | Login                |
  | POST   | /api/auth/logout        | Logout               |
  | GET    | /api/projects           | List projects        |
  | POST   | /api/projects           | Create project       |
  | GET    | /api/sprints            | List sprints         |
  | GET    | /api/epics              | List epics           |
  | GET    | /api/stories            | List stories         |
  | GET    | /api/tasks              | List tasks           |
  | GET    | /api/bugs               | List bugs            |
  | GET    | /api/users              | List users           |
  | GET    | /api/dashboard/kpis     | Dashboard KPIs       |
  | GET    | /api/notifications      | Notifications        |

  ---

  ## Troubleshooting

  | Error | Fix |
  |-------|-----|
  | `Failed to connect to SQL Server` | Check DATABASE_URL in .env, ensure SQL Server is running |
  | `Login failed for user 'sa'` | Enable SQL Server authentication in SSMS → Properties → Security |
  | `Cannot open database` | Run `node setup.mjs` first |
  | `Port 1433 not accessible` | Enable TCP/IP in SQL Server Configuration Manager |
  