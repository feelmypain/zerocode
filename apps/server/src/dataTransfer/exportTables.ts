/**
 * What an export does with each table's rows. Every table needs an entry, which a test compares
 * with a migrated database: `skip` a new table that holds a credential, a claim on this computer,
 * or work a server would pick up by itself.
 */
export const EXPORTED_TABLES: Readonly<Record<string, "copy" | "skip">> = {
  agent_feedback: "copy",
  auth_connect_devices: "skip",
  auth_pairing_links: "skip",
  auth_sessions: "skip",
  effect_sql_migrations: "copy",
  // Account ids without their tokens, so a new sign-in finds the projects bound to the account.
  issue_tracker_accounts: "copy",
  issue_tracker_bindings: "copy",
  layout_command_approvals: "skip",
  mcp_app_model_context: "copy",
  orchestration_command_receipts: "copy",
  orchestration_events: "copy",
  orchestration_v2_command_receipts: "copy",
  orchestration_v2_effect_outbox: "skip",
  orchestration_v2_events: "copy",
  orchestration_v2_legacy_imports: "copy",
  orchestration_v2_projection_checkpoint_scopes: "copy",
  orchestration_v2_projection_checkpoints: "copy",
  orchestration_v2_projection_context_handoffs: "copy",
  orchestration_v2_projection_context_transfers: "copy",
  orchestration_v2_projection_messages: "copy",
  orchestration_v2_projection_metadata: "copy",
  orchestration_v2_projection_nodes: "copy",
  orchestration_v2_projection_plans: "copy",
  orchestration_v2_projection_provider_session_bindings: "copy",
  orchestration_v2_projection_provider_sessions: "copy",
  orchestration_v2_projection_provider_threads: "copy",
  orchestration_v2_projection_provider_turns: "copy",
  orchestration_v2_projection_run_attempts: "copy",
  orchestration_v2_projection_runs: "copy",
  orchestration_v2_projection_runtime_requests: "copy",
  orchestration_v2_projection_subagents: "copy",
  orchestration_v2_projection_thread_item_counts: "copy",
  orchestration_v2_projection_threads: "copy",
  orchestration_v2_projection_turn_item_counts: "copy",
  orchestration_v2_projection_turn_items: "copy",
  orchestration_v2_thread_launch_workflows: "skip",
  orchestration_v2_turn_item_positions: "copy",
  peer_environment_links: "skip",
  project_memories: "copy",
  projection_projects: "copy",
  projection_thread_messages: "copy",
  projection_thread_pull_requests: "copy",
  projection_thread_sessions: "copy",
  projection_threads: "copy",
  provider_session_runtime: "copy",
  pull_request_files_viewed: "copy",
  pull_request_review_guides: "copy",
  scheduled_task_webhook_deliveries: "skip",
  scheduled_task_webhook_pending: "skip",
  scheduled_task_webhook_relay_deliveries: "skip",
  scheduled_task_webhook_replay_keys: "skip",
  scheduled_tasks: "copy",
  task_folders: "copy",
  workflow_hooks: "skip",
  workflow_mail: "copy",
  workflow_marks: "copy",
  workflow_pool_places: "skip",
  workflow_run_references: "copy",
  workflow_runs: "copy",
  workflow_signals: "copy",
  workflow_steps: "copy",
  workflow_store: "copy",
  workflow_triggers: "skip",
  workflow_waits: "skip",
};

/** Columns that stay behind although their rows move: whoever has them can start the task. */
export const WITHHELD_COLUMNS: Readonly<Record<string, ReadonlyArray<string>>> = {
  scheduled_tasks: ["webhook_token", "webhook_secret"],
};

/**
 * Tables that describe this computer, so its rows outlive a swap of the data around them. The
 * arriving rows go first where `replace` is set.
 */
export const COMPUTER_TABLES: ReadonlyArray<{ readonly table: string; readonly replace: boolean }> =
  [
    { table: "auth_connect_devices", replace: true },
    { table: "auth_pairing_links", replace: true },
    { table: "auth_sessions", replace: true },
    { table: "peer_environment_links", replace: true },
    { table: "issue_tracker_accounts", replace: false },
  ];
