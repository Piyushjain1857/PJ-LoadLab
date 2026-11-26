# PJ LoadLab — Website Stress & Breakpoint Testing Tool

A lightweight, high-performance website load testing, stress testing, breakpoint detection, and timeout diagnostic platform engineered for macOS (Apple Silicon). Built with pure Vanilla HTML5/CSS/JavaScript, Node.js + Express, and powered by the Grafana k6 testing engine.

---

## Architecture & Technology Stack

- **Frontend:** Pure HTML5, readable responsive CSS, Vanilla JavaScript (No React, Vite, TS, Tailwind, or complex build chains).
- **Backend:** Node.js (v18+) & Express.js.
- **Testing Engine:** Grafana k6 (`/opt/homebrew/bin/k6` on macOS Apple Silicon).
- **Real-Time Telemetry:** Server-Sent Events (SSE) streaming live k6 terminal logs and metrics.
- **Report Storage:** Structured local JSON files stored in `reports/`.
- **Security & Safety Controls:** Strict hostname allowlisting, parameter clamping, process isolation, and command injection prevention.

---

## Folder Structure

```text
PJ-LoadLab/
├── public/
│   ├── index.html        # Single-page testing dashboard
│   ├── style.css         # Lightweight, high-contrast, clean styling
│   └── script.js         # Vanilla JS SSE client, metrics updater & calculator
├── tests/
│   ├── smoke.js          # Availability check (1-2 VUs, strict SLA)
│   ├── load.js           # Standard expected traffic curve (ramp, hold, ramp-down)
│   ├── stress.js         # Overload testing to identify performance degradation
│   ├── spike.js          # Sudden surge to peak and recovery observation
│   ├── breakpoint.js     # Incremental stepping to identify first failure threshold
│   └── recovery.js       # Post-stress recovery and latency healing evaluation
├── config/
│   └── limits.json       # Allowlist, max VUs, rate limits, and failure thresholds
├── reports/              # Local storage for all historical JSON test reports
├── server.js             # Express API server, SSE streamer, k6 runner & diagnostics
├── package.json          # Node.js project manifest
├── .gitignore            # Git exclusion rules
└── README.md             # Documentation and quickstart guide
```

---

## Quickstart: Installation & macOS Terminal Commands

### 1. Prerequisites (macOS Apple Silicon)
Ensure Node.js and Grafana k6 are installed:
```bash
# Install Homebrew if not already installed
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# Install Grafana k6
brew install k6

# Install Node.js (v18 or higher)
brew install node
```

### 2. Install Project Dependencies
Open Terminal, navigate to the project directory, and install:
```bash
cd "/Users/piyush/Documents/PJ LoadLab"
npm install
```

### 3. Start PJ LoadLab
Run the application server:
```bash
npm start
```
The server will boot on `http://localhost:3000`.

### 4. Open the Web Dashboard
Open your browser and navigate to:
```text
http://localhost:3000
```

---

## Built-in Demonstration Server Endpoints

PJ LoadLab includes built-in endpoints for instant, zero-setup testing right out of the box:

| Endpoint | Target URL | Simulated Behavior |
| :--- | :--- | :--- |
| **Fast** | `http://localhost:3000/api/demo/fast` | Instant 200 OK (~2ms), ideal for baseline smoke testing. |
| **Slow** | `http://localhost:3000/api/demo/slow` | Simulates backend latency (200ms–400ms delay). |
| **Flaky** | `http://localhost:3000/api/demo/flaky` | Simulates intermittent 500 / 503 errors (~30% failure rate). |
| **Timeout** | `http://localhost:3000/api/demo/timeout` | Deliberately hangs request for 40s to test timeout diagnostic analyzer. |
| **Rate Limited** | `http://localhost:3000/api/demo/ratelimit` | Returns HTTP 429 Too Many Requests if traffic exceeds 30 req/s. |

Click any of the **Quick Local Demo Endpoints** buttons at the top of the dashboard to populate the form instantly.

---

## Testing Modes

1. **Smoke Test (`tests/smoke.js`)**
   - Verifies basic availability and endpoint health with minimal load (1–2 VUs, short duration).
   - Strict zero-timeout requirement.
2. **Load Test (`tests/load.js`)**
   - Evaluates performance under expected production volume using standard 3-stage traffic: ramp-up (20%), sustained steady load (60%), and ramp-down (20%).
3. **Stress Test (`tests/stress.js`)**
   - Progressively pushes past normal capacity (50% → 100% → 150% → 200% target VUs) to uncover performance degradation knees and memory bottlenecks.
4. **Spike Test (`tests/spike.js`)**
   - Tests system resilience against a sudden traffic surge (from 10% baseline to 100% peak within seconds), followed by recovery observation.
5. **Breakpoint Test (`tests/breakpoint.js`)**
   - Steps traffic up incrementally. Configured with `abortOnFail: true` on error rate (>5%), P95 latency (>2500ms), and timeouts (>10), stopping immediately when the breaking point is reached.
6. **Recovery Test (`tests/recovery.js`)**
   - Subjects the service to heavy stress, then drops back to a low baseline to measure whether error rates and response times return to healthy levels.

---

## Timeout & Root Cause Diagnostic Analyzer

When tests encounter timeouts (e.g., `Request Failed: request timeout`), PJ LoadLab evaluates timing components (`http_req_waiting` / TTFB, `http_req_connecting`, `http_req_tls_handshaking`, `http_req_receiving`), error codes, and server response codes to classify root causes:

| Failure Mode | Diagnosis Logic | Verdict |
| :--- | :--- | :--- |
| **Server Overload** | Average TTFB (`http_req_waiting`) > 85% of total request duration with low TCP connect time, or HTTP 502/503 responses. | **CONFIRMED** |
| **Load Balancer Timeout** | HTTP 504 Gateway Timeout or timeouts clustering near standard proxy timeouts (~30s or ~60s). | **CONFIRMED** |
| **DNS Failure** | Error code 1010 or error messages containing `lookup` / `no such host`. | **CONFIRMED** |
| **TLS Delay** | Handshake latency > 500ms or cryptographic negotiation failure (code 1030). | **CONFIRMED** |
| **Network Failure** | TCP connection refused (code 1020) or connection reset by peer (`ECONNRESET`). | **CONFIRMED** |
| **Rate Limiting** | HTTP 429 Too Many Requests or 503 with rate limit headers. | **CONFIRMED** |
| **Load Generator Exhaustion** | Dropped iterations > 0 or client socket exhaustion (`bind: address already in use`). | **CONFIRMED** |

---

## Maximum Sustainable Capacity & 10M Capacity Calculator

### 1. Sustainable Capacity Detection
- Evaluates maximum sustainable throughput (RPS) where error rate $\le 1.0\%$ and P95 latency $\le 1000\text{ ms}$.
- Pinpoints the **Last Successful Testing Stage** and **First Failed Performance Stage**.

### 2. Theoretical 10M Users / Minute Calculator
Calculates infrastructure requirements using **Little's Law** ($L = \lambda \times W$):
$$\lambda = \frac{10,000,000 \text{ users}}{60 \text{ sec}} \times 3 \text{ reqs/user} \approx 500,000 \text{ req/s}$$
$$L = \lambda \times W = 500,000 \text{ req/s} \times \text{Avg Latency (sec)}$$
- Automatically inputs measured latency from your test.
- Computes in-flight concurrent connections, required container/pod replicas, load balancer instances, and estimated network bandwidth (Gbps).
- *Strictly analytical; generates zero outbound traffic.*

---

## Safety Controls & Configuration

Safety ceilings and target allowlists are enforced in `config/limits.json`:

```json
{
  "safety": {
    "maxVUs": 500,
    "maxDurationSeconds": 600,
    "maxRequestRate": 2000,
    "defaultTimeoutSeconds": 10,
    "enforceAllowlist": true
  },
  "allowedTargets": [
    "localhost",
    "127.0.0.1",
    "::1",
    "0.0.0.0",
    "staging.local",
    "test.k6.io"
  ]
}
```

- **Emergency Stop:** Immediate execution abort (`POST /api/test/stop`), terminating the child process with `SIGINT` (followed by `SIGKILL` if necessary) and compiling partial reports.
- **Allowlist Enforced:** Prevents unauthorized traffic generation against non-whitelisted targets.
- **Process Guard:** Blocks multiple simultaneous tests (`409 Conflict`).

---

## REST API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/test/start` | Starts a test profile (`targetUrl`, `testType`, `vus`, `duration`, `maxRate`, `timeoutSeconds`). |
| `POST` | `/api/test/stop` | Triggers emergency stop on the currently running test. |
| `GET` | `/api/test/status` | Returns the current execution status, live metrics, and configuration. |
| `GET` | `/api/test/events` | Server-Sent Events (SSE) stream for real-time logs, metrics, and state transitions. |
| `GET` | `/api/reports` | Returns the archive list of historical test runs. |
| `GET` | `/api/reports/:id` | Downloads the full JSON report for a specific test run. |
| `GET` | `/api/config` | Returns current limits and target allowlist. |

---

## License & Authorization Notice
PJ LoadLab is designed exclusively for testing authorized infrastructure, staging environments, and localhost services. Always obtain explicit permission before executing stress or load tests against external servers.
