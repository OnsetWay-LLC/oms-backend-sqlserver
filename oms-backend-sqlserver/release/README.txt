# OMS Server - Setup Guide

## Files:
- oms-server.exe  -> Main API server
- oms-setup.exe   -> Database setup (run once)
- .env.example    -> Configuration template

## Steps:

### 1. Configure
Copy .env.example to .env and edit your SQL Server details:
  copy .env.example .env
  notepad .env

### 2. Setup Database (first time only)
  oms-setup.exe
This creates the database, tables, and default users.

### 3. Run Server
  oms-server.exe
Server starts on http://localhost:8080

### 4. Default Login
  Username: admin
  Password: admin123

## Notes:
- SQL Server must be running before starting the server
- The .env file must be in the same folder as the .exe files
- Port can be changed in .env (PORT=8080)
