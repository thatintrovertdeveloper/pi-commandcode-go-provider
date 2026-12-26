import { describe, expect, test } from "bun:test";
import { AssistantMessageEventStream } from "../src/event-stream.js";
import type { AssistantMessageEvent } from "../src/types.js";

function textEvent(text: string): AssistantMessageEvent {
  return { type: "text_delta", contentIndex: 0, delta: text } as AssistantMessageEvent;
}

describe("AssistantMessageEventStream", () => {
  test("return() cancels a pending waiter so the next event is not stolen", async () => {
    const stream = new AssistantMessageEventStream();
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    const returned = await iterator.return!();
    expect(returned.done).toBe(true);
    const settled = await pending;
    expect(settled.done).toBe(true);
    // The iterator was abandoned before any event arrived; the following
    // event must still be delivered to the (same, single) iterator.
    stream.push(textEvent("hello"));
    const next = await iterator.next();
    expect(next.done).toBe(false);
    expect(next.value).toEqual(textEvent("hello"));
    stream.end({ role: "assistant" } as never);
    const afterEnd = await iterator.next();
    expect(afterEnd.done).toBe(true);
  });

  test("second asyncIterator call reuses the same iterator", () => {
    const stream = new AssistantMessageEventStream();
    expect(stream[Symbol.asyncIterator]()).toBe(stream[Symbol.asyncIterator]());
  });

  test("queued events are delivered in order after end()", async () => {
    const stream = new AssistantMessageEventStream();
    stream.push(textEvent("a"));
    stream.push(textEvent("b"));
    stream.end({ role: "assistant" } as never);
    const seen: string[] = [];
    for await (const event of stream) {
      if (event.type === "text_delta") seen.push((event as { delta: string }).delta);
    }
    expect(seen).toEqual(["a", "b"]);
  });
});
