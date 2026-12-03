import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, not gh or cafe, to read, list, open, edit, review, reply on, close, or merge PRs, and ci_logs and ci_rerun for their checks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in ZeroCode through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in ZeroCode's files viewer.</runtime_info>`;
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  return [
    runtimeInfo,
    ...(runtime.pullRequestLinking === false ? [] : [PULL_REQUEST_LINKING_INSTRUCTIONS]),
    ...(workspace === "" ? [] : [workspace]),
  ].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
const CONFIG_ENTRY_MAX_LENGTH = 160;
const CONFIG_CATEGORIES = ["instructions", "skills", "agents"] as const;
type ConfigCategory = (typeof CONFIG_CATEGORIES)[number];
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

function truncateCodePoints(value: string, maxLength: number): string {
  const chars = Array.from(value);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : value;
}

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const sanitized = name
    .replaceAll(LINE_BREAKING, " ")
    .replaceAll(/[<>`]/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return sanitized.length === 0 ? "folder" : truncateCodePoints(sanitized, FOLDER_NAME_MAX_LENGTH);
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

const folderProjectId = (value: string) =>
  value.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim();

/** Config paths come from disk; keep each a bounded single-line token that cannot close the block. */
function configEntryPath(value: string): string {
  const sanitized = value
    .replaceAll(LINE_BREAKING, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replaceAll("`", "")
    .replaceAll(/\s+/g, " ")
    .trim();
  return truncateCodePoints(sanitized, CONFIG_ENTRY_MAX_LENGTH);
}

function sanitizeConfigEntries(entries: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (entries === undefined) return [];
  return entries.map(configEntryPath).filter((entry) => entry.length > 0);
}

function fitConfigCategoryLine(
  category: ConfigCategory,
  entries: ReadonlyArray<string>,
  remainingBudget: number,
): { readonly line: string; readonly cost: number } | undefined {
  if (entries.length === 0) return undefined;
  const maxLineBytes = remainingBudget - 1;
  if (maxLineBytes <= 0) return undefined;

  const prefix = `  ${category}: `;
  const fullLine = `${prefix}${entries.join(", ")}`;
  const fullBytes = byteLength(fullLine);
  if (fullBytes <= maxLineBytes) {
    return { line: fullLine, cost: fullBytes + 1 };
  }

  let best: { readonly line: string; readonly cost: number } | undefined;
  let current = prefix;
  for (let index = 0; index < entries.length - 1; index++) {
    const entry = entries[index];
    if (entry === undefined) break;
    current = index === 0 ? `${current}${entry}` : `${current}, ${entry}`;
    const omitted = entries.length - (index + 1);
    const candidate = `${current}, +${omitted} more`;
    const candidateBytes = byteLength(candidate);
    if (candidateBytes > maxLineBytes) break;
    best = { line: candidate, cost: candidateBytes + 1 };
  }

  return best;
}

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";

  const normalizedFolders = workspace.folders.map((folder) => {
    const kind = folder.isGitRepository ? "Git repository" : "folder";
    const projectTag =
      folder.projectId === undefined ? "" : `, projectId: ${folderProjectId(folder.projectId)}`;
    return {
      header: `- ${folderLabel(folder.name)} (${kind}${projectTag}): ${folderPath(folder.path)}`,
      instructions: sanitizeConfigEntries(folder.config?.instructions),
      skills: sanitizeConfigEntries(folder.config?.skills),
      agents: sanitizeConfigEntries(folder.config?.agents),
    };
  });

  const hasSubprojectConfigs = normalizedFolders.some(
    (folder) =>
      folder.instructions.length > 0 || folder.skills.length > 0 || folder.agents.length > 0,
  );
  const hasManagedProjects = workspace.folders.some((folder) => folder.projectId !== undefined);

  const intro = [
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(hasSubprojectConfigs
      ? [
          "Subproject instructions, skills, and agents listed below do not auto-load from the root: read a folder's relevant files (paths relative to that folder) before working in it.",
        ]
      : []),
    ...(hasManagedProjects
      ? [
          "For deep work inside one subproject, you can also delegate with target.projectId so the child runs natively in that repo.",
        ]
      : []),
  ].join(" ");

  const head = [
    "<workspace_folders>",
    intro,
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const availableAfterBase =
    WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n"));

  // Pass 1 reserves room for folder headers first so verbose config lists cannot evict folders.
  const shownFolders: Array<{
    readonly folder: (typeof normalizedFolders)[number];
    readonly configLines: Array<string>;
  }> = [];
  let usedHeaderBytes = 0;
  for (let index = 0; index < normalizedFolders.length; index++) {
    const folder = normalizedFolders[index];
    if (folder === undefined) break;
    const headerCost = byteLength(folder.header) + 1;
    const remainingCount = normalizedFolders.length - (index + 1);
    const notListedCost =
      remainingCount > 0 ? byteLength(`- Not listed: ${remainingCount} more`) + 1 : 0;
    if (usedHeaderBytes + headerCost + notListedCost > availableAfterBase) break;
    usedHeaderBytes += headerCost;
    shownFolders.push({ folder, configLines: [] });
  }

  const hidden = normalizedFolders.length - shownFolders.length;
  const notListedLine = hidden > 0 ? `- Not listed: ${hidden} more` : undefined;
  const notListedBytes = notListedLine === undefined ? 0 : byteLength(notListedLine) + 1;
  let remainingBudget = availableAfterBase - usedHeaderBytes - notListedBytes;

  // Pass 2 distributes remaining bytes by category priority so instructions outrank skills and agents.
  for (const category of CONFIG_CATEGORIES) {
    if (remainingBudget <= 1) break;
    for (const shown of shownFolders) {
      const fitted = fitConfigCategoryLine(category, shown.folder[category], remainingBudget);
      if (fitted === undefined) continue;
      shown.configLines.push(fitted.line);
      remainingBudget -= fitted.cost;
      if (remainingBudget <= 1) break;
    }
  }

  const renderedFolders = shownFolders.flatMap((shown) => [
    shown.folder.header,
    ...shown.configLines,
  ]);

  return [
    ...head,
    ...renderedFolders,
    ...(notListedLine === undefined ? [] : [notListedLine]),
    ...tail,
  ].join("\n");
}
