/**
 * Static tool classification sets and refusal constants for `bot-tools-guard.js`.
 */

export const BOT_READ_ONLY_REFUSAL_TEXT = '当前 Bot 处于 read-only 权限模式，禁止执行写入、派发或外发操作。';

/** Read-only non-sensitive tools safe across read-only and non-owner IM turns. */
const BASE_READ_ONLY_TOOLS = Object.freeze([
  // Filesystem reads & search
  'read', 'read_image', 'read_file', 'view_file', 'view_file_outline', 'view_code_item', 'stat_file',
  'glob', 'grep', 'list_dir', 'list_directory', 'ls', 'find_files', 'find_by_name',
  'grep_search', 'ripgrep', 'search_files', 'file_search',
  // Read-only git & GitHub inspection
  'git_status', 'git_log', 'git_diff', 'git_show', 'bot_git_inspect', 'bot_gh_inspect',
  // Harness read-only inspection & knowledge tools
  'job_list', 'job_output', 'skill', 'web_search',
  // Read-only dsh-pad metadata inspection (never `pad_test_source` or mutations)
  'pad_list', 'pad_get', 'pad_guide', 'pad_models',
  // Native read-only non-memory bot tools & silent turn conclusion
  'bot_list', 'bot_chats', 'bot_work_list', 'bot_item_list', 'bot_item_show', 'end_turn',
]);

// Worker digests expose task titles, directories, branches, and pending decisions:
// safe for the owner even in read-only mode, never for non-owner IM turns.
const OWNER_READ_ONLY_EXTRA_TOOLS = Object.freeze(['bot_worker_list']);

/** Explicit fail-closed allowlist for Bot `permissionMode === 'read-only'`. */
export const BOT_READ_ONLY_ALLOWED_TOOLS = Object.freeze(new Set([
  ...BASE_READ_ONLY_TOOLS,
  ...OWNER_READ_ONLY_EXTRA_TOOLS,
  'ask_user_question',
  'web_fetch',
  'schedule_list',
  'schedule_view',
  'render_ui',
  'whale_ui_guide',
  'bot_list_workspaces',
  'bot_memory_search',
  'bot_machine_list',
]));

/** Explicit fail-closed allowlist for non-owner IM turns (no memory search, no schedules, no render_ui, no workspaces, no web_fetch, no machine list). */
export const BOT_NON_OWNER_IM_ALLOWED_TOOLS = Object.freeze(new Set(BASE_READ_ONLY_TOOLS));

/** Tools that hard-reject both non-owner IM turns AND irreversibly tainted sessions. */
export const BOT_TAINT_SENSITIVE_TOOLS = Object.freeze(new Set([
  'bot_machine_list',
  'bot_workspace_move',
  'bot_list_workspaces',
  'bot_delegate',
  'bot_worker_send',
  'bot_worker_stop',
  'render_ui',
  'whale_ui_guide',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
]));

export const BOT_RENDER_UI_TOOLS = Object.freeze(new Set(['render_ui', 'whale_ui_guide']));
export const BOT_SCHEDULE_TOOLS = Object.freeze(new Set(['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']));
export const BOT_SCHEDULE_WRITE_TOOLS = Object.freeze(new Set(['schedule_create', 'schedule_edit']));
export const WORKER_DISALLOWED_SUPERVISOR_TOOLS = Object.freeze(new Set([
  'bot_list_workspaces',
  'bot_delegate',
  'bot_worker_send',
  'bot_worker_stop',
  'render_ui',
  'whale_ui_guide',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
]));

/** Unsandboxed shell tools hard-blocked on v2 `dsh-bot` body (allowed only in `dsh-bot-worker`). */
export const BOT_BODY_BLOCKED_SHELL_TOOLS = Object.freeze(new Set([
  'pwsh', 'bash', 'sh', 'shell', 'powershell', 'cmd',
  'exec', 'run_command', 'execute_command', 'terminal',
]));

export const FS_WRITE_TOOLS = Object.freeze(new Set([
  'write', 'write_file', 'edit', 'edit_file', 'multi_edit',
  'replace_file_content', 'multi_replace_file_content',
  'apply_patch', 'patch_file', 'mkdir', 'create_directory',
  'notebook_edit', 'notebookedit',
]));

export const FS_DELETE_TOOLS = Object.freeze(new Set([
  'delete_file', 'remove_file', 'rm', 'unlink',
]));

export const FS_MOVE_TOOLS = Object.freeze(new Set([
  'move_file', 'rename_file', 'mv',
]));

export const OFFICE_EXPORT_TOOLS = Object.freeze(new Set([
  'office_export', 'office_convert', 'office_recalculate',
  'document_render', 'document_convert', 'document_recalculate',
]));

export const EXTRA_OUTPUT_PATH_KEYS = Object.freeze([
  'output', 'outputPath', 'output_path',
  'exportPath', 'export_path', 'target', 'dir', 'directory', 'folder',
]);
