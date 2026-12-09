# Documentation

Technical reference for `gardit`, `@gardit/server`, and the Python SDK.

## Guides

| Guide | What It Covers |
| --- | --- |
| [Architecture & Guarantees](./architecture.md) | Dual-mode deployment, micro-unit integer math, `reserve -> execute -> settle/release`, 4-state idempotency, receipts, and wallet trust boundaries |
| [Security & Fact-Binding](./security-and-fact-binding.md) | All 11 deterministic fact-binding checks, `intentHash`, Emergency Kill Switches, Human Approval Queue, and Control Plane auth |
| [Stores & Concurrency](./stores.md) | `MemoryStore`, `RedisStore`, `PostgresStore`, fail-closed defaults, and the 100-concurrency overspend benchmark |
| [Adapters & Integrations](./adapters.md) | `gardit/x402`, `gardit/mppx`, `gardit/claude`, `gardit/openai`, `gardit/mcp`, `gardit/client`, and descriptive error handling |
| [Self-Hosted Control Plane & Python SDK](./control-plane.md) | GHCR Docker image, Docker Compose, environment variables, HTTP API reference, Web UI, and `pip install gardit` |

## Additional Resources

- [Stripe Refund Agent Starter (`examples/stripe-refund-agent-ts`)](../examples/stripe-refund-agent-ts/README.md)
- [LangGraph + FastMCP Python Starter (`examples/langgraph-approval-py`)](../examples/langgraph-approval-py/README.md)
- [Project README](../README.md)
- [Changelog](../CHANGELOG.md)
- [Security Policy](../SECURITY.md)
- [Core Package README (`gardit`)](../packages/gardit/README.md)
- [Control Plane README (`@gardit/server`)](../packages/server/README.md)
- [Python SDK README (`sdk-python`)](../packages/sdk-python/README.md)
- [100-Concurrency Spend Benchmark](../benchmarks/concurrency-100.ts)
