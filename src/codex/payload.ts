/**
 * Codex uses the same JSON stdin channel and most of the same field names as
 * Claude. Keep the shared payload builders, but project the fields Codex
 * expects to be nullable rather than an empty string.
 */
export function codexize(payload: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const projected: Record<string, unknown> = { ...payload, transcript_path: null };
  const event = payload.hook_event_name;
  if (event === "Stop" || event === "SubagentStop") projected.last_assistant_message ??= null;
  if (event === "SubagentStop") projected.agent_transcript_path = null;
  return projected;
}
