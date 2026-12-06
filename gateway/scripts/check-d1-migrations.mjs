// Applies gateway/migrations/*.sql directly on Node 24's built-in node:sqlite, then verifies
// every expected table exists and every dropped table is gone. Zero wrangler/workerd dependency.
// Usage: node scripts/check-d1-migrations.mjs   (from gateway/)
import { DatabaseSync } from 'node:sqlite';
import { applyGatewayMigrations } from './local-http.mjs';

const expected = { database: ['users', 'user_sessions', 'qq_bindings', 'agent_threads', 'withdrawal_requests', 'entries', 'entry_sources', 'entry_revisions', 'entries_fts', 'interview_submissions', 'public_qa', 'public_qa_fts', 'web_agent_locks', 'conversation_turns', 'conversation_claims', 'release_ledger', 'group_files', 'group_file_pages', 'group_file_fts', 'public_messages', 'public_knowledge', 'public_reports', 'public_turns', 'admin_sessions', 'review_candidates', 'review_audit', 'dashboard_messages', 'dashboard_pseudonyms', 'dashboard_review_decisions', 'dashboard_knowledge_items', 'dashboard_knowledge_sources', 'cloud_report_runs', 'account_days', 'crawler_daily', 'topic_nodes', 'topic_labels', 'group_agent_turns', 'group_agent_usage', 'content_announcement_events', 'group_agent_traces', 'mail_subscriptions', 'mail_issues', 'mail_deliveries', 'group_message_images', 'analytics_snapshots', 'group_messages', 'group_messages_fts', 'member_profile_facts', 'conversation_summaries', 'conversation_summary_covers', 'answer_feedback', 'group_answer_messages', 'knowledge_gap_weekly', 'knowledge_gap_status', 'weekly_picks', 'idea_wall', 'mcp_usage_daily', 'mcp_account_keys', 'public_discussions', 'discussion_posts', 'kv_state', 'job_leases', 'rate_counters', 'contributor_profiles', 'contributor_stats', 'topic_classify_queue', 'review_overrides', 'projection_revisions'] };
// Tables later migrations drop (#1004, #1764, #1770, #1771, #1772, #1775): they must be gone after the migrations.
const dropped = {
  database: [
    'web_turns',
    'agent_qq_thread_reads',
    'cloud_content_meta',
    'cloud_workspace_meta',
    'dashboard_review_meta',
    'topic_classify_meta',
    'topic_store_meta',
    'projection_meta',
    'distill_state',
    'group_prompt_state',
    'dashboard_pseudonym_meta',
    'admin_password',
    'model_settings',
    'group_agent_delivery_alert',
    'member_profile_web',
    'login_counters',
    'guest_counters',
    'web_agent_usage',
    'mcp_quota_daily',
    'mcp_quota_minute',
    'link_digest_search_hits',
    'discussion_rate_limits',
    'member_profile_calls',
    'attributions',
    'level_display',
    'contributor_labels',
    'contributor_levels',
    'contributor_scores',
    'contributor_thresholds',
    'topic_folders',
    'topic_assignments',
    'cloud_topic_assignments',
    'topic_classify_seen',
    'topic_classify_pending',
    'pseudonyms',
    'dashboard_approvals',
    'dashboard_overrides',
    'dashboard_review_audit',
    'projection_revision',
    'operator_send_groups',
    'operator_send_submissions',
    'handoff_objects',
    'conversation_deliveries',
    'session_daily_stats',
    'conversation_meta',
    'conversation_epochs',
    'group_models',
    'group_state_files',
    'group_agent_alert_state',
    'group_messages_backfill',
    'session_daily_stats_seen',
    'member_profile_marks',
    'cloud_batch_guard',
    'group_agent_mention_watch',
    'content_announcement_ledger',
    'dream_persona',
    'member_profile_groups',
    'skill_download_daily',
    'link_digest_views',
    'public_sources',
    'member_nicks',
    'user_visits',
    'bind_confirmations',
    'interview_review_leases',
    'entry_pending',
    'entry_nominations',
    'dashboard_knowledge_keys',
    'group_recent_images',
    'cloud_report_deliveries',
    'web_agent_blocked',
    'topic_label_events',
    'soa_audit',
    'soa_registrations',
    'qa_codes',
    'model_settings_audit',
    'dashboard_review_failures',
  ],
};

const db = new DatabaseSync(':memory:');
let tables;
try {
  await applyGatewayMigrations(db);
  tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
} finally {
  db.close();
}

for (const name of Object.keys(expected)) {
  const missing = (expected[name] ?? []).filter((t) => !tables.has(t));
  if (missing.length) throw new Error(`${name}: missing tables after migrations: ${missing.join(', ')}`);
  const left = (dropped[name] ?? []).filter((t) => tables.has(t));
  if (left.length) throw new Error(`${name}: dropped tables still exist after migrations: ${left.join(', ')}`);
  console.log(`sqlite migrations ok: ${name} (${tables.size} tables)`);
}
