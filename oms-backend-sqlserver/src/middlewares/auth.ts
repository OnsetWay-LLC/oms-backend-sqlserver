import { Request, Response, NextFunction } from 'express';
import { pool, mssql } from '../../lib/db/index';
import { VALID_ROLES, type UserRole } from '../lib/constants';

declare global {
  namespace Express {
    interface Request {
      userId?: number;
      userRole?: UserRole;
    }
  }
}

/**
 * Middleware: Verify user is authenticated
 */
export const authenticate = (req: Request, res: Response, next: NextFunction) => {
  const userId = req.session?.userId;
  if (!userId) {
    return res.status(401).json({ 
      error: "Unauthorized", 
      message: "Authentication required" 
    });
  }
  req.userId = userId;
  next();
};

/**
 * Middleware: Verify user is admin
 */
export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ 
        error: "Unauthorized", 
        message: "Authentication required" 
      });
    }

    const result = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');

    if (!result.recordset.length) {
      return res.status(401).json({ 
        error: "Unauthorized", 
        message: "User not found" 
      });
    }

    const jobPosition = result.recordset[0].job_position;
    if (jobPosition !== 'admin') {
      return res.status(403).json({ 
        error: "Forbidden", 
        message: "Admin access required" 
      });
    }

    req.userId = userId;
    req.userRole = jobPosition;
    next();
  } catch (e: any) {
    res.status(500).json({ 
      error: "Internal Server Error", 
      message: e?.message || "Unknown error" 
    });
  }
};

/**
 * Middleware: Verify user has specific role
 */
export const requireRole = (...roles: UserRole[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.session?.userId;
      if (!userId) {
        return res.status(401).json({ 
          error: "Unauthorized", 
          message: "Authentication required" 
        });
      }

      const result = await pool.request()
        .input('id', mssql.Int, userId)
        .query('SELECT TOP 1 job_position FROM users WHERE id = @id');

      if (!result.recordset.length) {
        return res.status(401).json({ 
          error: "Unauthorized", 
          message: "User not found" 
        });
      }

      const jobPosition = result.recordset[0].job_position;
      if (!roles.includes(jobPosition)) {
        return res.status(403).json({ 
          error: "Forbidden", 
          message: `Required roles: ${roles.join(', ')}` 
        });
      }

      req.userId = userId;
      req.userRole = jobPosition;
      next();
    } catch (e: any) {
      res.status(500).json({ 
        error: "Internal Server Error", 
        message: e?.message || "Unknown error" 
      });
    }
  };
};

/**
 * Middleware: Verify valid role format
 */
export const validateRole = (req: Request, res: Response, next: NextFunction) => {
  const role = req.body.jobPosition || req.body.job_position;
  
  if (role && !VALID_ROLES.includes(role)) {
    return res.status(400).json({ 
      error: "Bad request", 
      message: `Invalid role. Valid roles: ${VALID_ROLES.join(', ')}` 
    });
  }
  
  next();
};

/**
 * Helper: Check if user can access task (owner, assignee, or admin/po)
 */
export async function canAccessTask(userId: number, taskId: number): Promise<boolean> {
  try {
    // Check if admin or product owner
    const userResult = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!userResult.recordset.length) return false;
    
    const jobPosition = userResult.recordset[0].job_position;
    if (jobPosition === 'admin' || jobPosition === 'product_owner') return true;
    
    // Check if creator
    const creatorResult = await pool.request()
      .input('tid', mssql.Int, taskId)
      .query('SELECT TOP 1 created_by_id FROM tasks WHERE id = @tid');
    
    if (creatorResult.recordset.length && creatorResult.recordset[0].created_by_id === userId) {
      return true;
    }
    
    // Check if assignee
    const assigneeResult = await pool.request()
      .input('tid', mssql.Int, taskId)
      .input('uid', mssql.Int, userId)
      .query('SELECT 1 FROM task_assignees WHERE task_id = @tid AND user_id = @uid');
    
    return assigneeResult.recordset.length > 0;
  } catch (e: any) {
    return false;
  }
}

/**
 * Helper: Check if user is task owner or admin
 */
export async function isTaskOwner(userId: number, taskId: number): Promise<boolean> {
  try {
    // Check if admin
    const userResult = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!userResult.recordset.length) return false;
    
    const jobPosition = userResult.recordset[0].job_position;
    if (jobPosition === 'admin') return true;
    
    // Check if creator
    const taskResult = await pool.request()
      .input('tid', mssql.Int, taskId)
      .query('SELECT TOP 1 created_by_id FROM tasks WHERE id = @tid');
    
    if (!taskResult.recordset.length) return false;
    return taskResult.recordset[0].created_by_id === userId;
  } catch (e: any) {
    return false;
  }
}

/**
 * Helper: Validate assignee user IDs exist
 */
export async function validateAssignees(userIds: number[]): Promise<boolean> {
  if (!userIds.length) return true;
  
  try {
    const result = await pool.request()
      .query(`SELECT id FROM users WHERE id IN (${userIds.join(',')})`);
    
    return result.recordset.length === userIds.length;
  } catch {
    return false;
  }
}

/**
 * Helper: Validate and fix dates
 */
export function validateDates(startDate?: string, endDate?: string): { startDate: string | null; endDate: string | null; isValid: boolean } {
  if (!startDate && !endDate) {
    return { startDate: null, endDate: null, isValid: true };
  }
  
  if (startDate && endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    
    if (end < start) {
      return { startDate, endDate, isValid: false };
    }
  }
  
  return { startDate: startDate || null, endDate: endDate || null, isValid: true };
}

/**
 * Agile Management Helpers
 */

/**
 * Check if user can access/modify epic (only PO or admin)
 */
export async function canAccessEpic(userId: number): Promise<boolean> {
  try {
    const result = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!result.recordset.length) return false;
    const role = result.recordset[0].job_position;
    return role === 'admin' || role === 'product_owner';
  } catch {
    return false;
  }
}

/**
 * Check if user can access story (creator, assignee, or PO/admin)
 */
export async function canAccessStory(userId: number, storyId: number): Promise<boolean> {
  try {
    // Check role
    const userResult = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!userResult.recordset.length) return false;
    const role = userResult.recordset[0].job_position;
    if (role === 'admin' || role === 'product_owner') return true;
    
    // Check if assignee
    const assigneeResult = await pool.request()
      .input('sid', mssql.Int, storyId)
      .input('uid', mssql.Int, userId)
      .query('SELECT 1 FROM story_assignees WHERE story_id = @sid AND user_id = @uid');
    
    return assigneeResult.recordset.length > 0;
  } catch {
    return false;
  }
}

/**
 * Check if user can access sprint (PO or admin)
 */
export async function canAccessSprint(userId: number): Promise<boolean> {
  try {
    const result = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!result.recordset.length) return false;
    const role = result.recordset[0].job_position;
    return role === 'admin' || role === 'product_owner';
  } catch {
    return false;
  }
}

/**
 * Check if user can access subtask (creator, assignee, or admin)
 */
export async function canAccessSubtask(userId: number, subtaskId: number): Promise<boolean> {
  try {
    // Check role
    const userResult = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!userResult.recordset.length) return false;
    const role = userResult.recordset[0].job_position;
    if (role === 'admin') return true;
    
    // Check if assignee
    const assigneeResult = await pool.request()
      .input('stid', mssql.Int, subtaskId)
      .input('uid', mssql.Int, userId)
      .query('SELECT 1 FROM subtask_assignees WHERE subtask_id = @stid AND user_id = @uid');
    
    if (assigneeResult.recordset.length > 0) return true;
    
    // Check if story assignee
    const storyAssigneeResult = await pool.request()
      .input('stid', mssql.Int, subtaskId)
      .input('uid', mssql.Int, userId)
      .query(`SELECT 1 FROM subtasks st 
              INNER JOIN story_assignees sa ON st.story_id = sa.story_id 
              WHERE st.id = @stid AND sa.user_id = @uid`);
    
    return storyAssigneeResult.recordset.length > 0;
  } catch {
    return false;
  }
}

/**
 * Check if user is QA (for bug reporting)
 */
export async function isQA(userId: number): Promise<boolean> {
  try {
    const result = await pool.request()
      .input('id', mssql.Int, userId)
      .query('SELECT TOP 1 job_position FROM users WHERE id = @id');
    
    if (!result.recordset.length) return false;
    const role = result.recordset[0].job_position;
    return role === 'admin' || role === 'qa';
  } catch {
    return false;
  }
}
