# LangGraph 1.2.x + FastMCP Approval & Webhook Starter (Python)

Run a Python LangGraph approval pause/resume workflow and FastMCP tool guard backed by a self-hosted **Gardit Control Plane**, PostgreSQL, and Redis in under 60 seconds.

Default starter policy seeded declaratively in [`docker-compose.yml`](./docker-compose.yml):

- **Under `$50.00`:** Auto-authorized & settled atomically (plus duplicate replay protection and FastMCP schema introspection preservation).
- **`$50.01` to `$200.00`:** Pauses via `ApprovalRequiredError` (`HTTP 202`), emits a signed `approval.created` webhook (`X-Gardit-Signature`), waits for human approval in the Web UI or via webhook/CLI, and resumes cleanly (`approval.decided`).
- **Over `$200.00` & Kill Switch:** Blocks ceiling breaches (`CHECK_03_PER_ACTION_CEILING`), trips `agent:langgraph-refund-agent`, and delivers a signed `kill_switch.triggered` webhook.

---

## 60-Second Setup

```bash
npx degit soltrix-studios/gardit/examples/langgraph-approval-py gardit-langgraph-demo
cd gardit-langgraph-demo
cp .env.example .env
python -m venv .venv
# Linux/macOS: source .venv/bin/activate | Windows: .venv\Scripts\activate
pip install -r requirements.txt
docker compose up -d
```

Open **http://127.0.0.1:8080** (`GARDIT_ADMIN_PASSWORD`: `gardit-dev-admin`) to inspect the Approval Queue, Kill Switches, and Live Ledger.

---

## Run the 3-Step Demo

### Automated Demo (CI / Non-Interactive)

```bash
python src/langgraph_agent.py --auto-approve
```

### Interactive Human-in-the-Loop Mode (Approve via Web Dashboard)

```bash
python src/langgraph_agent.py
```

### With Live Signed Webhook Listener

Start the compose stack with `GARDIT_WEBHOOK_URL=http://host.docker.internal:19090/webhook` and run:

```bash
python src/langgraph_agent.py --auto-approve --webhook-port 19090
```

### Optional Real LangGraph `1.2.x` + FastMCP Extras

```bash
pip install ".[langgraph,fastmcp]"
```

When `langgraph` is installed, `src/langgraph_agent.py` builds a real `StateGraph` + `MemorySaver` + `interrupt()` + `Command(resume=...)` graph; otherwise it runs the identical state-machine transition flow with zero extra dependencies.
