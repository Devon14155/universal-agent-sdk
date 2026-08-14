import type { AgentEvent, AgentEventType } from "./types.js";

/**
 * Typed event emitter for the host application.
 * Mirrors openCode's pubsub Broker / ProviderEvent channel: the agent loop
 * publishes typed events and the host subscribes to whichever it cares about.
 */
export class AgentEvents {
  private listeners = new Map<AgentEventType, Set<(event: AgentEvent) => void>>();

  on(type: AgentEventType, fn: (event: AgentEvent) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
    return () => set!.delete(fn);
  }

  emit(event: AgentEvent): void {
    const set = this.listeners.get(event.type);
    if (set) for (const fn of set) {
      try {
        fn(event);
      } catch (err) {
        // A misbehaving host listener must never kill the agent loop.
        // eslint-disable-next-line no-console
        console.error("[omni-agent] listener error:", err);
      }
    }
  }
}
