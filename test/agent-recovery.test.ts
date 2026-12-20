import { describe, expect, it, vi } from "vitest";
import { Agent, classifyModelFailure } from "../src/main/agent/loop";
import type { AgentEvent, ChatMessage } from "../src/shared/types";

const PARSE_ERROR =
  "500 Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] parse error";

const reply = (content: string) => ({
  message: { role: "assistant", content },
});
const toolCall = (args: string, name = "srv__do_thing") => ({
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "c1", type: "function", function: { name, arguments: args } },
    ],
  },
});
// Planning first keeps the loop's "force a plan after the first action" nudge out of the way.
const plan = () =>
  toolCall('{"steps":[{"title":"s","status":"completed"}]}', "update_plan");

function setup(chat: ReturnType<typeof vi.fn>, callTool = vi.fn()) {
  const lemonade = {
    chat,
    summarize: vi.fn(),
    checkBudget: vi.fn(async () => ({
      estimatedTokens: 10,
      contextSize: 16384,
      reserve: 512,
      budget: 15872,
      overflow: false,
      warn: false,
      source: "server",
    })),
    contextBreakdown: vi.fn(async () => ({})),
  };
  const mcp = { getOpenAiTools: () => [], callTool };
  const agent = new Agent(lemonade as never, mcp as never, 20, "", 0);
  agent.retryBackoffMs = [0, 0];
  const events: AgentEvent[] = [];
  const history: ChatMessage[] = [{ role: "user", content: "go" }];
  const run = (): Promise<void> =>
    agent.run(
      history,
      (e) => events.push(e),
      async () => true,
    );
  return { events, history, run };
}

describe("classifyModelFailure", () => {
  it("separates recoverable from final errors", () => {
    expect(classifyModelFailure(new Error(PARSE_ERROR))).toBe("parse");
    expect(
      classifyModelFailure(
        Object.assign(new Error("503 busy"), { status: 503 }),
      ),
    ).toBe("transient");
    expect(classifyModelFailure(new Error("Connection error."))).toBe(
      "transient",
    );
    expect(
      classifyModelFailure(Object.assign(new Error("401 no"), { status: 401 })),
    ).toBeNull();
    expect(classifyModelFailure(new Error("Request was aborted."))).toBeNull();
    expect(classifyModelFailure(new Error("boom"))).toBeNull();
  });
});

describe("Agent model-call recovery", () => {
  it("retries a tool-call parse failure with a corrective nudge", async () => {
    const chat = vi
      .fn()
      .mockRejectedValueOnce(new Error(PARSE_ERROR))
      .mockResolvedValueOnce(reply("ok"));
    const { events, history, run } = setup(chat);

    await run();

    expect(chat).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "agent_retry", attempt: 2, max: 3 }),
    );
    expect(events).toContainEqual({ type: "assistant_text", text: "ok" });
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(
      history.some(
        (m) => m.role === "user" && /not valid JSON/.test(String(m.content)),
      ),
    ).toBe(true);
  });

  it("retries transient errors, then stops with a summary after 3 attempts", async () => {
    const chat = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("503 busy"), { status: 503 }));
    const { events, run } = setup(chat);

    await run();

    expect(chat).toHaveBeenCalledTimes(3);
    const error = events.find((e) => e.type === "error");
    expect(error).toMatchObject({
      message: expect.stringContaining("failed 3 times"),
    });
  });

  it("does not retry non-recoverable errors", async () => {
    const chat = vi.fn().mockRejectedValue(new Error("boom"));
    const { run } = setup(chat);

    await run();

    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("Agent tool-failure recovery", () => {
  it("does not run a tool whose arguments are malformed JSON", async () => {
    const callTool = vi.fn(async () => ({ text: "fine", images: [] }));
    const chat = vi
      .fn()
      .mockResolvedValueOnce(toolCall('{"path": "a'))
      .mockResolvedValueOnce(reply("done"));
    const { history, run } = setup(chat, callTool);

    await run();

    expect(callTool).not.toHaveBeenCalled();
    expect(
      history.some(
        (m) => m.role === "tool" && /not valid JSON/.test(String(m.content)),
      ),
    ).toBe(true);
  });

  it("keeps going after 3 failed turns, and wraps up and explains once the same failure comes back 5 times", async () => {
    const callTool = vi.fn().mockRejectedValue(new Error("disk on fire"));
    const chat = vi
      .fn()
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(reply("The disk is on fire."));
    const { events, run } = setup(chat, callTool);

    await run();

    expect(callTool).toHaveBeenCalledTimes(5);
    expect(chat).toHaveBeenCalledTimes(7);
    // The first four failures still had tools on; only the wrap-up is tool-less.
    expect(chat.mock.calls[3][1]).not.toEqual([]);
    expect(chat.mock.calls[4][1]).not.toEqual([]);
    expect(chat.mock.calls[6][1]).toEqual([]);
    expect(events).toContainEqual({
      type: "assistant_text",
      text: "The disk is on fire.",
    });
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "failure_streak" });
  });

  it("a successful tool call resets the failure streak", async () => {
    const callTool = vi
      .fn()
      .mockRejectedValueOnce(new Error("x"))
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValueOnce({ text: "ok", images: [] })
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValue({ text: "ok", images: [] });
    const chat = vi
      .fn()
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(toolCall("{}"))
      .mockResolvedValueOnce(reply("all good"));
    const { events, run } = setup(chat, callTool);

    await run();

    expect(
      chat.mock.calls.every(
        (c) => c[1] !== undefined && (c[1] as unknown[]).length > 0,
      ),
    ).toBe(true);
    expect(events).toContainEqual({ type: "assistant_text", text: "all good" });
  });
});
