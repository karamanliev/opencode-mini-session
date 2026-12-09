import { describe, expect, it } from "vitest";
import { createLiveTranscript, mergeTranscript } from "../src/live";

const base = { sessionID: "s", assistantMessageID: "a1" };
const model = { id: "m", providerID: "p" };

function started(live: ReturnType<typeof createLiveTranscript>, at = 10) {
  live.apply({
    type: "session.step.started",
    created: at,
    data: { ...base, agent: "build", model, started: at },
  });
}

describe("createLiveTranscript", () => {
  it("builds an assistant message from streamed text and reasoning events", () => {
    const live = createLiveTranscript();
    started(live);
    live.apply({ type: "session.reasoning.started", created: 11, data: base });
    live.apply({ type: "session.reasoning.delta", data: { ...base, delta: "think" } });
    live.apply({ type: "session.reasoning.ended", created: 12, data: { ...base, text: "thinking" } });
    live.apply({ type: "session.text.started", data: base });
    live.apply({ type: "session.text.delta", data: { ...base, delta: "si" } });
    live.apply({ type: "session.text.delta", data: { ...base, delta: "x" } });
    live.apply({ type: "session.step.ended", created: 13, data: { ...base, finish: "stop" } });

    const [message] = live.list();
    expect(message).toMatchObject({
      id: "a1",
      type: "assistant",
      finish: "stop",
      time: { created: 10, completed: 13 },
      content: [
        { type: "reasoning", text: "thinking", time: { created: 11, completed: 12 } },
        { type: "text", text: "six" },
      ],
    });
  });

  it("tracks tool input, execution and completion", () => {
    const live = createLiveTranscript();
    started(live);
    const tool = { ...base, id: "t1" };
    live.apply({ type: "session.tool.input.started", created: 11, data: { ...tool, name: "read" } });
    live.apply({ type: "session.tool.input.delta", data: { ...tool, delta: "{\"a\"" } });
    live.apply({ type: "session.tool.input.ended", data: { ...tool, text: "{\"a\":1}" } });
    live.apply({ type: "session.tool.called", created: 12, data: { ...tool, input: { a: 1 } } });
    expect(live.list()[0].content[0]).toMatchObject({ state: { status: "running", input: { a: 1 } } });
    live.apply({ type: "session.tool.success", created: 13, data: { ...tool, metadata: {}, content: [] } });
    expect(live.list()[0].content[0]).toMatchObject({
      name: "read",
      state: { status: "completed", input: { a: 1 } },
      time: { completed: 13 },
    });
  });

  it("ignores events for unknown messages and reports unhandled types", () => {
    const live = createLiveTranscript();
    expect(live.apply({ type: "session.text.delta", data: { ...base, delta: "x" } })).toBe(false);
    started(live);
    expect(live.apply({ type: "session.usage.updated", data: base })).toBe(false);
    expect(live.apply({ type: "session.text.delta", data: { ...base, delta: "x" } })).toBe(true);
  });
});

describe("mergeTranscript", () => {
  const user = { id: "u1", type: "user", text: "q", time: { created: 1 } } as any;
  const live = (completed?: number) => {
    const transcript = createLiveTranscript();
    started(transcript, 5);
    transcript.apply({ type: "session.text.started", data: base });
    transcript.apply({ type: "session.text.delta", data: { ...base, delta: "live" } });
    if (completed) {
      transcript.apply({ type: "session.step.ended", created: completed, data: base });
    }
    return transcript.list();
  };

  it("appends live-only messages in creation order", () => {
    const merged = mergeTranscript([user], live());
    expect(merged.map((message) => message.id)).toEqual(["u1", "a1"]);
  });

  it("prefers the live copy while the durable one is unfinished", () => {
    const durable = { id: "a1", type: "assistant", time: { created: 5 }, content: [] } as any;
    const [, message] = mergeTranscript([user, durable], live());
    expect((message as any).content[0].text).toBe("live");
  });

  it("prefers the durable copy once it completed", () => {
    const durable = {
      id: "a1", type: "assistant", time: { created: 5, completed: 9 },
      content: [{ type: "text", text: "durable" }],
    } as any;
    const merged = mergeTranscript([user, durable], live(8));
    expect(merged).toHaveLength(2);
    expect((merged[1] as any).content[0].text).toBe("durable");
  });
});
