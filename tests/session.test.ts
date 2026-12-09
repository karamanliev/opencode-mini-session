import { afterEach, describe, expect, it, vi } from "vitest";

const { buildCopiedContext, getSessionEntries, resolveRuntimeMiniAgent } =
  vi.hoisted(() => ({
    buildCopiedContext: vi.fn(() => ({
      text: "main context",
      usedTokens: 31_000,
      totalAvailableTokens: 31_000,
    })),
    getSessionEntries: vi.fn(() => []),
    resolveRuntimeMiniAgent: vi.fn(),
  }));

vi.mock("../src/agent", async () => {
  const actual = await vi.importActual<typeof import("../src/agent")>(
    "../src/agent",
  );
  return {
    ...actual,
    resolveRuntimeMiniAgent,
  };
});

vi.mock("../src/context", () => ({
  getSessionEntries,
  buildCopiedContext,
}));

import {
  openMiniSession,
  openModelPicker,
  startQuestion,
  clampContextText,
  type MiniSessionOptions,
} from "../src/session";
import type {
  ActiveDialogController,
  MiniConfig,
  ModelPreferenceState,
  OverlayState,
  SessionEntry,
  ThinkingPreferenceState,
} from "../src/types";

const MODEL = {
  id: "claude-sonnet-4.6",
  modelID: "claude-sonnet-4.6",
  providerID: "anthropic",
  name: "Claude Sonnet 4.6",
  limit: { context: 200_000, output: 8_000 },
  variants: [{ id: "fast" }],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function config(overrides: Partial<MiniConfig> = {}): MiniConfig {
  return {
    model: null,
    variant: null,
    agent: null,
    tokenLimit: 50_000,
    keybind: "alt+b",
    freshKeybind: "alt+n",
    enableThinking: false,
    toggleThinkingKeybind: "alt+t",
    tools: ["read", "glob", "grep", "webfetch", "websearch"],
    continueKeybind: "alt+y",
    ...overrides,
  };
}

function fakeCtx() {
  return {
    location: { directory: "/tmp/project" },
    renderer: {
      currentFocusedRenderable: undefined,
      requestRender: vi.fn(),
      isOsc52Supported: vi.fn(() => true),
      copyToClipboardOSC52: vi.fn(() => true),
    },
    ui: {
      toast: { show: vi.fn() },
      router: {
        current: () => ({ type: "session", sessionID: "session-1" }),
      },
    },
    client: {
      session: {
        context: vi.fn(async () => []),
        create: vi.fn(async () => ({ id: "mini-session" })),
        remove: vi.fn(async () => {}),
        interrupt: vi.fn(async () => ({})),
        prompt: vi.fn(async () => ({})),
        switchModel: vi.fn(async () => {}),
        instructions: { entry: { put: vi.fn(async () => {}) } },
      },
      model: {
        list: vi.fn(async () => ({ data: [MODEL] })),
        default: vi.fn(async () => ({ data: MODEL })),
      },
      provider: {
        list: vi.fn(async () => ({
          data: [{ id: "anthropic", name: "Anthropic" }],
        })),
      },
    },
    data: {
      on: vi.fn(() => () => {}),
      listen: vi.fn(() => () => {}),
      session: { message: { list: vi.fn(() => []) } },
    },
  } as any;
}

function dialogCtx(selection: unknown) {
  const ctx = fakeCtx();
  ctx.ui.dialog = { select: vi.fn(async () => selection) };
  return ctx;
}

function startOptions(
  overrides: Partial<MiniSessionOptions> = {},
): MiniSessionOptions {
  return {
    ctx: fakeCtx(),
    config: config(),
    mode: "main",
    sessionID: "session-1",
    setOverlay: vi.fn(),
    active: { get: () => undefined, set: vi.fn() },
    modelPreference: { get: () => undefined, set: vi.fn() },
    thinkingPreference: { get: () => false, set: vi.fn() },
    continuePreference: { get: () => "queue", set: vi.fn() },
    openPickerFn: vi.fn(),
    ...overrides,
  };
}

function captureHandlers(ctx: ReturnType<typeof fakeCtx>) {
  const handlers: Record<string, (event: any) => void> = {};
  let listener: (event: any) => void = () => {};
  ctx.data.listen.mockImplementation((handler: (event: any) => void) => {
    listener = handler;
    return () => {};
  });
  ctx.data.on.mockImplementation(
    (name: string, handler: (event: any) => void) => {
      handlers[name] = handler;
      return () => {};
    },
  );
  return new Proxy(handlers, {
    get: (_, name: string) => (event: any) => {
      listener({ details: { type: name, ...event } });
      handlers[name]?.(event);
    },
  });
}

function assistantEntry(options: {
  id: string;
  text: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  completed?: boolean;
}): SessionEntry {
  return {
    info: {
      id: options.id,
      type: "assistant",
      agent: "build",
      model: { id: "claude-sonnet-4.6", providerID: "anthropic", variant: "fast" },
      time: options.completed
        ? { created: 0, completed: Date.now() }
        : { created: 0 },
      tokens:
        options.inputTokens !== undefined
          ? {
              input: options.inputTokens,
              output: 0,
              reasoning: 0,
              cache: {
                read: options.cacheReadTokens ?? 0,
                write: options.cacheWriteTokens ?? 0,
              },
            }
          : undefined,
    },
    parts: [{ type: "text", text: options.text }],
  } as unknown as SessionEntry;
}

function assistantMessage(options: {
  id: string;
  text: string;
  created?: number;
  completed?: boolean;
}) {
  const created = options.created ?? 0;
  return {
    id: options.id,
    type: "assistant",
    agent: "build",
    model: { id: "claude-sonnet-4.6", providerID: "anthropic", variant: "fast" },
    time: options.completed ? { created, completed: created + 1 } : { created },
    content: [{ type: "text", text: options.text }],
  };
}

function resolvedAgent() {
  return {
    mode: "plugin-managed",
    requestedAgent: null,
    agent: null,
    permission: [],
    permissionSource: "plugin-managed",
    tools: ["read", "glob", "grep", "webfetch"],
    notices: [],
  };
}

function fakeScroller(
  options: {
    scrollTop?: number;
    scrollHeight?: number;
    viewportHeight?: number;
  } = {},
) {
  const scroller = {
    scrollTop: options.scrollTop ?? 0,
    scrollHeight: options.scrollHeight ?? 20,
    viewport: { height: options.viewportHeight ?? 10 },
    scrollTo: vi.fn((position: number) => {
      scroller.scrollTop =
        position === Number.MAX_SAFE_INTEGER
          ? Math.max(0, scroller.scrollHeight - scroller.viewport.height)
          : position;
    }),
    scrollBy: vi.fn((delta: number) => {
      scroller.scrollTop = Math.max(
        0,
        Math.min(
          scroller.scrollTop + delta,
          Math.max(0, scroller.scrollHeight - scroller.viewport.height),
        ),
      );
    }),
  };
  return scroller;
}

async function flushMicrotasks(times = 20) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

async function flushTimers() {
  await vi.advanceTimersByTimeAsync(0);
  await flushMicrotasks();
}

async function flushScrollTimer() {
  await vi.advanceTimersByTimeAsync(0);
}

async function flushStreamingRender() {
  await vi.advanceTimersByTimeAsync(51);
  await flushScrollTimer();
}

function captureOverlay() {
  let overlay: OverlayState | undefined;
  return {
    get: () => overlay,
    set: ((next: OverlayState | undefined) => {
      overlay = next;
    }) as any,
  };
}

afterEach(() => {
  vi.useRealTimers();
  buildCopiedContext.mockClear();
  getSessionEntries.mockReset();
  getSessionEntries.mockReturnValue([]);
  resolveRuntimeMiniAgent.mockReset();
});

describe("openMiniSession", () => {
  it("returns false and shows the active dialog when one is already open", () => {
    vi.useFakeTimers();
    const activeDialog = {
      show: vi.fn(),
    } as any;

    const opened = openMiniSession(
      startOptions({
        active: { get: () => activeDialog, set: vi.fn() },
      }),
    );

    expect(opened).toBe(false);
    expect(activeDialog.show).toHaveBeenCalledOnce();
  });

  it("returns true after creating a new dialog", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    let activeDialog: ActiveDialogController | undefined;

    const opened = openMiniSession(
      startOptions({
        active: {
          get: () => activeDialog,
          set: (dialog: ActiveDialogController | undefined) => {
            activeDialog = dialog;
          },
        },
      }),
    );

    expect(opened).toBe(true);
    await flushMicrotasks();
    expect(activeDialog).toBeDefined();
  });
});

describe("startQuestion", () => {
  it("renders streamed events from the local buffer while the host cache stays evicted", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const context = await vi.importActual<typeof import("../src/context")>("../src/context");
    getSessionEntries.mockImplementation(context.getSessionEntries as any);
    // fakeCtx().data.session.message.list always returns [], like a host that
    // evicted the background session's transcript right after each update.
    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    let overlay: OverlayState | undefined;
    await startQuestion(
      startOptions({
        ctx,
        mode: "fresh",
        setOverlay: ((next: OverlayState | undefined) => {
          overlay = next;
        }) as any,
      }),
    );
    expect(overlay?.onSubmit("question")).toBe(true);
    expect(overlay?.state.waitingForResponse).toBe(true);
    const user = { id: "user-1", type: "user", text: "question", time: { created: 1791150249711 } };
    ctx.client.session.context.mockResolvedValue([user]);
    handlers["session.inbox.enqueued"]({ data: { sessionID: "mini-session" } });
    await flushTimers();
    expect(overlay?.state.entries[0].parts).toEqual([{ type: "text", text: "question" }]);
    expect(overlay?.state.waitingForResponse).toBe(true);

    const assistantID = "msg_108dfd6f9001BMVOxknuBqqCE4";
    const emit = async (type: string, created: number, data: Record<string, unknown> = {}) => {
      handlers[type]({ created, data: { sessionID: "mini-session", assistantMessageID: assistantID, ...data } });
      await flushStreamingRender();
    };
    await emit("session.step.started", 1791150249742, {
      agent: "build",
      model: { id: "claude-sonnet-4.6", providerID: "anthropic" },
      started: 1791150249742,
    });
    await emit("session.reasoning.started", 1791150250412);
    expect(overlay?.state.waitingForResponse).toBe(false);
    expect(overlay?.state.entries[1].parts[0]).toMatchObject({ type: "reasoning", text: "" });
    await emit("session.reasoning.delta", 1791150252155, { delta: "r".repeat(388) });
    expect(overlay?.state.entries[1].parts[0]).toMatchObject({ type: "reasoning", text: "r".repeat(388) });
    await emit("session.text.started", 1791150252196);
    await emit("session.reasoning.ended", 1791150252223, { text: "r".repeat(388) });
    await emit("session.text.delta", 1791150252227, { delta: "a".repeat(69) });
    expect(overlay?.state.entries[1].parts).toEqual([
      { type: "reasoning", id: `${assistantID}:reasoning:0`, text: "r".repeat(388),
        time: { created: 1791150250412, completed: 1791150252223 } },
      { type: "text", text: "a".repeat(69) },
    ]);
    await emit("session.text.ended", 1791150252229, { text: "a".repeat(69) });
    await emit("session.step.ended", 1791150252237, { finish: "stop" });
    expect(overlay?.state.waitingForResponse).toBe(false);
    expect(overlay?.state.loading).toBe(true);

    // The durable copy replaces the buffered one once the turn completes.
    ctx.client.session.context.mockResolvedValue([
      user,
      {
        id: assistantID, type: "assistant", agent: "build",
        model: { id: "claude-sonnet-4.6", providerID: "anthropic" },
        time: { created: 1791150249742, completed: 1791150252237 },
        content: [
          { type: "reasoning", text: "r".repeat(388),
            time: { created: 1791150250412, completed: 1791150252223 } },
          { type: "text", text: "a".repeat(69) },
        ],
      },
    ]);
    await emit("session.execution.succeeded", 1791150252244);
    expect(overlay?.state.loading).toBe(false);
    expect(overlay?.state.entries[1].parts).toEqual([
      { type: "reasoning", id: `${assistantID}:reasoning:0`, text: "r".repeat(388),
        time: { created: 1791150250412, completed: 1791150252223 } },
      { type: "text", text: "a".repeat(69) },
    ]);
    expect(overlay?.onSubmit("follow-up")).toBe(true);
    expect(overlay?.state.waitingForResponse).toBe(true);
    handlers["session.usage.updated"]({ data: { sessionID: "mini-session" } });
    await flushTimers();
    expect(overlay?.state.waitingForResponse).toBe(true);

    // A fast text-only response may already be complete by the render tick.
    // Its owning event, not the previous answer, removes the pending spinner.
    ctx.client.session.context.mockResolvedValue([
      user,
      { id: assistantID, type: "assistant", time: { created: 1791150249742, completed: 1791150252237 },
        content: [{ type: "text", text: "a".repeat(69) }] },
      { id: "user-2", type: "user", text: "follow-up", time: { created: 1791150260000 } },
      { id: "assistant-2", type: "assistant", time: { created: 1791150260001, completed: 1791150260002 },
        content: [{ type: "text", text: "Follow-up answer" }] },
    ]);
    handlers["session.text.ended"]({ data: {
      sessionID: "mini-session", assistantMessageID: "assistant-2", ordinal: 0,
    } });
    await flushTimers();
    expect(overlay?.state.waitingForResponse).toBe(false);
    overlay?.onClose();
    await flushMicrotasks();
  });

  it("keeps rendering the reply when the host evicts the cached transcript between events", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const context = await vi.importActual<typeof import("../src/context")>("../src/context");
    getSessionEntries.mockImplementation(context.getSessionEntries as any);
    const ctx = fakeCtx();
    // Reproduces the retention eviction: the cache is populated, then emptied.
    ctx.data.session.message.list.mockReturnValue([]);
    const handlers = captureHandlers(ctx);
    let overlay: OverlayState | undefined;
    await startQuestion(
      startOptions({
        ctx,
        setOverlay: ((next: OverlayState | undefined) => {
          overlay = next;
        }) as any,
      }),
    );
    expect(overlay?.onSubmit("question")).toBe(true);
    const user = { id: "user-1", type: "user", text: "question", time: { created: 1 } };
    const reply = {
      id: "assistant-1", type: "assistant", agent: "build",
      model: { id: "claude-sonnet-4.6", providerID: "anthropic" },
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "six" }],
    };
    ctx.client.session.context.mockResolvedValue([user, reply]);
    handlers["session.execution.succeeded"]({ data: { sessionID: "mini-session" } });
    await flushTimers();
    expect(ctx.data.session.message.list).not.toHaveBeenCalled();
    expect(overlay?.state.loading).toBe(false);
    expect(overlay?.state.waitingForResponse).toBe(false);
    expect(overlay?.state.entries.map((entry) => entry.parts)).toEqual([
      [{ type: "text", text: "question" }],
      [{ type: "text", text: "six" }],
    ]);
    overlay?.onClose();
    await flushMicrotasks();
  });

  const streamAssistant = (
    handlers: ReturnType<typeof captureHandlers>,
    assistantMessageID: string,
    created: number,
    delta?: string,
  ) => {
    const base = { sessionID: "mini-session", assistantMessageID };
    handlers["session.step.started"]({ created, data: {
      ...base, agent: "build", started: created,
      model: { id: "claude-sonnet-4.6", providerID: "anthropic", variant: "fast" },
    } });
    handlers["session.text.started"]({ created, data: base });
    if (delta) handlers["session.text.delta"]({ created, data: { ...base, delta } });
  };

  it.each([
    ["session.execution.succeeded", "session.idle"],
    ["session.idle", "session.execution.succeeded"],
  ])(
    "keeps a follow-up active when %s finishes before the queued %s callback",
    async (firstEvent, delayedEvent) => {
      vi.useFakeTimers();
      resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
      const context = await vi.importActual<typeof import("../src/context")>("../src/context");
      getSessionEntries.mockImplementation(context.getSessionEntries as any);

      const ctx = fakeCtx();
      const handlers = captureHandlers(ctx);
      const firstMessages = [
        assistantMessage({ id: "assistant-1", text: "first answer", completed: true }),
      ];
      const secondMessages = [
        ...firstMessages,
        assistantMessage({ id: "assistant-2", text: "second answer", created: 10, completed: true }),
      ];
      let overlay: OverlayState | undefined;
      let followUp = false;

      await startQuestion(
        startOptions({
          ctx,
          setOverlay: ((next: OverlayState | undefined) => {
            overlay = next;
            if (followUp && next && !next.state.loading) {
              followUp = false;
              next.onSubmit("second question");
            }
          }) as any,
        }),
      );

      expect(overlay?.onSubmit("first question")).toBe(true);
      ctx.client.session.context.mockResolvedValue(firstMessages);
      const event = { data: { sessionID: "mini-session" } };
      followUp = true;
      handlers[firstEvent](event);
      handlers[delayedEvent](event);
      await flushMicrotasks();
      expect(overlay?.state.loading).toBe(true);
      streamAssistant(handlers, "assistant-2", 10, "second answer streaming");
      await flushStreamingRender();

      expect(overlay?.state.loading).toBe(true);
      expect(overlay?.state.entries.map((entry) => entry.info.id)).toEqual([
        "assistant-1",
        "assistant-2",
      ]);
      expect(overlay?.state.entries[1].parts).toEqual([
        { type: "text", text: "second answer streaming" },
      ]);
      expect(overlay?.onSubmit("third question")).toBe(false);

      ctx.client.session.context.mockResolvedValue(secondMessages);
      handlers[firstEvent](event);
      await flushMicrotasks();
      expect(overlay?.state.loading).toBe(false);
      expect(overlay?.state.entries[1].parts).toEqual([
        { type: "text", text: "second answer" },
      ]);
      expect(overlay?.state.messageModels["assistant-2"]).toBe(
        overlay?.state.messageModels["assistant-1"],
      );
      expect(overlay?.state.messageModels["assistant-2"]).toBeDefined();
      overlay?.onClose();
      await flushMicrotasks();
    },
  );

  it.each(["scheduled", "queued-render"])(
    "ignores a %s transcript refresh from the previous question",
    async (phase) => {
      vi.useFakeTimers();
      resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
      const context = await vi.importActual<typeof import("../src/context")>("../src/context");
      getSessionEntries.mockImplementation(context.getSessionEntries as any);

      const ctx = fakeCtx();
      const handlers = captureHandlers(ctx);
      const firstMessages = [
        assistantMessage({ id: "assistant-1", text: "first answer", completed: true }),
      ];
      let overlay: OverlayState | undefined;
      let followUp = false;
      let renders = 0;
      let rendersAfterSubmit = -1;

      await startQuestion(
        startOptions({
          ctx,
          setOverlay: ((next: OverlayState | undefined) => {
            overlay = next;
            renders++;
            if (followUp && next && !next.state.loading) {
              followUp = false;
              next.onSubmit("second question");
              rendersAfterSubmit = renders;
            }
          }) as any,
        }),
      );

      expect(overlay?.onSubmit("first question")).toBe(true);
      const event = { data: { sessionID: "mini-session" } };
      handlers["session.reasoning.delta"](event);
      ctx.client.session.context.mockResolvedValue(firstMessages);
      handlers["session.execution.succeeded"](event);
      if (phase === "queued-render") {
        // Queue the old timer's render after completion, then submit the next
        // question from the completion render before that old callback runs.
        vi.advanceTimersByTime(50);
        followUp = true;
      }
      await flushMicrotasks();
      if (phase === "scheduled") {
        expect(overlay?.state.loading).toBe(false);
        expect(overlay?.onSubmit("second question")).toBe(true);
      } else {
        expect(overlay?.state.loading).toBe(true);
        // No stale render from the previous question after the follow-up.
        expect(renders).toBe(rendersAfterSubmit);
      }
      streamAssistant(handlers, "assistant-2", 10);
      await flushTimers();
      const contextCalls = ctx.client.session.context.mock.calls.length;
      handlers["session.text.delta"]({ data: {
        sessionID: "mini-session", assistantMessageID: "assistant-2", delta: "second answer streaming",
      } });
      await vi.advanceTimersByTimeAsync(250);
      await flushMicrotasks();

      // Deltas render from the local buffer without another server read.
      expect(ctx.client.session.context).toHaveBeenCalledTimes(contextCalls);
      expect(overlay?.state.loading).toBe(true);
      expect(overlay?.state.entries.map((entry) => entry.info.id)).toEqual([
        "assistant-1",
        "assistant-2",
      ]);
      expect(overlay?.state.entries[1].parts).toEqual([
        { type: "text", text: "second answer streaming" },
      ]);
      expect(overlay?.onSubmit("third question")).toBe(false);
      overlay?.onClose();
      await flushMicrotasks();
    },
  );

  it("forces bottom scroll and follows streaming after submitting a prompt", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    const overlay = captureOverlay();
    const scroller = fakeScroller({
      scrollTop: 30,
      scrollHeight: 40,
      viewportHeight: 10,
    });

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set }),
    );

    overlay.get()?.onScroller?.(scroller as any);
    expect(overlay.get()?.onSubmit("hello")).toBe(true);
    await flushScrollTimer();

    expect(scroller.scrollTo).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);

    scroller.scrollHeight += 20;
    handlers["session.text.delta"]({
      data: { sessionID: "mini-session", delta: "answer" },
    });
    await flushStreamingRender();

    expect(scroller.scrollTo).toHaveBeenCalledTimes(2);
    expect(scroller.scrollTop).toBe(50);
  });

  it("stops following streaming after the user scrolls up", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    const overlay = captureOverlay();
    const scroller = fakeScroller({
      scrollTop: 30,
      scrollHeight: 40,
      viewportHeight: 10,
    });

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set }),
    );

    overlay.get()?.onScroller?.(scroller as any);
    expect(overlay.get()?.onSubmit("hello")).toBe(true);
    await flushScrollTimer();

    scroller.scrollTop = 25;
    scroller.scrollHeight += 20;
    handlers["session.text.delta"]({
      data: { sessionID: "mini-session", delta: "answer" },
    });
    await flushStreamingRender();

    expect(scroller.scrollTo).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(25);
  });

  it("registers an active controller before agent resolution completes", async () => {
    vi.useFakeTimers();
    const agentResolution = deferred<any>();
    resolveRuntimeMiniAgent.mockReturnValue(agentResolution.promise);

    const ctx = fakeCtx();
    let activeDialog: ActiveDialogController | undefined;
    const active = {
      get: () => activeDialog,
      set: (dialog: ActiveDialogController | undefined) => {
        activeDialog = dialog;
      },
    };
    const modelPreference: ModelPreferenceState = {
      get: () => undefined,
      set: vi.fn(),
    };
    const thinkingPreference: ThinkingPreferenceState = {
      get: () => false,
      set: vi.fn(),
    };

    const opening = startQuestion(
      startOptions({
        ctx,
        active,
        modelPreference,
        thinkingPreference,
      }),
    );

    await flushMicrotasks();
    expect(activeDialog).toBeDefined();

    await activeDialog?.close();
    agentResolution.resolve(resolvedAgent());

    await opening;
    expect(activeDialog).toBeUndefined();
  });

  it("skips copied context formatting in fresh mode", async () => {
    vi.useFakeTimers();
    const agentResolution = deferred<any>();
    resolveRuntimeMiniAgent.mockReturnValue(agentResolution.promise);

    const opening = startQuestion(
      startOptions({ mode: "fresh" }),
    );

    await flushMicrotasks();
    expect(buildCopiedContext).not.toHaveBeenCalled();

    agentResolution.resolve(resolvedAgent());

    await opening;
  });

  it("shows copied-context usage when main mini opens", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const overlay = captureOverlay();

    await startQuestion(
      startOptions({ setOverlay: overlay.set }),
    );

    expect(overlay.get()?.state.footerCounter).toEqual({
      copiedContext: {
        usedTokens: 31_000,
        totalAvailableTokens: 31_000,
        tokenLimit: 50_000,
        text: "main 31.0K",
        truncated: false,
      },
      miniSession: undefined,
      placeholder: undefined,
    });
  });

  it("shows no counter when fresh mini opens", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const overlay = captureOverlay();

    await startQuestion(
      startOptions({ mode: "fresh", setOverlay: overlay.set }),
    );

    expect(overlay.get()?.state.footerCounter).toEqual({
      copiedContext: undefined,
      miniSession: undefined,
      placeholder: undefined,
    });
  });

  it("shows the update warning passed by the plugin", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        setOverlay: overlay.set,
        getUpdateWarning: () => "New version available: 9.9.9.",
      }),
    );

    expect(overlay.get()?.state.update).toBe("New version available: 9.9.9.");
  });

  it("marks the ephemeral session with cleanup metadata", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();

    await startQuestion(startOptions({ ctx }));

    expect(ctx.client.session.create).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { opencodeMiniSession: true } }),
    );
  });

  it("submits the initial question passed by the slash command", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();

    await startQuestion(
      startOptions({ ctx, initialQuestion: "explain this" }),
    );

    expect(ctx.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "mini-session",
      text: "explain this",
    });
  });

  it("retries the last prompt after a failure", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    ctx.client.session.prompt.mockRejectedValueOnce(new Error("boom"));
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set }),
    );

    expect(overlay.get()?.onSubmit("hello")).toBe(true);
    await flushMicrotasks();
    expect(overlay.get()?.state.error).toContain("boom");

    overlay.get()?.onRetry();
    await flushMicrotasks();

    expect(ctx.client.session.prompt).toHaveBeenCalledTimes(2);
    expect(ctx.client.session.prompt).toHaveBeenLastCalledWith({
      sessionID: "mini-session",
      text: "hello",
    });
    expect(overlay.get()?.state.error).toBeUndefined();
  });

  it("toggles between queue and clipboard and remembers the mode", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({ id: "assistant-1", text: "answer" }),
    ]);
    const overlay = captureOverlay();
    const setContinueMode = vi.fn();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        continuePreference: { get: () => "queue", set: setContinueMode },
      }),
    );

    expect(overlay.get()?.continueLabel).toBe("Continue");
    overlay.get()?.onToggleContinue();
    expect(overlay.get()?.continueLabel).toBe("Copy");
    expect(setContinueMode).toHaveBeenLastCalledWith("clipboard");

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.renderer.copyToClipboardOSC52).toHaveBeenCalledWith(
      expect.stringContaining("[Context from a mini session]"),
    );
    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Side answer copied to clipboard." }),
    );
  });

  it("starts in the remembered clipboard mode", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        continuePreference: { get: () => "clipboard", set: vi.fn() },
      }),
    );

    expect(overlay.get()?.continueLabel).toBe("Copy");
  });

  it("keeps the handoff action fixed on Copy handoff", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const setContinueMode = vi.fn();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "Generate a handoff",
        continuePreference: { get: () => "queue", set: setContinueMode },
      }),
    );

    overlay.get()?.onToggleContinue();
    expect(overlay.get()?.continueLabel).toBe("Copy handoff");
    expect(setContinueMode).not.toHaveBeenCalled();
  });

  it("copies only the last assistant answer in handoff mode", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({ id: "assistant-1", text: "first answer" }),
      assistantEntry({ id: "assistant-2", text: "HANDOFF DOC" }),
    ]);
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "write handoff",
      }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    expect(overlay.get()?.continueLabel).toBe("Copy handoff");

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.renderer.copyToClipboardOSC52).toHaveBeenCalledWith("HANDOFF DOC");
    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Handoff copied to clipboard." }),
    );
  });

  it("copies the handoff document even after a failed follow-up", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({ id: "assistant-1", text: "HANDOFF DOC" }),
    ]);
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "write handoff",
      }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    ctx.client.session.prompt.mockRejectedValueOnce(new Error("boom"));
    expect(overlay.get()?.onSubmit("make it shorter")).toBe(true);
    await flushMicrotasks();
    expect(overlay.get()?.state.error).toContain("boom");

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.renderer.copyToClipboardOSC52).toHaveBeenCalledWith(
      "HANDOFF DOC",
    );
  });

  it("does not continue when there is nothing to send", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();

    await startQuestion(startOptions({ ctx, setOverlay: overlay.set }));

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
    expect(ctx.renderer.copyToClipboardOSC52).not.toHaveBeenCalled();
  });

  it("warns when retry has nothing to resend", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    ctx.client.session.create.mockRejectedValueOnce(new Error("offline"));
    const overlay = captureOverlay();

    await startQuestion(startOptions({ ctx, setOverlay: overlay.set }));
    expect(overlay.get()?.state.error).toContain("offline");

    overlay.get()?.onRetry();
    await flushMicrotasks();

    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Nothing to retry yet. Close and reopen the mini session.",
      }),
    );
    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
  });

  it("keeps the newest multibyte context when clamping", () => {
    const context = `${"旧".repeat(200_000)}\n\nuser:\nnewest message 最新`;
    const clamped = clampContextText(context, 1000);

    expect(new TextEncoder().encode(clamped).length).toBeLessThanOrEqual(1000);
    expect(clamped).toContain("newest message 最新");
    expect(clamped).toContain("[Older session context truncated");
    expect(clamped).not.toContain("\uFFFD");

    const single = `header\n\n${"旧".repeat(1000)}TAIL`;
    const tailClamped = clampContextText(single, 500);
    expect(
      new TextEncoder().encode(tailClamped).length,
    ).toBeLessThanOrEqual(500);
    expect(tailClamped).toContain("TAIL");
    expect(tailClamped).not.toContain("\uFFFD");

    expect(clampContextText("small", 1000)).toBe("small");
  });

  it("keeps the preamble and delimiters when the context is oversized", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    buildCopiedContext.mockReturnValueOnce({
      text: `${"old context ".repeat(30_000)}\n\nassistant:\nNEWEST MESSAGE`,
      usedTokens: 50_000,
      totalAvailableTokens: 60_000,
    });

    const ctx = fakeCtx();
    await startQuestion(startOptions({ ctx }));

    const value = (
      ctx.client.session.instructions.entry.put.mock.calls[0]?.[0] as any
    )?.value as string;
    expect(value).toContain("You are answering a quick side question");
    expect(value).toContain("<session-context>");
    expect(value).toContain("</session-context>");
    expect(value).toContain("NEWEST MESSAGE");
    expect(value).toContain("[Older session context truncated");
    expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(
      250_000,
    );
  });

  it("sends the handoff instructions as system context, not as the user message", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "focus on tests",
      }),
    );
    await flushMicrotasks();

    const instructions = (
      ctx.client.session.instructions.entry.put.mock.calls[0]?.[0] as any
    )?.value as string;
    expect(instructions).toContain(
      "You are summarizing an existing work session into a handoff document",
    );
    expect(ctx.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "mini-session",
      text: "focus on tests",
    });
    expect(ctx.client.session.prompt).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("You are summarizing an existing"),
      }),
    );
  });

  it("blocks handoff generation until instruction attachment succeeds on retry", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    const overlay = captureOverlay();
    const putInstructions = ctx.client.session.instructions.entry.put;
    putInstructions.mockRejectedValueOnce(new Error("instructions unavailable"));

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "focus on tests",
      }),
    );
    await flushMicrotasks();

    expect(putInstructions).toHaveBeenCalledTimes(1);
    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
    expect(ctx.client.session.remove).not.toHaveBeenCalled();
    expect(overlay.get()?.state.error).toContain("instructions unavailable");
    expect(overlay.get()?.state.errorDetail).toContain("session.instructions throw");
    expect(overlay.get()?.state.loading).toBe(false);

    const attachment = deferred<void>();
    putInstructions.mockImplementationOnce(() => attachment.promise);
    overlay.get()?.onRetry();
    await flushMicrotasks();

    expect(putInstructions).toHaveBeenCalledTimes(2);
    expect(putInstructions.mock.calls[1][0]).toEqual(
      putInstructions.mock.calls[0][0],
    );
    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
    expect(overlay.get()?.state.loading).toBe(true);

    attachment.resolve();
    await flushMicrotasks();

    expect(ctx.client.session.prompt).toHaveBeenCalledExactlyOnceWith({
      sessionID: "mini-session",
      text: "focus on tests",
    });
    expect(overlay.get()?.state.error).toBeUndefined();

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    expect(overlay.get()?.onSubmit("make it shorter")).toBe(true);
    await flushMicrotasks();
    expect(putInstructions).toHaveBeenCalledTimes(2);
    expect(ctx.client.session.prompt).toHaveBeenCalledTimes(2);
  });

  it("does not send a handoff after closing while instructions are attaching", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const attachment = deferred<void>();
    ctx.client.session.instructions.entry.put.mockImplementationOnce(
      () => attachment.promise,
    );

    const opening = startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        handoff: true,
        initialQuestion: "Generate a handoff",
      }),
    );
    await flushMicrotasks();
    overlay.get()?.onClose();
    await flushMicrotasks();
    attachment.resolve();
    await opening;
    await flushMicrotasks();

    expect(ctx.client.session.prompt).not.toHaveBeenCalled();
    expect(ctx.client.session.remove).toHaveBeenCalledWith({
      sessionID: "mini-session",
    });
    expect(overlay.get()).toBeUndefined();
  });

  it("preserves best-effort instruction attachment for ordinary mini sessions", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const ctx = fakeCtx();
    ctx.client.session.instructions.entry.put.mockRejectedValueOnce(
      new Error("instructions unavailable"),
    );

    await startQuestion(
      startOptions({ ctx, initialQuestion: "ordinary question" }),
    );
    await flushMicrotasks();

    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "warning",
        message: "Failed to attach mini instructions: instructions unavailable",
      }),
    );
    expect(ctx.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "mini-session",
      text: "ordinary question",
    });
  });

  it("falls back when the persisted model is no longer available", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    let preference: any = {
      model: { providerID: "openai", modelID: "gone" },
    };
    const setModel = vi.fn((next: any) => {
      preference = next;
    });

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        modelPreference: { get: () => preference, set: setModel },
      }),
    );

    expect(setModel).toHaveBeenCalledWith(undefined);
    expect(overlay.get()?.modelName).toBe("anthropic/claude-sonnet-4.6");
    expect(overlay.get()?.state.notice).toContain("no longer available");
  });

  it("falls back when the persisted variant is no longer available", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    let preference: any = {
      model: { providerID: "anthropic", modelID: "claude-sonnet-4.6" },
      variant: "missing",
    };
    const setModel = vi.fn((next: any) => {
      preference = next;
    });

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        modelPreference: { get: () => preference, set: setModel },
      }),
    );

    expect(setModel).toHaveBeenCalledWith(undefined);
    expect(overlay.get()?.modelName).toBe("anthropic/claude-sonnet-4.6");
    expect(overlay.get()?.state.notice).toContain("no longer available");
  });

  it.each([
    { model: { providerID: "openai", modelID: "gone" } },
    {
      model: { providerID: "anthropic", modelID: "claude-sonnet-4.6" },
      variant: "removed",
    },
  ])("does not reuse an invalid saved selection from history: %j", async (selection) => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const historical = assistantEntry({
      id: "previous-answer",
      text: "previous answer",
    });
    (getSessionEntries as any).mockReturnValue([
      {
        ...historical,
        info: {
          ...historical.info,
          model: {
            id: selection.model.modelID,
            providerID: selection.model.providerID,
            variant: selection.variant,
          },
        },
      },
    ]);
    let preference: any = selection;
    ctx.client.session.prompt.mockRejectedValueOnce(
      new Error("temporary failure"),
    );

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        initialQuestion: "continue the work",
        modelPreference: {
          get: () => preference,
          set: (next) => {
            preference = next;
          },
        },
      }),
    );
    await flushMicrotasks();

    expect(preference).toBeUndefined();
    expect(overlay.get()?.modelName).toBe("anthropic/claude-sonnet-4.6");
    expect(ctx.client.session.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { id: "claude-sonnet-4.6", providerID: "anthropic" },
      }),
    );
    expect(ctx.client.session.switchModel).not.toHaveBeenCalled();
    expect(overlay.get()?.state.error).toContain("temporary failure");

    overlay.get()?.onRetry();
    await flushMicrotasks();
    expect(ctx.client.session.prompt).toHaveBeenCalledTimes(2);
    expect(ctx.client.session.switchModel).not.toHaveBeenCalled();
    expect(overlay.get()?.state.error).toBeUndefined();
  });

  it("reflects the selected model before the rerender callback", async () => {
    const ctx = dialogCtx({
      type: "model",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4.6" },
      variant: "fast",
    });
    let selected: any;
    const modelPreference = {
      get: () => selected,
      set: (next: any) => {
        selected = next;
      },
    };
    let seenDuringRerender: any;

    await openModelPicker(
      ctx,
      config(),
      "session-1",
      modelPreference,
      () => {
        seenDuringRerender = modelPreference.get();
      },
    );
    await flushMicrotasks();

    expect(seenDuringRerender).toEqual({
      model: { providerID: "anthropic", modelID: "claude-sonnet-4.6" },
      variant: "fast",
    });
  });

  it("aborts before creating a session when the plugin is disposed", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();

    await startQuestion(startOptions({ ctx, isDisposed: () => true }));

    expect(ctx.client.session.create).not.toHaveBeenCalled();
    expect(ctx.data.on).not.toHaveBeenCalled();
  });

  it("warns when continuing while a response is still loading", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();

    await startQuestion(startOptions({ ctx, setOverlay: overlay.set }));
    expect(overlay.get()?.onSubmit("hello")).toBe(true);

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Wait for the response to finish." }),
    );
    expect(ctx.client.session.prompt).toHaveBeenCalledTimes(1);
  });

  it("warns when the handoff has no document yet", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, handoff: true }),
    );

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: "No handoff document yet." }),
    );
  });

  it("keeps the dialog open when the clipboard is unsupported", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    ctx.renderer.isOsc52Supported.mockReturnValue(false);
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({ id: "assistant-1", text: "answer" }),
    ]);
    const overlay = captureOverlay();

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        continuePreference: { get: () => "clipboard", set: vi.fn() },
      }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    overlay.get()?.onContinue();
    await flushMicrotasks();

    expect(ctx.renderer.copyToClipboardOSC52).not.toHaveBeenCalled();
    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error" }),
    );
  });

  it("stores exact completed input tokens after session idle", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 11_240,
        completed: true,
      }),
    ]);

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    const overlay = captureOverlay();
    const modelPreference = {
      get: () => ({
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
        },
        variant: "fast",
      }),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, modelPreference }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(11_240);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "11.2K (6%)",
    );
  });

  it("keeps the last completed exact value while a later response streams", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 11_240,
        completed: true,
      }),
    ]);
    const overlay = captureOverlay();
    const modelPreference = {
      get: () => ({
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
        },
        variant: "fast",
      }),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, modelPreference }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 11_240,
        completed: true,
      }),
      assistantEntry({ id: "assistant-2", text: "streaming" }),
    ]);

    handlers["session.text.delta"]({
      data: { sessionID: "mini-session", delta: "more" },
    });
    await flushStreamingRender();

    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(11_240);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "11.2K (6%)",
    );
  });

  it("includes cached input tokens after later completed responses", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
    ]);
    const overlay = captureOverlay();
    const modelPreference = {
      get: () => ({
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
        },
        variant: "fast",
      }),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, modelPreference }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "5.2K (3%)",
    );

    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
      assistantEntry({
        id: "assistant-2",
        text: "follow up",
        inputTokens: 94,
        cacheReadTokens: 5_240,
        completed: true,
      }),
    ]);

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();

    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_334);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "5.3K (3%)",
    );
  });

  it("treats a lower later input value as a one-time incremental delta", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
    ]);
    const overlay = captureOverlay();
    const modelPreference = {
      get: () => ({
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
        },
        variant: "fast",
      }),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, modelPreference }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
      assistantEntry({
        id: "assistant-2",
        text: "follow up",
        inputTokens: 94,
        completed: true,
      }),
    ]);

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    handlers["session.text.ended"]({ data: { sessionID: "mini-session" } });
    await flushTimers();

    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_334);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "5.3K (3%)",
    );
  });

  it.each(["main", "fresh"] as const)(
    "increments the second completed response once in %s mode when updated before idle",
    async (mode) => {
      vi.useFakeTimers();
      resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

      const ctx = fakeCtx();
      const handlers = captureHandlers(ctx);
      (getSessionEntries as any).mockReturnValue([
        assistantEntry({
          id: "assistant-1",
          text: "answer",
          inputTokens: 5_240,
          completed: true,
        }),
      ]);
      const overlay = captureOverlay();
      const modelPreference = {
        get: () => ({
          model: {
            providerID: "anthropic",
            modelID: "claude-sonnet-4.6",
          },
          variant: "fast",
        }),
        set: vi.fn(),
      };

      await startQuestion(
        startOptions({ ctx, mode, setOverlay: overlay.set, modelPreference }),
      );

      handlers["session.idle"]({ data: { sessionID: "mini-session" } });
      await flushMicrotasks();
      expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_240);

      (getSessionEntries as any).mockReturnValue([
        assistantEntry({
          id: "assistant-1",
          text: "answer",
          inputTokens: 5_240,
          completed: true,
        }),
        assistantEntry({
          id: "assistant-2",
          text: "follow up",
          inputTokens: 94,
          completed: true,
        }),
      ]);

      handlers["session.text.ended"]({ data: { sessionID: "mini-session" } });
      await flushTimers();
      handlers["session.idle"]({ data: { sessionID: "mini-session" } });
      await flushMicrotasks();

      expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_334);
      expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
        "5.3K (3%)",
      );
    },
  );

  it.each(["main", "fresh"] as const)(
    "increments the second completed response once in %s mode when its total equals the previous counter",
    async (mode) => {
      vi.useFakeTimers();
      resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

      const ctx = fakeCtx();
      const handlers = captureHandlers(ctx);
      (getSessionEntries as any).mockReturnValue([
        assistantEntry({
          id: "assistant-1",
          text: "answer",
          inputTokens: 5_240,
          completed: true,
        }),
      ]);
      const overlay = captureOverlay();
      const modelPreference = {
        get: () => ({
          model: {
            providerID: "anthropic",
            modelID: "claude-sonnet-4.6",
          },
          variant: "fast",
        }),
        set: vi.fn(),
      };

      await startQuestion(
        startOptions({ ctx, mode, setOverlay: overlay.set, modelPreference }),
      );

      handlers["session.idle"]({ data: { sessionID: "mini-session" } });
      await flushMicrotasks();
      (getSessionEntries as any).mockReturnValue([
        assistantEntry({
          id: "assistant-1",
          text: "answer",
          inputTokens: 5_240,
          completed: true,
        }),
        assistantEntry({
          id: "assistant-2",
          text: "follow up",
          inputTokens: 94,
          cacheReadTokens: 5_146,
          completed: true,
        }),
      ]);

      handlers["session.text.ended"]({ data: { sessionID: "mini-session" } });
      await flushTimers();
      handlers["session.idle"]({ data: { sessionID: "mini-session" } });
      await flushMicrotasks();

      expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_334);
      expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
        "5.3K (3%)",
      );
    },
  );

  it("updates completed input tokens when cache metadata arrives after idle", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const handlers = captureHandlers(ctx);
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
    ]);
    const overlay = captureOverlay();
    const modelPreference = {
      get: () => ({
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
        },
        variant: "fast",
      }),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({ ctx, setOverlay: overlay.set, modelPreference }),
    );

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
      assistantEntry({
        id: "assistant-2",
        text: "follow up",
        inputTokens: 94,
        completed: true,
      }),
    ]);

    handlers["session.idle"]({ data: { sessionID: "mini-session" } });
    await flushMicrotasks();
    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_334);

    (getSessionEntries as any).mockReturnValue([
      assistantEntry({
        id: "assistant-1",
        text: "answer",
        inputTokens: 5_240,
        completed: true,
      }),
      assistantEntry({
        id: "assistant-2",
        text: "follow up",
        inputTokens: 94,
        cacheReadTokens: 5_900,
        completed: true,
      }),
    ]);

    handlers["session.text.ended"]({ data: { sessionID: "mini-session" } });
    await flushTimers();

    expect(overlay.get()?.state.lastCompletedMiniInputTokens).toBe(5_994);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "6.0K (3%)",
    );
  });

  it("recalculates percentages immediately after a model change", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const modelPreference: any = {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        modelPreference,
        openPickerFn: (onAfterSelect) => {
          if (!overlay.get()) return;
          overlay.get()!.state.lastCompletedMiniInputTokens = 100_000;
          modelPreference.get.mockReturnValue({
            model: {
              providerID: "anthropic",
              modelID: "claude-sonnet-4.6",
            },
            variant: "fast",
          });
          onAfterSelect();
        },
      }),
    );

    overlay.get()?.onChangeModel();

    expect(overlay.get()?.state.modelContextWindow).toBe(200_000);
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe(
      "100.0K (50%)",
    );
  });

  it("changes the placeholder only after the exact mini-session value crosses the limit threshold", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const modelPreference: any = {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        modelPreference,
        openPickerFn: (onAfterSelect) => {
          if (!overlay.get()) return;
          overlay.get()!.state.lastCompletedMiniInputTokens = 196_000;
          modelPreference.get.mockReturnValue({
            model: {
              providerID: "anthropic",
              modelID: "claude-sonnet-4.6",
            },
            variant: "fast",
          });
          onAfterSelect();
        },
      }),
    );

    expect(overlay.get()?.state.inputPlaceholder).toBeUndefined();

    overlay.get()?.onChangeModel();

    expect(overlay.get()?.state.inputPlaceholder).toBe(
      "Session context limit reached...",
    );
  });

  it("hides percentages and threshold effects when the model context window is unknown", async () => {
    vi.useFakeTimers();
    resolveRuntimeMiniAgent.mockResolvedValue(resolvedAgent());

    const ctx = fakeCtx();
    const overlay = captureOverlay();
    const modelPreference: any = {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    };

    await startQuestion(
      startOptions({
        ctx,
        setOverlay: overlay.set,
        modelPreference,
        openPickerFn: (onAfterSelect) => {
          if (!overlay.get()) return;
          overlay.get()!.state.lastCompletedMiniInputTokens = 196_000;
          modelPreference.get.mockReturnValue({
            model: {
              providerID: "openai",
              modelID: "gpt-5",
            },
          });
          onAfterSelect();
        },
      }),
    );

    overlay.get()?.onChangeModel();

    expect(overlay.get()?.state.modelContextWindow).toBeUndefined();
    expect(overlay.get()?.state.footerCounter.miniSession?.text).toBe("196.0K");
    expect(overlay.get()?.state.footerCounter.miniSession?.warning).toBe(false);
    expect(overlay.get()?.state.inputPlaceholder).toBeUndefined();
  });

  it("uses the fresh keybind in the hide toast", async () => {
    vi.useFakeTimers();
    const agentResolution = deferred<any>();
    resolveRuntimeMiniAgent.mockReturnValue(agentResolution.promise);

    const ctx = fakeCtx();
    let activeDialog: ActiveDialogController | undefined;

    const opening = startQuestion(
      startOptions({
        ctx,
        mode: "fresh",
        active: {
          get: () => activeDialog,
          set: (dialog: ActiveDialogController | undefined) => {
            activeDialog = dialog;
          },
        },
      }),
    );

    await flushMicrotasks();
    activeDialog?.hide();

    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "mini hidden. Press alt+n to show it.",
      }),
    );

    agentResolution.resolve(resolvedAgent());

    await opening;
  });

  it("closes and shows an error if agent resolution fails", async () => {
    vi.useFakeTimers();
    const ctx = fakeCtx();
    let activeDialog: ActiveDialogController | undefined;

    resolveRuntimeMiniAgent.mockRejectedValue(new Error("agent lookup failed"));

    const opening = startQuestion(
      startOptions({
        ctx,
        active: {
          get: () => activeDialog,
          set: (dialog: ActiveDialogController | undefined) => {
            activeDialog = dialog;
          },
        },
      }),
    );

    await opening;

    expect(activeDialog).toBeUndefined();
    expect(ctx.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: "Failed to open mini session: agent lookup failed",
      }),
    );
  });
});
