import path from "node:path";
import type { CopilotSession, SessionEvent } from "@github/copilot-sdk";
import type { CopilotService } from "../copilot/service.ts";
import { ROLE_LABELS } from "../types.ts";
import { errorMessage, firstLine, randomId, truncate } from "../util.ts";
import { TurnTimeoutError, type AgentDriver, type AgentHandle, type AgentObserver, type AgentSpec } from "./driver.ts";
import { createPermissionPolicy } from "./policy.ts";
import { buildSubmitTools } from "./tools.ts";

/** Built-in tools a confined agent (the retrospective) never gets: it reads files with view, grep and glob only. */
const CONFINED_EXCLUDED_TOOLS = ["powershell", "read_powershell", "write_powershell", "stop_powershell", "list_powershell", "bash", "create", "edit", "web_fetch", "web_search", "task", "read_agent", "list_agents", "write_agent"];

/** Runs agents as GitHub Copilot SDK sessions on the hub's shared CopilotClient. */
export class CopilotAgentDriver implements AgentDriver {
  private readonly copilot: CopilotService;

  constructor(copilot: CopilotService) {
    this.copilot = copilot;
  }

  async start(spec: AgentSpec): Promise<AgentHandle> {
    const client = await this.copilot.requireClient();
    const sessionId = `hub-${spec.taskId.toLowerCase()}-${spec.role}-${randomId(6)}`;
    const toolNames = new Map<string, string>();
    const sessionState = path.join(this.copilot.copilotHome, "session-state");
    const policy = createPermissionPolicy({
      readOnly: spec.readOnly,
      executeOnly: spec.executeOnly,
      workingDirectory: spec.workingDirectory,
      // A confined agent must not read other sessions' state: their logs are what the retrospective keeps from models.
      scratchRoots: [spec.confined ? path.join(sessionState, sessionId) : sessionState],
      readRoots: [...spec.skillDirectories, ...(spec.readRoots ?? [])],
      confined: spec.confined,
    });

    const session = await client.createSession({
      sessionId,
      name: sessionName(`${spec.taskId} ${ROLE_LABELS[spec.role]} - ${spec.title}`),
      model: spec.model,
      workingDirectory: spec.workingDirectory,
      trustWorkingDirectory: "session",
      systemMessage: { mode: "append", content: spec.systemPrompt },
      tools: buildSubmitTools(spec.submit),
      ...(spec.confined ? { excludedTools: CONFINED_EXCLUDED_TOOLS } : {}),
      skillDirectories: spec.skillDirectories,
      disabledSkills: spec.disabledSkills,
      // Folder-level instruction files (a nested AGENTS.md) load when the agent reads files in their folders.
      enableOnDemandInstructionDiscovery: true,
      onPermissionRequest: (request) => {
        const decision = policy(request);
        if (decision.kind === "approve-once" && request.kind === "write") {
          for (const file of writtenFiles(request, spec.workingDirectory)) spec.observer.onWrite?.(file);
        }
        return decision;
      },
      onUserInputRequest: async (request) => {
        const choices = request.choices ?? [];
        const answer = await spec.askUser({
          question: request.question,
          choices,
          allowFreeform: request.allowFreeform ?? true,
        });
        return { answer, wasFreeform: !choices.includes(answer) };
      },
      streaming: true,
      includeSubAgentStreamingEvents: false,
      coauthorEnabled: false,
      onEvent: (event) => forwardEvent(event, spec.observer, toolNames, spec.workingDirectory),
    });
    if (spec.excludedInstructions?.length) await excludeInstructions(session, spec.excludedInstructions, spec.workingDirectory, spec.observer);

    return {
      sessionId,
      async send(prompt: string) {
        try {
          const message = await session.sendAndWait({ prompt }, spec.turnTimeoutMs);
          return { lastMessage: message?.data.content };
        } catch (error) {
          // sendAndWait stops waiting at the timeout but leaves the turn running in the session.
          if (/^Timeout after \d+ms waiting/.test(errorMessage(error))) throw new TurnTimeoutError(spec.turnTimeoutMs);
          throw error;
        }
      },
      async abort() {
        await session.abort().catch(() => undefined);
      },
      async dispose() {
        await session.disconnect().catch(() => undefined);
      },
    };
  }
}

/**
 * Best effort: keeps instruction files that do not apply to the agent's role out of its system prompt (the runtime
 * loads instructions as the coding agent does). The agent's instructions also tell it to ignore them.
 */
async function excludeInstructions(session: CopilotSession, files: readonly string[], cwd: string, observer: AgentObserver): Promise<void> {
  const normalize = (file: string) => (path.isAbsolute(file) ? path.relative(cwd, file) : file).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const excluded = new Set(files.map(normalize));
  try {
    const { sources } = await session.rpc.instructions.getSources();
    const ids = sources.filter((source) => excluded.has(normalize(source.sourcePath))).map((source) => source.id);
    if (!ids.length) return;
    const { success } = await session.rpc.options.update({ disabledInstructionSources: ids });
    if (!success) throw new Error("the runtime did not apply the change");
  } catch (error) {
    observer.onInfo(`Could not unload the instruction files excluded from code review (${errorMessage(error)}); the reviewer is told to ignore them`);
  }
}

/** Relays a session event to the agent's observer (events of the agent's own sub-agents only partly). */
export function forwardEvent(event: SessionEvent, observer: AgentObserver, toolNames: Map<string, string>, cwd: string): void {
  observer.onHeartbeat();
  const subAgent = Boolean((event as { agentId?: string }).agentId);
  switch (event.type) {
    case "assistant.message_delta":
      if (!subAgent) observer.onDelta(event.data.messageId, event.data.deltaContent);
      break;
    case "assistant.message":
      if (!subAgent && event.data.content?.trim()) observer.onMessage(event.data.content);
      break;
    case "assistant.intent":
      if (!subAgent) observer.onIntent(event.data.intent);
      break;
    case "tool.execution_start":
      toolNames.set(event.data.toolCallId, event.data.toolName);
      observer.onToolStart({
        id: event.data.toolCallId,
        name: event.data.toolName,
        label: describeTool(event.data.toolName, event.data.arguments, cwd),
        subAgent,
        ...toolTarget(event.data.toolName, event.data.arguments, cwd),
      });
      break;
    case "tool.execution_complete":
      observer.onToolDone({
        id: event.data.toolCallId,
        name: toolNames.get(event.data.toolCallId) ?? "tool",
        success: event.data.success,
        error: event.data.error?.message,
      });
      toolNames.delete(event.data.toolCallId);
      break;
    case "skill.invoked":
      if (!subAgent && event.data.name) observer.onSkill?.({ name: event.data.name, path: event.data.path });
      break;
    case "assistant.usage":
      observer.onUsage({
        inputTokens: event.data.inputTokens ?? 0,
        outputTokens: event.data.outputTokens ?? 0,
        premiumRequests: event.data.cost ?? 0,
      });
      break;
    case "session.error":
      observer.onError(event.data.message);
      break;
    case "subagent.started":
      observer.onInfo(`Sub-agent started: ${event.data.agentDisplayName}`);
      break;
    case "subagent.failed":
      observer.onInfo(`Sub-agent failed: ${event.data.agentDisplayName}: ${event.data.error}`);
      break;
    case "session.compaction_start":
      observer.onInfo("Compacting conversation context…");
      break;
    default:
      break;
  }
}

const ARGUMENT_KEYS = ["command", "path", "pattern", "url", "query", "description", "prompt"];

/** The files a write request writes: the file it names and, for an edit of several files at once, each one it creates or changes. */
export function writtenFiles(request: { fileName?: string; fileEdits?: ReadonlyArray<{ after?: { path: string } }> }, cwd: string): string[] {
  const files = [request.fileName, ...(request.fileEdits ?? []).map((edit) => edit.after?.path)].filter((file): file is string => Boolean(file?.trim()));
  return [...new Set(files.map((file) => path.resolve(cwd, file)))];
}

/** The skill a skill tool call loads, or the file a read tool views (`view`, or an editor tool's view command). */
export function toolTarget(name: string, args: unknown, cwd: string): { skill?: string; file?: string } {
  if (!isRecord(args)) return {};
  if (name === "skill") {
    const skill = typeof args.skill === "string" ? args.skill : Object.values(args).find((value): value is string => typeof value === "string");
    return skill?.trim() ? { skill: skill.trim() } : {};
  }
  const reads = name === "view" || name === "read_file" || (args.command === "view" && name !== "powershell" && name !== "bash");
  return reads && typeof args.path === "string" && args.path.trim() ? { file: path.resolve(cwd, args.path.trim()) } : {};
}

export function describeTool(name: string, args: unknown, cwd: string): string {
  if (name === "submit_work") return "Submitting work for review";
  if (name === "submit_review") {
    const verdict = isRecord(args) && typeof args.verdict === "string" ? args.verdict.replace("_", " ") : "";
    return `Submitting review${verdict ? ` (${verdict})` : ""}`;
  }
  if (name === "submit_test_results") {
    const status = isRecord(args) && typeof args.status === "string" ? args.status : "";
    return `Submitting test results${status ? ` (${status})` : ""}`;
  }
  if (name === "submit_plan") {
    const stages = isRecord(args) && Array.isArray(args.stages) ? args.stages.filter((stage) => typeof stage === "string").join(" → ") : "";
    return `Submitting plan${stages ? ` (${stages})` : ""}`;
  }
  if (name === "submit_findings") {
    const count = isRecord(args) && Array.isArray(args.comments) ? args.comments.length : null;
    return `Submitting review findings${count !== null ? ` (${count} comment${count === 1 ? "" : "s"})` : ""}`;
  }
  if (name === "submit_positions") return "Submitting positions on the other reviewer's comments";
  if (name === "submit_final_review") {
    const count = isRecord(args) && Array.isArray(args.comments) ? args.comments.length : null;
    return `Submitting the final review${count !== null ? ` (${count} comment${count === 1 ? "" : "s"})` : ""}`;
  }
  if (name === "submit_signoff") {
    const agree = isRecord(args) && typeof args.agree === "boolean" ? (args.agree ? " (agrees)" : " (objects)") : "";
    return `Signing off on the final review${agree}`;
  }
  if (name === "submit_retro") {
    const count = isRecord(args) && Array.isArray(args.candidates) ? args.candidates.length : null;
    return `Submitting the retrospective${count !== null ? ` (${count} proposal${count === 1 ? "" : "s"})` : ""}`;
  }
  if (name === "skill") {
    const skill = isRecord(args) ? Object.values(args).find((value): value is string => typeof value === "string" && value.trim().length > 0) : undefined;
    return skill ? `Loading skill: ${truncate(skill, 80)}` : "Loading a skill";
  }
  if (!isRecord(args)) return name;
  for (const key of ARGUMENT_KEYS) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim()) continue;
    let text = firstLine(value);
    if (key === "path") text = relativeTo(cwd, text);
    return `${name}: ${truncate(text, 160)}`;
  }
  return name;
}

function relativeTo(cwd: string, target: string): string {
  if (!path.isAbsolute(target)) return target;
  const relative = path.relative(cwd, target);
  return relative && !relative.startsWith("..") ? relative.replaceAll("\\", "/") : target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Session names must be <=100 chars with no quotes, control characters, or surrounding spaces. */
export function sessionName(raw: string): string {
  return truncate(raw.replace(/["\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim(), 100).trim();
}
