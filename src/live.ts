import type { SessionMessageInfo } from "@opencode/client";

type AssistantMessage = Extract<SessionMessageInfo, { type: "assistant" }>;
type AssistantContent = AssistantMessage["content"][number];

export type LiveEvent = {
  type: string;
  created?: number;
  data: Record<string, any>;
};

/**
 * Plugin-owned projection of the assistant messages streamed through host
 * events. The host's own store is evicted for background sessions (the mini
 * session is one), so live content is rebuilt here instead of read back from
 * `ctx.data.session.message`. It mirrors the host reducer for assistant events.
 */
export function createLiveTranscript() {
  const messages = new Map<string, AssistantMessage>();

  const find = (event: LiveEvent): AssistantMessage | undefined => {
    const id = event.data.assistantMessageID;
    return typeof id === "string" ? messages.get(id) : undefined;
  };

  const latest = <Type extends AssistantContent["type"]>(
    message: AssistantMessage,
    type: Type,
  ) => {
    for (let index = message.content.length - 1; index >= 0; index -= 1) {
      const content = message.content[index];
      if (content.type === type) {
        return content as Extract<AssistantContent, { type: Type }>;
      }
    }
    return undefined;
  };

  const tool = (message: AssistantMessage, id: unknown) =>
    message.content.find(
      (content): content is Extract<AssistantContent, { type: "tool" }> =>
        content.type === "tool" && content.id === id,
    );

  const applyEvent = (event: LiveEvent): boolean => {
    const data = event.data;
    if (event.type === "session.step.started") {
      const id = data.assistantMessageID;
      if (typeof id !== "string") return false;
      const existing = messages.get(id);
      if (existing) {
        existing.agent = data.agent;
        existing.model = data.model;
        existing.time = { created: data.started ?? existing.time.created };
        existing.finish = undefined;
        existing.error = undefined;
        existing.retry = undefined;
        return true;
      }
      messages.set(id, {
        id,
        type: "assistant",
        agent: data.agent,
        model: data.model,
        content: [],
        time: { created: data.started ?? event.created ?? Date.now() },
      } as AssistantMessage);
      return true;
    }

    const message = find(event);
    if (!message) return false;

    switch (event.type) {
      case "session.step.streamed":
        message.time.streamed = event.created;
        return true;
      case "session.step.first-token":
        (message.time as { firstToken?: number }).firstToken = event.created;
        return true;
      case "session.step.ended":
      case "session.step.failed":
        message.time.completed = event.created ?? Date.now();
        message.finish =
          data.finish ?? (event.type === "session.step.failed" ? "error" : undefined);
        if (data.error) message.error = data.error;
        if (data.cost !== undefined) message.cost = data.cost;
        if (data.tokens !== undefined) message.tokens = data.tokens;
        message.retry = undefined;
        return true;
      case "session.retry.scheduled":
        message.retry = { attempt: data.attempt, at: data.at, error: data.error };
        return true;
      case "session.text.started":
        message.content.push({ type: "text", text: "" });
        return true;
      case "session.text.delta": {
        const text = latest(message, "text");
        if (text) text.text += data.delta ?? "";
        else message.content.push({ type: "text", text: data.delta ?? "" });
        return true;
      }
      case "session.text.ended": {
        const text = latest(message, "text");
        if (typeof data.text !== "string") return true;
        if (text) text.text = data.text;
        else message.content.push({ type: "text", text: data.text });
        return true;
      }
      case "session.reasoning.started":
        message.content.push({
          type: "reasoning",
          text: "",
          native: data.native,
          time: { created: event.created ?? Date.now() },
        } as AssistantContent);
        return true;
      case "session.reasoning.delta": {
        const reasoning = latest(message, "reasoning");
        if (reasoning) reasoning.text += data.delta ?? "";
        return true;
      }
      case "session.reasoning.ended": {
        const reasoning = latest(message, "reasoning");
        if (!reasoning) return true;
        if (typeof data.text === "string") reasoning.text = data.text;
        reasoning.time = {
          created: reasoning.time?.created ?? event.created ?? Date.now(),
          completed: event.created ?? Date.now(),
        };
        return true;
      }
      case "session.tool.input.started":
        message.content.push({
          type: "tool",
          id: data.id,
          name: data.name,
          time: { created: event.created ?? Date.now() },
          state: { status: "streaming", input: "" },
        } as AssistantContent);
        return true;
      case "session.tool.input.delta": {
        const target = tool(message, data.id);
        if (target?.state.status === "streaming") {
          target.state.input += data.delta ?? "";
        }
        return true;
      }
      case "session.tool.input.ended": {
        const target = tool(message, data.id);
        if (target?.state.status === "streaming" && typeof data.text === "string") {
          target.state.input = data.text;
        }
        return true;
      }
      case "session.tool.called": {
        const target = tool(message, data.id);
        if (!target) return true;
        target.time = { ...target.time, ran: event.created };
        target.state = {
          status: "running",
          input: data.input,
          metadata: {},
        } as unknown as typeof target.state;
        return true;
      }
      case "session.tool.progress": {
        const target = tool(message, data.id);
        if (target?.state.status === "running") target.state.metadata = data.metadata;
        return true;
      }
      case "session.tool.success": {
        const target = tool(message, data.id);
        if (!target || target.state.status !== "running") return true;
        target.state = {
          status: "completed",
          input: target.state.input,
          metadata: data.metadata,
          content: Array.isArray(data.content) ? [...data.content] : [],
        } as unknown as typeof target.state;
        target.time = { ...target.time, completed: event.created };
        return true;
      }
      case "session.tool.failed": {
        const target = tool(message, data.id);
        if (
          !target ||
          (target.state.status !== "streaming" && target.state.status !== "running")
        ) {
          return true;
        }
        target.state = {
          status: "error",
          error: data.error,
          input: typeof target.state.input === "string" ? {} : target.state.input,
          metadata: data.metadata,
          content: data.content,
        } as unknown as typeof target.state;
        target.time = { ...target.time, completed: event.created };
        return true;
      }
      default:
        return false;
    }
  };

  return {
    apply: applyEvent,
    /** Assistant messages built from events, in arrival order. */
    list: (): readonly AssistantMessage[] => [...messages.values()],
  };
}

export type LiveTranscript = ReturnType<typeof createLiveTranscript>;

/**
 * Overlays live assistant messages on the durable transcript read from the
 * server. A live message is only used while the server copy is missing or has
 * not completed; afterwards the durable copy is authoritative.
 */
export function mergeTranscript(
  durable: readonly SessionMessageInfo[],
  live: readonly AssistantMessage[],
): SessionMessageInfo[] {
  if (live.length === 0) return [...durable];
  const liveByID = new Map(live.map((message) => [message.id, message]));
  const merged: SessionMessageInfo[] = durable.map((message) => {
    if (message.type !== "assistant") return message;
    const replacement = liveByID.get(message.id);
    if (!replacement) return message;
    liveByID.delete(message.id);
    return message.time.completed === undefined ? replacement : message;
  });
  for (const message of liveByID.values()) {
    // Keep the durable order; place a live-only message by creation time.
    const at = merged.findIndex(
      (existing) => timeCreated(existing) > timeCreated(message),
    );
    if (at === -1) merged.push(message);
    else merged.splice(at, 0, message);
  }
  return merged;
}

function timeCreated(message: SessionMessageInfo): number {
  const time = (message as { time?: { created?: number } }).time;
  return time?.created ?? 0;
}
