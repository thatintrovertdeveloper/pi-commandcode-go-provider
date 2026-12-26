import type {
  AssistantMessageEvent,
  AssistantMessageEventStreamLike,
  AssistantMessageLike,
} from "./types.js";

/** Hard cap on queued (unconsumed) events; see push() for over-cap policy. */
const MAX_QUEUED_EVENTS = 8192;
/** Queue compaction threshold (head index) to bound memory on long streams. */
const COMPACT_QUEUE_HEAD = 1024;

type Waiter = {
  resolve: (value: IteratorResult<AssistantMessageEvent>) => void;
  reject: (err: unknown) => void;
};

/** Delta event types that may be coalesced when the queue is saturated. */
const DELTA_TYPES = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

/**
 * Robust, zero-dependency async event stream implementation.
 * Satisfies Pi and OMP AssistantMessageEventStream interface.
 *
 * Single-consumer: `[Symbol.asyncIterator]()` returns one shared iterator.
 * Competing iterators would steal each other's events, so a second call
 * reuses the same iterator instead of creating a rival queue reader.
 */
export class AssistantMessageEventStream implements AssistantMessageEventStreamLike {
  private queue: AssistantMessageEvent[] = [];
  private queueHead = 0;
  private waiting: Waiter[] = [];
  private waitingHead = 0;
  private done = false;
  private resultSettled = false;
  private activeIterator: AsyncIterator<AssistantMessageEvent> | undefined;
  private activePendingWaiter: Waiter | undefined;

  private resolveFinalResult!: (result: AssistantMessageLike) => void;
  private rejectFinalResult!: (err: unknown) => void;
  readonly finalResultPromise: Promise<AssistantMessageLike>;

  constructor() {
    const { promise, resolve, reject } = Promise.withResolvers<AssistantMessageLike>();
    this.resolveFinalResult = resolve;
    this.rejectFinalResult = reject;
    this.finalResultPromise = promise;
    // Prevent unhandled rejections if no one explicitly awaits result()
    this.finalResultPromise.catch(() => {});
  }

  /** Next live waiter, skipping head entries already consumed via index. */
  private takeWaiter(): Waiter | undefined {
    while (this.waitingHead < this.waiting.length) {
      const waiter = this.waiting[this.waitingHead++];
      if (this.waitingHead > 64 && this.waitingHead === this.waiting.length) {
        this.waiting = [];
        this.waitingHead = 0;
      }
      return waiter;
    }
    return undefined;
  }

  private compactQueue(): void {
    if (this.queueHead >= COMPACT_QUEUE_HEAD) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  push(event: AssistantMessageEvent): void {
    if (this.done) return;

    const waiter = this.takeWaiter();
    if (waiter) {
      if (this.activePendingWaiter === waiter) this.activePendingWaiter = undefined;
      waiter.resolve({ value: event, done: false });
    } else {
      const queued = this.queue.length - this.queueHead;
      if (queued >= MAX_QUEUED_EVENTS && DELTA_TYPES.has(event.type)) {
        // Saturated: fold this delta into the last queued delta of the same
        // kind/content block instead of growing the queue without bound.
        const last = this.queue[this.queue.length - 1] as AssistantMessageEvent | undefined;
        if (
          last &&
          last.type === event.type &&
          "contentIndex" in last &&
          "contentIndex" in event &&
          last.contentIndex === event.contentIndex &&
          "delta" in last &&
          "delta" in event
        ) {
          last.delta += event.delta;
        }
        // Otherwise drop the delta: message.content stays authoritative, and
        // terminal/end events are never dropped.
      } else {
        this.queue.push(event);
      }
      this.compactQueue();
    }

    if (event.type === "done" && !this.resultSettled) {
      this.done = true;
      this.resultSettled = true;
      this.resolveFinalResult(event.message);
    } else if (event.type === "error" && !this.resultSettled) {
      this.done = true;
      this.resultSettled = true;
      this.resolveFinalResult(event.error);
    }
  }

  end(result?: AssistantMessageLike): void {
    if (this.done) return;
    this.done = true;

    if (result !== undefined && !this.resultSettled) {
      this.resultSettled = true;
      this.resolveFinalResult(result);
    } else if (!this.resultSettled) {
      this.resultSettled = true;
      this.rejectFinalResult(new Error("Stream ended without a final result"));
    }

    let waiter: Waiter | undefined;
    while ((waiter = this.takeWaiter()) !== undefined) {
      if (this.activePendingWaiter === waiter) this.activePendingWaiter = undefined;
      waiter.resolve({ value: undefined as unknown as AssistantMessageEvent, done: true });
    }
  }

  result(): Promise<AssistantMessageLike> {
    return this.finalResultPromise;
  }

  /** Removes the iterator's pending waiter (if any) so it cannot steal a later event. */
  private cancelPendingWaiter(): void {
    const pending = this.activePendingWaiter;
    if (!pending) return;
    this.activePendingWaiter = undefined;
    const index = this.waiting.indexOf(pending, this.waitingHead);
    if (index >= this.waitingHead) {
      this.waiting.splice(index, 1);
    }
    pending.resolve({ value: undefined as unknown as AssistantMessageEvent, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    if (this.activeIterator) return this.activeIterator;
    const iterator: AsyncIterator<AssistantMessageEvent> = {
      next: (): Promise<IteratorResult<AssistantMessageEvent>> => {
        if (this.queueHead < this.queue.length) {
          const value = this.queue[this.queueHead++];
          // Periodically compact queue
          if (this.queueHead > 64 && this.queueHead === this.queue.length) {
            this.queue = [];
            this.queueHead = 0;
          }
          return Promise.resolve({ value, done: false });
        }

        if (this.done) {
          return Promise.resolve({ value: undefined as unknown as AssistantMessageEvent, done: true });
        }

        const { promise, resolve, reject } = Promise.withResolvers<IteratorResult<AssistantMessageEvent>>();
        const waiter: Waiter = { resolve, reject };
        this.activePendingWaiter = waiter;
        this.waiting.push(waiter);
        return promise;
      },
      // for-await calls return() on early exit (break/throw): detach the
      // pending waiter so it cannot consume the next event meant for a
      // later consumer, and resolve it as completed.
      return: (): Promise<IteratorResult<AssistantMessageEvent>> => {
        this.cancelPendingWaiter();
        return Promise.resolve({ value: undefined as unknown as AssistantMessageEvent, done: true });
      },
      throw: (err?: unknown): Promise<IteratorResult<AssistantMessageEvent>> => {
        this.cancelPendingWaiter();
        return Promise.reject(err);
      },
    };
    this.activeIterator = iterator;
    return iterator;
  }
}

export function createAssistantMessageEventStream(): AssistantMessageEventStreamLike {
  return new AssistantMessageEventStream();
}
