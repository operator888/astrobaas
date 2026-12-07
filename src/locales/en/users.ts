/**
 * en — admin.users.*
 *
 * One file per screen. 983 keys in a single module is a file nobody can review
 * and every translator conflicts in; split by surface, a screen's strings live
 * next to each other and two people can work at once.
 *
 * `admin.users.role.*` and `admin.users.status.*` are keyed by the VALUE they
 * label (`admin`, `active`) because the screen renders its role list from the
 * ROLES union. The value is what the filter and the API see; only the label
 * here is translated.
 */
export const users = {
  'admin.users.title': 'Users',
  'admin.users.subtitle': 'Manage user accounts and permissions',
  'admin.users.addUser': 'Add User',

  'admin.users.statTotal': 'Total Users',
  'admin.users.statActive': 'Active Users',
  'admin.users.statAdmins': 'Admins',
  'admin.users.statInactive': 'Inactive',

  'admin.users.searchPlaceholder': 'Search users...',
  'admin.users.allRoles': 'All Roles',
  'admin.users.allStatuses': 'All Status',
  'admin.users.filterByRole': 'Filter by role',
  'admin.users.filterByStatus': 'Filter by status',
  'admin.users.bulkActions': 'Bulk Actions',
  'admin.users.deleteSelected': 'Delete Selected ({count})',

  'admin.users.role.admin': 'Admin',
  'admin.users.role.editor': 'Editor',
  'admin.users.role.author': 'Author',
  'admin.users.role.manager': 'Manager',
  'admin.users.role.viewer': 'Viewer',

  'admin.users.status.active': 'Active',
  'admin.users.status.inactive': 'Inactive',

  'admin.users.colUser': 'User',
  'admin.users.colRole': 'Role',
  'admin.users.colStatus': 'Status',
  'admin.users.colPosts': 'Posts',
  'admin.users.colLastLogin': 'Last Login',
  'admin.users.colActions': 'Actions',

  'admin.users.selectAll': 'Select all users',
  'admin.users.selectUser': 'Select {name}',

  'admin.users.edit': 'Edit',
  'admin.users.resetPassword': 'Reset Password',
  'admin.users.delete': 'Delete',

  'admin.users.modalAddTitle': 'Add New User',
  'admin.users.modalEditTitle': 'Edit User',
  'admin.users.closeModal': 'Close',
  'admin.users.fieldName': 'Full Name',
  'admin.users.fieldEmail': 'Email',
  'admin.users.fieldRole': 'Role',
  'admin.users.fieldStatus': 'Status',
  'admin.users.fieldPassword': 'Password',
  'admin.users.cancel': 'Cancel',
  'admin.users.saveUser': 'Save User',

  'admin.users.passwordRequired': 'Password is required for new users.',
  'admin.users.saveFailed': 'Save failed: {error}',
  'admin.users.userUpdated': 'User updated.',
  'admin.users.userCreated': 'User created.',
  'admin.users.confirmDelete': 'Are you sure you want to delete this user?',
  'admin.users.deleteFailed': 'Delete failed: {error}',
  'admin.users.userDeleted': 'User deleted.',
  'admin.users.promptNewPassword': 'Enter a new password (at least {min} characters):',
  'admin.users.passwordTooShort': 'Password too short: use at least {min} characters.',
  'admin.users.resetFailed': 'Reset failed: {error}',
  'admin.users.passwordUpdated': 'Password updated.',
  'admin.users.confirmBulkDelete': 'Delete the selected users ({count})? This cannot be undone.',
  'admin.users.bulkDeleted': 'Deleted: {count}.',
  'admin.users.bulkDeletedWithFailures': 'Deleted: {count}, failed: {failed}.',

  // Password policy (meter + problem codes from lib/password-policy.ts).
  'admin.users.passwordPolicyLink': "Password policy",
  'admin.users.pw.refused': "Does not meet the password policy",
  'admin.users.pw.strength': "Strength: {label}",
  'admin.users.pw.score1': "Weak",
  'admin.users.pw.score2': "Fair",
  'admin.users.pw.score3': "Good",
  'admin.users.pw.score4': "Strong",
  'admin.users.pw.problem.too_short': "Too short: use at least {min} characters.",
  'admin.users.pw.problem.too_long': "Too long: use at most 200 characters.",
  'admin.users.pw.problem.missing_uppercase': "Needs at least one uppercase letter.",
  'admin.users.pw.problem.missing_lowercase': "Needs at least one lowercase letter.",
  'admin.users.pw.problem.missing_number': "Needs at least one number.",
  'admin.users.pw.problem.missing_special': "Needs at least one symbol (for example ! ? # or a space).",
  'admin.users.pw.problem.too_common': "Too common: this password is on the list attackers try first.",
  'admin.users.pw.problem.contains_email': "Cannot contain the email address or the part before the @.",
  'admin.users.pw.problem.reused': "Cannot reuse one of your recent passwords.",
  'admin.users.pw.problem.reuse_throttled': "Too many attempts to reuse a recent password: wait 15 minutes and choose a new one.",
};

export default users;
