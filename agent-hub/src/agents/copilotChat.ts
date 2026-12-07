import type { SessionEvent } from "@github/copilot-sdk";
import type { ChatBackend, ChatEvent, ChatSession, ChatSessionSpec } from "../chat.ts";
import type { CopilotService } from "../copilot/service.ts";
import { describeTool, sessionName } from "./copilotDriver.ts";

/** Runs live chats as Copilot SDK sessions on the hub's shared runtime. */
export class CopilotChatBackend implements ChatBackend {
  private readonly copilot: Pick<CopilotService, "requireClient" | "deleteSessions">;

  constructor(copilot: Pick<CopilotService, "requireClient" | "deleteSessions">) {
    this.copilot = copilot;
  }

  async open(spec: ChatSessionSpec): Promise<ChatSession> {
    const client = await this.copilot.requireClient();
    const config = {
      model: spec.model,
      workingDirectory: spec.workingDirectory,
      systemMessage: { mode: "append" as const, content: spec.systemPrompt },
      skillDirectories: spec.skillDirectories,
      disabledSkills: spec.disabledSkills,
      // Folder-level instruction files (a nested AGENTS.md) load when the agent reads files in their folders.
      enableOnDemandInstructionDiscovery: true,
      streaming: true,
      includeSubAgentStreamingEvents: false,
      onPermissionRequest: spec.onPermission,
      onEvent: (event: SessionEvent) => forwardChatEvent(event, spec.workingDirectory, spec.onEvent),
    };
    const session = spec.resume
      ? await client.resumeSession(spec.sessionId, config)
      : await client.createSession({ ...config, sessionId: spec.sessionId, name: sessionName(spec.name), trustWorkingDirectory: "session" });
    return {
      async send(prompt) {
        await session.send({ prompt });
      },
      async abort() {
        await session.abort();
      },
      async setModel(model) {
        await session.setModel(model);
      },
      async dispose() {
        await session.disconnect().catch(() => undefined);
      },
    };
  }

  async remove(sessionId: string): Promise<void> {
    await this.copilot.deleteSessions([sessionId]);
  }
}

export function forwardChatEvent(event: SessionEvent, cwd: string, emit: (event: ChatEvent) => void): void {
  // The main agent's answer only; sub-agents' tool calls still show what the session is doing.
  const subAgent = Boolean((event as { agentId?: string }).agentId);
  switch (event.type) {
    case "assistant.message_delta":
      if (!subAgent) emit({ type: "delta", messageId: event.data.messageId, text: event.data.deltaContent });
      break;
    case "assistant.message":
      if (!subAgent) emit({ type: "message", messageId: event.data.messageId, text: event.data.content ?? "" });
      break;
    case "assistant.intent":
      if (!subAgent) emit({ type: "intent", text: event.data.intent });
      break;
    case "tool.execution_start":
      emit({ type: "tool-start", id: event.data.toolCallId, name: event.data.toolName, label: describeTool(event.data.toolName, event.data.arguments, cwd) });
      break;
    case "tool.execution_complete":
      emit({ type: "tool-done", id: event.data.toolCallId, success: event.data.success, error: event.data.error?.message });
      break;
    case "assistant.usage":
      emit({ type: "usage", inputTokens: event.data.inputTokens ?? 0, outputTokens: event.data.outputTokens ?? 0, premiumRequests: event.data.cost ?? 0 });
      break;
    case "session.error":
      emit({ type: "error", message: event.data.message });
      break;
    case "session.idle":
      if (!subAgent) emit({ type: "idle", aborted: event.data.aborted });
      break;
    default:
      break;
  }
}
