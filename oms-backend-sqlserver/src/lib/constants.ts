// Valid roles that users can have
export const VALID_ROLES = [
  'admin',
  'product_owner',
  'qa',
  'frontend',
  'backend',
  'developer',
  'frontend_developer',
  'backend_developer'
] as const;

export type UserRole = typeof VALID_ROLES[number];

// Role permissions
export const ROLE_PERMISSIONS: Record<UserRole, string[]> = {
  'admin': ['*'],
  'product_owner': ['view_projects', 'manage_stories', 'view_reports', 'create_users', 'manage_epics', 'manage_sprints'],
  'qa': ['view_projects', 'create_bugs', 'manage_bugs', 'view_stories'],
  'frontend': ['view_projects', 'view_stories', 'update_tasks'],
  'backend': ['view_projects', 'view_stories', 'update_tasks'],
  'developer': ['view_projects', 'view_stories', 'update_tasks'],
  'frontend_developer': ['view_projects', 'view_stories', 'update_tasks'],
  'backend_developer': ['view_projects', 'view_stories', 'update_tasks']
};

// Agile Management Validations

// Valid priority levels
export const VALID_PRIORITIES = ['highest', 'high', 'medium', 'low', 'lowest'] as const;
export type Priority = typeof VALID_PRIORITIES[number];

// Valid story statuses
export const VALID_STORY_STATUSES = ['todo', 'in_progress', 'testing', 'done'] as const;
export type StoryStatus = typeof VALID_STORY_STATUSES[number];

// Valid sprint statuses
export const VALID_SPRINT_STATUSES = ['planned', 'active', 'completed'] as const;
export type SprintStatus = typeof VALID_SPRINT_STATUSES[number];

// Valid bug statuses
export const VALID_BUG_STATUSES = ['open', 'in_progress', 'resolved'] as const;
export type BugStatus = typeof VALID_BUG_STATUSES[number];

// Sprint duration options (in weeks)
export const VALID_SPRINT_DURATIONS = [1, 2, 3, 4] as const;
export type SprintDuration = typeof VALID_SPRINT_DURATIONS[number];

// Validation helpers
export function isValidPriority(val: any): val is Priority {
  return VALID_PRIORITIES.includes(val);
}

export function isValidStoryStatus(val: any): val is StoryStatus {
  return VALID_STORY_STATUSES.includes(val);
}

export function isValidSprintStatus(val: any): val is SprintStatus {
  return VALID_SPRINT_STATUSES.includes(val);
}

export function isValidBugStatus(val: any): val is BugStatus {
  return VALID_BUG_STATUSES.includes(val);
}

export function isValidSprintDuration(val: any): val is SprintDuration {
  return VALID_SPRINT_DURATIONS.includes(val);
}
