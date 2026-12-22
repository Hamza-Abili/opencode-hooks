const HEADERS = [
  { prefix: "*** Add File:", tool: "Write", update: false },
  { prefix: "*** Update File:", tool: "Edit", update: true },
  { prefix: "*** Move to:", tool: "Edit", update: true },
  { prefix: "*** Delete File:", tool: "Edit", update: false },
] as const;

/**
 * Split an OpenCode patch payload into one Claude file-tool payload per touched
 * path, so hooks that check `tool_input.file_path` see every file. Additions
 * become Write with their content; updates, both sides of a move and deletions
 * become Edit. Any other payload is returned unchanged.
 *
 * Header matching accepts what either OpenCode parser accepts: V1 does not need
 * a space after the colon and V2 allows indented headers outside an update.
 */
export function patchPayloads(payload: Record<string, unknown>): Record<string, unknown>[] {
  const input = payload.tool_input as Record<string, unknown> | undefined;
  const text = input?.patchText;
  if (payload.tool_name !== "Edit" || typeof text !== "string") return [payload];

  const files: Array<{ tool: string; file_path: string; content?: string }> = [];
  let inUpdate = false;
  for (const raw of text.split("\n")) {
    // Inside an update a leading space marks a context line, never a header.
    const line: string = inUpdate ? raw : raw.trimStart();
    const header = HEADERS.find((entry) => line.startsWith(entry.prefix));
    if (header !== undefined) {
      const file_path = line.slice(header.prefix.length).trim();
      if (file_path === "") continue;
      inUpdate = header.update;
      files.push({
        tool: header.tool,
        file_path,
        ...(header.tool === "Write" ? { content: "" } : {}),
      });
      continue;
    }
    const current = files.at(-1);
    if (current?.content !== undefined && raw.startsWith("+")) {
      current.content += `${raw.slice(1).replace(/\r$/, "")}\n`;
    }
  }
  if (files.length === 0) return [payload];
  return files.map(({ tool, ...file }) => ({
    ...payload,
    tool_name: tool,
    tool_input: { ...input, ...file },
  }));
}
