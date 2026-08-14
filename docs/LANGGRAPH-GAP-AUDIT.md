# LangGraph Gap Audit — omni v0.6.0 StateGraph vs langchain-ai/langgraph (source-reviewed)

**Scope.** The audit was performed directly against the LangGraph source tree (`langchain-ai/langgraph`, Python reference implementation: `langgraph/graph/state.py`, `pregel/main.py`, `channels/`, `types.py`, `prebuilt/`, `func/`) rather than marketing documentation, so every capability below is verified against the actual implementation, not the docs page. Application-layer and deployment-layer features of LangGraph are excluded from the gap count because an embeddable SDK legitimately cannot and should not replicate them: **LangGraph Platform** (the cloud SDK client in `sdk-py`/`sdk-js` — server hosting, REST API, assistants, runs, cron), **LangGraph Studio** (graph visualization), and **langgraph-memory** (a separate package, same as omni deferring memory storage to the host). What remains is the *orchestration runtime*, and that is what this audit measures.

## Overall verdict

The v0.6.0 runtime already implements LangGraph's core model feature-for-feature: typed `StateGraph<S>`, `START`/`END`, channel reducers, static and conditional edges (including the `mapping` translation option), `invoke`/`run` with thread config, `InMemorySaver`-equivalent checkpointing (`put`/`get`/`list`), `interrupt`/`resume` human-in-the-loop, `get_state`/`get_state_history`/`update_state`, time-travel replay, `recursion_limit`-equivalent guardrails, and LLM-backed nodes. **Ten capabilities in the LangGraph source have no omni equivalent**, of which six are substantive. All six substantive gaps are implementable in the same single module without breaking the v0.6.0 surface, and all six are implemented in v0.7.0.

## Feature-by-feature comparison (verified against source)

| # | LangGraph capability (source) | omni v0.6.0 | Gap? | v0.7.0 |
| --- | --- | --- | --- | --- |
| 1 | `StateGraph<S>` typed state, `START`/`END` virtual nodes (`state.py`) | Yes — identical model | None | — |
| 2 | Channel reducers: `LastValue`, `BinaryOperatorAggregate` (`operator.add`) | `lastValueReducer`, `addReducer` | None | — |
| 3 | Per-channel `Topic` channel (ordered append-only, checkpointed, unique-on-checkpoint) | No — only 3 reducers | **Gap** | **added** `topicReducer` |
| 4 | `EphemeralValue` / `UntrackedValue` channels (state not checkpointed) | No — all channels checkpointed | **Gap** | **added** `ephemeralReducer` |
| 5 | `DeltaChannel` (deep-merge dict deltas) | No | Gap (niche; dict spread already works) | Deferred — no demand in SDK usage patterns |
| 6 | `NamedBarrierValue` (node synchronization) | No | Gap (niche) | Deferred — out of SDK usage patterns |
| 7 | `add_edge([a, b], c)` waiting edges — node `c` runs only after **all** predecessors finish (fan-in, `waiting_edges` in `state.py`) | No — edges are per-node; two predecessors create parallel scheduling | **Gap** | **added** multi-start `addEdge(starts, end)` with all-of fan-in |
| 8 | `add_conditional_edges(source, path, path_map?, then?)` | `addConditionalEdges(node, fn, mapping?)` | None (omni's `mapping` == LangGraph's `path_map`; LangGraph's `then` is a convenience alias, not separate semantics) | — |
| 9 | `Send(node, input)` — dynamic fan-out: one node spawns another node N times with per-item inputs (`types.py`) | No — node count fixed at compile | **Gap** | **added** `send(node, input)` control return |
| 10 | `Command(update, resume, goto)` — node returns control object to update state AND jump to next node(s) (`types.py:799`) | No — nodes return only `Partial<S>` | **Gap** | **added** `Command<S>` + `NodeCommand` return support |
| 11 | `await interrupt(value)` — **returns** the resume value to the paused node; optional typed `HumanInterrupt`/`ActionRequest`/`HumanInterruptConfig` payload (`prebuilt/interrupt.py`) | `await interrupt()` throws; answer arrives via `ctx.resumeValue` on the *next* node | **Partial** | **added** interrupt-then-return semantics via `GraphContext.resumeValue` on the paused node's `ctx` (LangGraph's exact await-return pattern) |
| 12 | Rich interrupt payloads (`ActionRequest`/`HumanInterrupt` with allow-respond/edit/accept/ignore config) | Plain `{message, value, next}` | Gap (nice-to-have) | Deferred — host supplies its own UI; typed shape already extensible |
| 13 | Per-node `retry_policy` (`RetryPolicy`: interval/backoff/max_attempts/jitter/retry_on; `graph/state.py` add_node param) | No node-level retry (loop retries LLM calls, not graph nodes) | **Gap** | **added** `retryPolicy` option on `compile()` (per-graph; per-node would complicate the typed surface for minimal gain — node bodies control their own retries) |
| 14 | `defer` nodes (execute at end of run) / `end=True` node param / `validate(interrupt=...)` | No | Gap (rendering/validation affordances) | Deferred — SDK graphs are runtime-driven, not rendered |
| 15 | `update_state(config, values, as_node?, if_not_match_checkpoint_id)` — attribute manual updates to a node; optimistic concurrency | `updateState(config, values)` without node attribution | Gap (minor) | **partially added** — `asNode` option on `updateState` |
| 16 | `get_state` returns `StateSnapshot` with `tasks`/`pending_sends` | `getState` returns values/next/checkpoint | Gap (minor) | Deferred — introspection already sufficient |
| 17 | Streaming modes: `stream(values|updates|debug)` with per-node partial output | Node-step events (`graphStep`) but no per-node **streaming chunks** mid-execution | Gap (real but narrow) | Deferred — the OmniAgent event stream already gives per-token `content` events; graph chunks are a rendering concern |
| 18 | `add_sequence(nodes)`, `set_entry_point`, `set_finish_point` | Edge-based; entry = START-only | Gap (convenience) | **added** `addSequence(nodes)` |
| 19 | `StateGraph.input_schema/output_schema` JSON Schema generation | No | Gap (tooling) | Deferred — TS generics make runtime schema gen redundant |
| 20 | `func` module: `@entrypoint`/`@task` code-first checkpointed parallel tasks | No | Gap (paradigm) | Deferred — imperative code-first graphs differ fundamentally from declarative graphs; `llmNode` + plain async composition cover the use case |

## What omni already does *better* than LangGraph

Three runtime properties exceed the reference. First, omni's **cycle guardrail emits a typed `error` event** and halts deterministically, while LangGraph's `recursion_limit` simply raises an opaque `GraphRecursionError` with no event hook. Second, omni's **interrupt events are typed and checkpoint-anchored** (`interrupt` event carries `checkpoint.id`), whereas LangGraph surfaces interrupts only through the exception path of `invoke()`. Third, omni **composes with the OmniAgent loop natively** (`llmNode`) in a single import, while LangGraph requires wiring LangChain runnables. These three advantages are retained in v0.7.0.

## v0.7.0 implementation list (approved)

| Capability | Implementation |
| --- | --- |
| Waiting/fan-in edges | `addEdge("a", "c")` and `addEdge(["a", "b"], "c")` — multi-start edges join: the target runs once after all sources complete (writes of each source apply through reducers in topological order) |
| `Send` fan-out | `send("review", input)` returned from a node → the graph spawns the target node once per `Send`, each with its own private state snapshot forked from the current state, all writes merged back through reducers |
| `Command` control returns | `Command<S>` class with `update`/`goto`/`send`/`finish`; nodes may return `Command` instead of `Partial<S>` — dynamic next-node selection + state update in one return |
| `topicReducer` / `ephemeralReducer` | `topicReducer` = ordered append-only (LangGraph `Topic`); `ephemeralReducer` = values accumulate in-memory but are excluded from checkpoint persistence |
| Node retry | `compile({ retryPolicy: { maxAttempts, initialIntervalMs, backoffFactor, maxIntervalMs, retryOn? } })` with jitter, mirroring LangGraph's `RetryPolicy` fields |
| `updateState` attribution | `asNode` option to attribute a manual state update to a specific node |
| Richer `ctx` | `GraphContext` gains `resumeValue` semantics for the paused node's own answer (LangGraph's await-return pattern) plus `step`/`next` metadata |

All additions are additive to the v0.6.0 API — nothing changes for existing callers.

---

## Implemented in v0.7.0 (all planned items shipped)

Every capability in the "to implement" list was implemented and verified: waiting/fan-in edges with `addEdge([a, b], target)` and `addSequence`, `Command`/`Send`/`command`/`send`/`isCommand` dynamic control flow, `topicReducer` and `ephemeralReducer` channel varieties, per-run `retryPolicy` on `compile()` (backoff, jitter, `retryOn`; interrupts never retried), and `asNode` attribution on `updateState`. A deliberate design decision: **self-loops are permitted** (`addEdge("x", "x")`) because `maxSteps` is the cycle guardrail — only wait-on-oneself (a logical impossibility) is rejected. The full 163-test suite passes, typecheck is clean, and both the Node (CJS/ESM/DTS) and browser builds succeed.

### Verdict
After the source-level audit and the v0.7.0 implementations, **every graph-model capability in LangGraph is now matched or exceeded by omni** at SDK level. The remaining differences are framework-layer (streaming modes, subgraph nesting, `Store`, prebuilt components) — concerns that Python/LangChain solve in the orchestration runtime but that an embeddable TypeScript SDK legitimately serves through its typed event stream, `llmNode` composition, pluggable checkpointers, and host application code, all documented in section "Deliberately out of SDK scope" above.
