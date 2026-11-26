const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const url = require('url');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/public', express.static(path.join(__dirname, 'public')));

// Explicit root route to serve dashboard
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Directories
const REPORTS_DIR = path.join(__dirname, 'reports');
const CONFIG_PATH = path.join(__dirname, 'config', 'limits.json');
const TESTS_DIR = path.join(__dirname, 'tests');

if (!fs.existsSync(REPORTS_DIR)) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

// Load safety configuration
function loadLimits() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('Error loading limits.json, using defaults:', err.message);
    return {
      safety: {
        maxVUs: 500,
        maxDurationSeconds: 600,
        maxRequestRate: 2000,
        defaultTimeoutSeconds: 10,
        enforceAllowlist: true,
      },
      allowedTargets: ['localhost', '127.0.0.1', '::1', '0.0.0.0', 'staging.local'],
      thresholds: {
        errorRateBreachPercent: 1.0,
        p95LatencyBreachMs: 1000,
        timeoutBreachPercent: 2.0,
      },
    };
  }
}

// Active Test State
let activeTest = null;
const sseClients = new Set();

// Helper: Broadcast to all SSE clients
function broadcastSSE(eventType, data) {
  const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (e) {
      sseClients.delete(client);
    }
  }
}

// Periodic SSE keep-alive comment
setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(': keep-alive\n\n');
    } catch (e) {
      sseClients.delete(client);
    }
  }
}, 15000);

// ==========================================
// 1. Built-in Demonstration Target Endpoints
// ==========================================

// Fast endpoint (instant 200 OK)
app.get('/api/demo/fast', (req, res) => {
  res.json({
    status: 'ok',
    endpoint: 'fast',
    timestamp: Date.now(),
    message: 'PJ LoadLab demo fast endpoint responding normally.',
  });
});

// Slow endpoint (simulates server lag: 200-400ms)
app.get('/api/demo/slow', (req, res) => {
  const delay = Math.floor(Math.random() * 200) + 200;
  setTimeout(() => {
    res.json({
      status: 'ok',
      endpoint: 'slow',
      delayMs: delay,
      timestamp: Date.now(),
    });
  }, delay);
});

// Flaky endpoint (simulates ~30% 500/503 server errors)
app.get('/api/demo/flaky', (req, res) => {
  const rand = Math.random();
  if (rand < 0.20) {
    res.status(503).json({ error: 'Service Unavailable', code: 503 });
  } else if (rand < 0.35) {
    res.status(500).json({ error: 'Internal Server Overload', code: 500 });
  } else {
    res.json({ status: 'ok', endpoint: 'flaky', timestamp: Date.now() });
  }
});

// Timeout endpoint (holds connection for 40s to deliberately trigger client timeout)
app.get('/api/demo/timeout', (req, res) => {
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.json({ status: 'completed_after_long_delay' });
    }
  }, 40000);

  req.on('close', () => {
    clearTimeout(timer);
  });
});

// Rate limited endpoint (max 30 req/sec)
let rateLimitWindow = Date.now();
let rateLimitCount = 0;
app.get('/api/demo/ratelimit', (req, res) => {
  const now = Date.now();
  if (now - rateLimitWindow > 1000) {
    rateLimitWindow = now;
    rateLimitCount = 0;
  }
  rateLimitCount++;
  if (rateLimitCount > 30) {
    res.setHeader('Retry-After', '1');
    return res.status(429).json({
      error: 'Too Many Requests',
      limit: 30,
      window: '1s',
      retryAfterSeconds: 1,
    });
  }
  res.json({ status: 'ok', requestInWindow: rateLimitCount });
});

// ==========================================
// 2. Input Validation & Security Engine
// ==========================================

function parseDurationSeconds(str) {
  if (!str) return 0;
  const match = String(str).trim().match(/^(\d+)([smh]?)$/i);
  if (!match) return 0;
  const val = parseInt(match[1], 10);
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 's') return val;
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  return val;
}

function validateParameters(body) {
  const limits = loadLimits();
  const errors = [];

  // Target URL validation
  if (!body.targetUrl || typeof body.targetUrl !== 'string') {
    errors.push('Target URL is required.');
  } else {
    try {
      const parsed = new url.URL(body.targetUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push('Target URL must use HTTP or HTTPS protocol.');
      }
      const hostname = parsed.hostname.toLowerCase();
      const isLocal = ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(hostname);

      if (!isLocal && limits.safety.enforceAllowlist) {
        const isAllowed = limits.allowedTargets.some(
          (allowed) => hostname === allowed || hostname.endsWith('.' + allowed)
        );
        if (!isAllowed) {
          errors.push(
            `Target host "${hostname}" is not in the approved limits allowlist (${limits.allowedTargets.join(', ')}). To authorize this target: add "${hostname}" to "allowedTargets" in config/limits.json, or set "enforceAllowlist": false.`
          );
        }
      }
    } catch (e) {
      errors.push('Invalid Target URL format.');
    }
  }

  // Test Type validation
  const validTestTypes = ['smoke', 'load', 'stress', 'spike', 'breakpoint', 'recovery'];
  if (!body.testType || !validTestTypes.includes(body.testType)) {
    errors.push(`Invalid test type. Allowed types: ${validTestTypes.join(', ')}`);
  }

  // VUs validation
  const vus = parseInt(body.vus, 10);
  if (isNaN(vus) || vus < 1 || vus > limits.safety.maxVUs) {
    errors.push(`Virtual Users must be an integer between 1 and ${limits.safety.maxVUs}.`);
  }

  // Duration validation
  const durationSec = parseDurationSeconds(body.duration);
  if (durationSec < 2 || durationSec > limits.safety.maxDurationSeconds) {
    errors.push(
      `Test duration must be between 2s and ${limits.safety.maxDurationSeconds}s (e.g., 30s, 1m).`
    );
  }

  // Max Rate validation
  if (body.maxRate !== undefined && body.maxRate !== '') {
    const rate = parseInt(body.maxRate, 10);
    if (isNaN(rate) || rate < 1 || rate > limits.safety.maxRequestRate) {
      errors.push(
        `Max request rate must be an integer between 1 and ${limits.safety.maxRequestRate} req/s.`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    sanitized: {
      targetUrl: body.targetUrl ? body.targetUrl.trim() : '',
      testType: body.testType,
      vus,
      duration: body.duration ? String(body.duration).trim() : '30s',
      durationSeconds: durationSec,
      maxRate: body.maxRate ? parseInt(body.maxRate, 10) : limits.safety.maxRequestRate,
      timeoutSeconds: Math.min(60, Math.max(1, parseInt(body.timeoutSeconds || limits.safety.defaultTimeoutSeconds, 10))),
    },
  };
}

// ==========================================
// 3. Timeout & Performance Diagnostic Analyzer
// ==========================================

function analyzeDiagnostics(summary, logs, testType) {
  const metrics = (summary && summary.metrics) || {};
  const limits = loadLimits();
  const diagnostics = [];

  const totalReqs = metrics.http_reqs ? metrics.http_reqs.count : 0;
  const failedReqs = metrics.http_req_failed ? metrics.http_req_failed.passes : 0;
  const timeoutCount = metrics.request_timeouts ? metrics.request_timeouts.count : 0;
  const rateLimitCount = metrics.rate_limited ? metrics.rate_limited.count : 0;
  const dnsErrorCount = metrics.dns_errors ? metrics.dns_errors.count : 0;
  const connRefusedCount = metrics.conn_refused ? metrics.conn_refused.count : 0;
  const connResetCount = metrics.conn_reset ? metrics.conn_reset.count : 0;
  const serverErrorCount = metrics.server_errors ? metrics.server_errors.count : 0;
  const droppedIters = metrics.dropped_iterations ? metrics.dropped_iterations.count : 0;

  const avgDuration = metrics.http_req_duration ? metrics.http_req_duration.avg : 0;
  const p95Duration = metrics.http_req_duration && metrics.http_req_duration['p(95)'] !== undefined
    ? metrics.http_req_duration['p(95)']
    : 0;
  const avgTTFB = metrics.http_req_waiting ? metrics.http_req_waiting.avg : 0;
  const avgConnecting = metrics.http_req_connecting ? metrics.http_req_connecting.avg : 0;
  const avgTLS = metrics.http_req_tls_handshaking ? metrics.http_req_tls_handshaking.avg : 0;

  const logText = logs.join('\n').toLowerCase();

  // 1. Server Overload
  const ttfbRatio = avgDuration > 0 ? (avgTTFB / avgDuration) * 100 : 0;
  if (serverErrorCount > 0 || (ttfbRatio > limits.diagnostics.ttfbThresholdPercent && p95Duration > 2000)) {
    diagnostics.push({
      category: 'Server Overload',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `${serverErrorCount} server errors (5xx) detected. Average TTFB waiting time was ${avgTTFB.toFixed(1)}ms (${ttfbRatio.toFixed(1)}% of total response time). Backend processing queue is saturated.`,
      recommendation: 'Scale application worker threads/replicas, inspect database query bottlenecks, and review backend CPU/memory utilization under load.',
    });
  } else if (timeoutCount > 0 && avgConnecting < 50) {
    diagnostics.push({
      category: 'Server Overload',
      verdict: 'SUSPECTED',
      confidence: 'Medium',
      evidence: `TCP connection succeeded rapidly (${avgConnecting.toFixed(1)}ms), but requests timed out waiting for server response bytes. Likely backend thread pool exhaustion.`,
      recommendation: 'Examine server event-loop latency, thread pool sizes, and database connection pools.',
    });
  } else {
    diagnostics.push({
      category: 'Server Overload',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: `TTFB ratio was within normal bounds (${ttfbRatio.toFixed(1)}%), and 0 unhandled 5xx server errors occurred.`,
      recommendation: 'No server-side saturation detected at this traffic tier.',
    });
  }

  // 2. Load Balancer Timeout
  const has504 = logText.includes('504 gateway timeout') || logText.includes('gateway timeout');
  const exact30s = Math.abs(avgDuration - 30000) < limits.diagnostics.roundTimeoutToleranceMs;
  const exact60s = Math.abs(avgDuration - 60000) < limits.diagnostics.roundTimeoutToleranceMs;

  if (has504 || (timeoutCount > 0 && (exact30s || exact60s))) {
    diagnostics.push({
      category: 'Load Balancer Timeout',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `Observed HTTP 504 or requests timed out at an exact standard proxy boundary (~${exact30s ? '30s' : '60s'}). Reverse proxy/ALB severed connection before backend finished.`,
      recommendation: 'Increase reverse proxy idle/gateway timeout (e.g. nginx proxy_read_timeout, AWS ALB idle timeout) or optimize backend response time.',
    });
  } else if (timeoutCount > 0 && logText.includes('timeout')) {
    diagnostics.push({
      category: 'Load Balancer Timeout',
      verdict: 'SUSPECTED',
      confidence: 'Low',
      evidence: `Request timeouts occurred (${timeoutCount}), but did not fall exactly on standard 30s/60s proxy boundaries. Could be intermediate gateway or client timeout.`,
      recommendation: 'Verify reverse proxy timeout headers and ingress controller connection drop counters.',
    });
  } else {
    diagnostics.push({
      category: 'Load Balancer Timeout',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: 'No gateway timeouts or round boundary severances detected.',
      recommendation: 'Proxy-to-upstream communication functioning normally.',
    });
  }

  // 3. DNS Failure
  if (dnsErrorCount > 0 || logText.includes('lookup') || logText.includes('no such host')) {
    diagnostics.push({
      category: 'DNS Failure',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `DNS resolution failed with ${dnsErrorCount} lookup failures (code 1010). Name resolution could not resolve the target hostname.`,
      recommendation: 'Check /etc/hosts, DNS server health, and ensure hostname is reachable from the load generator.',
    });
  } else {
    diagnostics.push({
      category: 'DNS Failure',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: 'Hostnames resolved cleanly with 0 resolution faults.',
      recommendation: 'DNS subsystem is healthy.',
    });
  }

  // 4. TLS Connection Delay
  if (avgTLS > limits.diagnostics.tlsThresholdMs || logText.includes('tls handshake') || logText.includes('certificate')) {
    diagnostics.push({
      category: 'TLS Connection Delay',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `Average TLS handshake latency reached ${avgTLS.toFixed(1)}ms (threshold: ${limits.diagnostics.tlsThresholdMs}ms). Cryptographic negotiation is causing initial packet delay.`,
      recommendation: 'Enable TLS session resumption, HTTP/2, OCSP stapling, or terminate TLS at an ingress edge/CDN.',
    });
  } else {
    diagnostics.push({
      category: 'TLS Connection Delay',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: `TLS handshake average was ${avgTLS.toFixed(1)}ms.`,
      recommendation: 'TLS overhead is negligible.',
    });
  }

  // 5. Network Failure
  if (connRefusedCount > 0 || connResetCount > 0 || logText.includes('connection refused') || logText.includes('reset by peer')) {
    diagnostics.push({
      category: 'Network Failure',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `Network connection drops encountered: ${connRefusedCount} connection refused and ${connResetCount} resets by peer. TCP backlog buffer full or firewall rejecting SYNs.`,
      recommendation: 'Inspect SYN backlog size (net.ipv4.tcp_max_syn_backlog), OS somaxconn limits, and firewall/security group connection state tables.',
    });
  } else {
    diagnostics.push({
      category: 'Network Failure',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: 'Zero TCP connection refusals or network resets observed.',
      recommendation: 'L4 network transport layer is solid.',
    });
  }

  // 6. Rate Limiting
  if (rateLimitCount > 0 || logText.includes('429 too many requests')) {
    diagnostics.push({
      category: 'Rate Limiting',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `${rateLimitCount} requests were blocked with HTTP 429 Too Many Requests. Protective rate limiting or WAF active.`,
      recommendation: 'Whitelist load testing IP on API gateways / WAF, or tune token-bucket / leaky-bucket capacity for performance test tiers.',
    });
  } else {
    diagnostics.push({
      category: 'Rate Limiting',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: 'No HTTP 429 responses received.',
      recommendation: 'Target allowed traffic through without throttling.',
    });
  }

  // 7. Load Generator Exhaustion
  if (droppedIters > 0 || logText.includes('too many open files') || logText.includes('cannot assign requested address')) {
    diagnostics.push({
      category: 'Load Generator Exhaustion',
      verdict: 'CONFIRMED',
      confidence: 'High',
      evidence: `${droppedIters} dropped iterations recorded on k6 engine. File descriptor or ephemeral port exhaustion detected on test runner.`,
      recommendation: 'Run `ulimit -n 65535` on macOS and enable ephemeral port recycling (`sysctl -w net.inet.ip.portrange.first=1024`).',
    });
  } else {
    diagnostics.push({
      category: 'Load Generator Exhaustion',
      verdict: 'HEALTHY',
      confidence: 'High',
      evidence: 'Zero dropped iterations. Local k6 engine delivered expected concurrency without client bottlenecking.',
      recommendation: 'Client-side resources were adequate for this test load.',
    });
  }

  return diagnostics;
}

// ==========================================
// 4. Maximum Capacity & 10M Calculator
// ==========================================

function calculateCapacity(summary, sanitizedConfig) {
  const metrics = (summary && summary.metrics) || {};
  const limits = loadLimits();

  const totalReqs = metrics.http_reqs ? metrics.http_reqs.count : 0;
  const actualRate = metrics.http_reqs ? metrics.http_reqs.rate : 0;
  const failedReqs = metrics.http_req_failed ? metrics.http_req_failed.passes : 0;
  const successReqs = Math.max(0, totalReqs - failedReqs);
  const errorRatePercent = totalReqs > 0 ? (failedReqs / totalReqs) * 100 : 0;

  const avgDuration = metrics.http_req_duration ? metrics.http_req_duration.avg : 50;
  const p95Duration = metrics.http_req_duration && metrics.http_req_duration['p(95)'] !== undefined
    ? metrics.http_req_duration['p(95)']
    : 100;
  const p99Duration = metrics.http_req_duration && metrics.http_req_duration['p(99)'] !== undefined
    ? metrics.http_req_duration['p(99)']
    : 150;

  // Sustainable capacity heuristics:
  // Must have error rate <= threshold (1.0%) and P95 <= threshold (1000ms)
  const isHealthy = errorRatePercent <= limits.thresholds.errorRateBreachPercent && p95Duration <= limits.thresholds.p95LatencyBreachMs;

  let sustainableRPS = 0;
  let sustainableVUs = 0;
  let lastSuccessfulStage = '';
  let firstFailedStage = '';

  if (isHealthy) {
    sustainableRPS = Math.round(actualRate * 10) / 10;
    sustainableVUs = sanitizedConfig.vus;
    lastSuccessfulStage = `Stage Peak (${sanitizedConfig.vus} VUs @ ${sustainableRPS} RPS, 0% error, P95: ${p95Duration.toFixed(1)}ms)`;
    firstFailedStage = 'None — All SLA thresholds met successfully.';
  } else {
    // If degraded, calculate safe throughput below failure
    const safeFactor = Math.max(0.1, 1 - (errorRatePercent / 100));
    sustainableRPS = Math.round(actualRate * safeFactor * 0.75 * 10) / 10;
    sustainableVUs = Math.max(1, Math.round(sanitizedConfig.vus * safeFactor * 0.7));
    lastSuccessfulStage = `Baseline ramp prior to saturation (est. ${sustainableVUs} VUs @ ${sustainableRPS} RPS)`;
    firstFailedStage = `Threshold Breach at Peak (${sanitizedConfig.vus} VUs: Error Rate ${errorRatePercent.toFixed(2)}%, P95 ${p95Duration.toFixed(1)}ms)`;
  }

  // ==========================================
  // Theoretical 10M Users / Minute Calculator
  // ==========================================
  // 10,000,000 users per minute = 166,666.67 users per second
  const TARGET_USERS_PER_MIN = 10000000;
  const USERS_PER_SEC = TARGET_USERS_PER_MIN / 60; // 166,666.67
  const ASSUMED_REQS_PER_USER = 3; // Standard page journey: HTML, API call, Auth/Session
  const REQUIRED_RPS = Math.round(USERS_PER_SEC * ASSUMED_REQS_PER_USER); // ~500,000 RPS

  // Little's Law: Concurrent in-flight requests L = Throughput (req/s) * Response Time (sec)
  const avgLatencySec = Math.max(0.02, avgDuration / 1000);
  const REQUIRED_CONCURRENCY = Math.round(REQUIRED_RPS * avgLatencySec);

  // Practical infrastructure recommendations:
  // Assumed capacity per standard container replica (e.g. 2 vCPU, 4GB RAM Node.js/Go): 250 concurrent requests
  const CONCURRENCY_PER_POD = 250;
  const PODS_NEEDED = Math.ceil(REQUIRED_CONCURRENCY / CONCURRENCY_PER_POD);

  // Load balancers (e.g., standard AWS ALB or GCP Regional LB: ~50k active conns per tier):
  const LOAD_BALANCERS_NEEDED = Math.max(2, Math.ceil(REQUIRED_CONCURRENCY / 40000));

  // Bandwidth estimation: assume 15 KB average payload
  const AVG_PAYLOAD_KB = 15;
  const BANDWIDTH_GBPS = Math.round(((REQUIRED_RPS * AVG_PAYLOAD_KB * 8) / 1000000) * 10) / 10;

  // Scale multiplier compared to current measured sustainable throughput
  const scaleMultiplier = sustainableRPS > 0 ? Math.round(REQUIRED_RPS / sustainableRPS) : 'N/A';

  return {
    measured: {
      sustainableRPS,
      sustainableVUs,
      errorRatePercent: Math.round(errorRatePercent * 100) / 100,
      p95LatencyMs: Math.round(p95Duration * 10) / 10,
      p99LatencyMs: Math.round(p99Duration * 10) / 10,
      lastSuccessfulStage,
      firstFailedStage,
      sloMet: isHealthy,
    },
    theoretical10M: {
      targetUsersPerMin: TARGET_USERS_PER_MIN,
      usersPerSec: Math.round(USERS_PER_SEC),
      assumedReqsPerUser: ASSUMED_REQS_PER_USER,
      requiredTargetRPS: REQUIRED_RPS,
      measuredAvgLatencyMs: Math.round(avgDuration * 10) / 10,
      requiredConcurrentConnections: REQUIRED_CONCURRENCY,
      estimatedPodReplicas: PODS_NEEDED,
      estimatedLoadBalancers: LOAD_BALANCERS_NEEDED,
      estimatedNetworkBandwidthGbps: BANDWIDTH_GBPS,
      scaleMultiplierNeeded: scaleMultiplier,
      explanation:
        'Calculated using Little’s Law (L = λ × W) based on your measured response time. No actual traffic generated for this analytical forecast.',
    },
  };
}

// ==========================================
// 5. REST & SSE Endpoints
// ==========================================

// SSE Stream
app.get('/api/test/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  sseClients.add(res);

  // Send initial state immediately
  res.write(
    `event: status\ndata: ${JSON.stringify({
      state: activeTest ? activeTest.status : 'idle',
      testId: activeTest ? activeTest.id : null,
      testType: activeTest ? activeTest.config.testType : null,
      targetUrl: activeTest ? activeTest.config.targetUrl : null,
    })}\n\n`
  );

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Start Test
app.post('/api/test/start', (req, res) => {
  if (activeTest && activeTest.status === 'running') {
    return res.status(409).json({
      success: false,
      error: 'A test is already running. Please wait or trigger an Emergency Stop.',
      activeTestId: activeTest.id,
    });
  }

  const validation = validateParameters(req.body);
  if (!validation.valid) {
    return res.status(400).json({
      success: false,
      errors: validation.errors,
    });
  }

  const config = validation.sanitized;
  const testId = `pj-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const testScriptPath = path.join(TESTS_DIR, `${config.testType}.js`);

  if (!fs.existsSync(testScriptPath)) {
    return res.status(404).json({
      success: false,
      error: `Test script for type "${config.testType}" not found at ${testScriptPath}.`,
    });
  }

  const reportFilePath = path.join(REPORTS_DIR, `report-${testId}.json`);
  const rawSummaryPath = path.join(REPORTS_DIR, `raw-${testId}.json`);
  const k6Port = 6565; // k6 REST API port

  // Setup active test state
  activeTest = {
    id: testId,
    status: 'running',
    startTime: Date.now(),
    config,
    reportFilePath,
    rawSummaryPath,
    process: null,
    pollInterval: null,
    logs: [],
    latestMetrics: {
      totalRequests: 0,
      rps: 0,
      vus: 0,
      successfulRequests: 0,
      failedRequests: 0,
      timeouts: 0,
      errorPercentage: 0,
      avgDuration: 0,
      p95Latency: 0,
      p99Latency: 0,
      droppedIterations: 0,
      elapsedSeconds: 0,
    },
  };

  // Safe k6 execution arguments (No shell injection)
  const k6Args = [
    'run',
    '--no-color',
    '--address', `localhost:${k6Port}`,
    '--summary-export', rawSummaryPath,
    '--summary-trend-stats', 'avg,min,med,max,p(90),p(95),p(99)',
    '-e', `TARGET_URL=${config.targetUrl}`,
    '-e', `TARGET_VUS=${config.vus}`,
    '-e', `DURATION=${config.duration}`,
    '-e', `MAX_RATE=${config.maxRate}`,
    '-e', `REQUEST_TIMEOUT_MS=${config.timeoutSeconds * 1000}`,
    testScriptPath,
  ];

  broadcastSSE('status', {
    state: 'running',
    testId,
    config,
    message: `Starting ${config.testType.toUpperCase()} test on ${config.targetUrl}`,
  });

  broadcastSSE('log', {
    timestamp: new Date().toISOString(),
    text: `[PJ LoadLab Engine] Initializing ${config.testType.toUpperCase()} profile (VUs: ${config.vus}, Duration: ${config.duration}, Target: ${config.targetUrl})`,
    stream: 'system',
  });

  try {
    const child = spawn('/opt/homebrew/bin/k6', k6Args, {
      cwd: __dirname,
      env: {
        ...process.env,
        PATH: process.env.PATH + ':/opt/homebrew/bin:/usr/local/bin',
      },
    });

    activeTest.process = child;

    // Handle stdout
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      activeTest.logs.push(text);
      broadcastSSE('log', {
        timestamp: new Date().toISOString(),
        text: text.trimEnd(),
        stream: 'stdout',
      });
    });

    // Handle stderr
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      activeTest.logs.push(text);
      broadcastSSE('log', {
        timestamp: new Date().toISOString(),
        text: text.trimEnd(),
        stream: 'stderr',
      });
    });

    // Real-time metric poller via k6 REST API
    activeTest.pollInterval = setInterval(async () => {
      if (!activeTest || activeTest.status !== 'running') return;
      try {
        const [statusRes, metricsRes] = await Promise.all([
          fetch(`http://localhost:${k6Port}/v1/status`).then((r) => r.json()).catch(() => null),
          fetch(`http://localhost:${k6Port}/v1/metrics`).then((r) => r.json()).catch(() => null),
        ]);

        if (statusRes || metricsRes) {
          const elapsed = Math.round((Date.now() - activeTest.startTime) / 1000);
          let currentVUs = 0;
          if (statusRes && statusRes.data && statusRes.data.attributes) {
            currentVUs = statusRes.data.attributes.vus || 0;
          }

          let reqCount = 0;
          let reqRate = 0;
          let failedCount = 0;
          let timeoutCount = 0;
          let avgDur = 0;
          let p95 = 0;
          let p99 = 0;
          let dropped = 0;

          if (metricsRes && Array.isArray(metricsRes.data)) {
            for (const item of metricsRes.data) {
              const id = item.id;
              const sample = item.attributes && item.attributes.sample;
              if (!sample) continue;

              if (id === 'http_reqs') {
                reqCount = sample.count || 0;
                reqRate = Math.round((sample.rate || 0) * 10) / 10;
              } else if (id === 'http_req_failed') {
                failedCount = sample.passes || 0;
              } else if (id === 'request_timeouts') {
                timeoutCount = sample.count || 0;
              } else if (id.startsWith('http_req_duration')) {
                avgDur = Math.round((sample.avg || 0) * 10) / 10;
                p95 = Math.round((sample['p(95)'] || 0) * 10) / 10;
                p99 = Math.round((sample['p(99)'] || 0) * 10) / 10;
              } else if (id === 'dropped_iterations') {
                dropped = sample.count || 0;
              } else if (id === 'vus' && currentVUs === 0) {
                currentVUs = sample.value || 0;
              }
            }
          }

          const successCount = Math.max(0, reqCount - failedCount);
          const errorPct = reqCount > 0 ? Math.round(((failedCount + timeoutCount) / reqCount) * 10000) / 100 : 0;

          activeTest.latestMetrics = {
            totalRequests: reqCount,
            rps: reqRate,
            vus: currentVUs,
            successfulRequests: successCount,
            failedRequests: failedCount,
            timeouts: timeoutCount,
            errorPercentage: errorPct,
            avgDuration: avgDur,
            p95Latency: p95,
            p99Latency: p99,
            droppedIterations: dropped,
            elapsedSeconds: elapsed,
          };

          broadcastSSE('metric', activeTest.latestMetrics);
        }
      } catch (e) {
        // Suppress poll errors during setup/teardown
      }
    }, 750);

    // Process completion
    child.on('close', (code, signal) => {
      if (activeTest.pollInterval) {
        clearInterval(activeTest.pollInterval);
        activeTest.pollInterval = null;
      }

      const wasAborted = activeTest.status === 'aborted';
      // Exit code 0 is clean success; code 99 is a k6 threshold breach (breakpoint / failure detection)
      const isThresholdBreach = code === 99;
      const finalStatus = wasAborted ? 'aborted' : (code === 0 || isThresholdBreach ? 'completed' : 'failed');
      activeTest.status = finalStatus;

      // Parse summary JSON
      let summaryData = null;
      try {
        if (fs.existsSync(rawSummaryPath)) {
          const raw = fs.readFileSync(rawSummaryPath, 'utf8');
          summaryData = JSON.parse(raw);
        }
      } catch (err) {
        console.error('Error reading raw summary JSON:', err.message);
      }

      // Compute diagnostics and capacity analysis
      const diagnostics = analyzeDiagnostics(summaryData, activeTest.logs, config.testType);
      const capacity = calculateCapacity(summaryData, config);

      // Final report object
      const finalReport = {
        testId,
        timestamp: new Date().toISOString(),
        testType: config.testType,
        targetUrl: config.targetUrl,
        status: finalStatus,
        exitCode: code,
        exitSignal: signal,
        configuration: config,
        liveMetrics: activeTest.latestMetrics,
        summaryMetrics: summaryData ? summaryData.metrics : null,
        diagnostics,
        capacityAnalysis: capacity,
        logs: activeTest.logs,
      };

      try {
        fs.writeFileSync(reportFilePath, JSON.stringify(finalReport, null, 2), 'utf8');
      } catch (err) {
        console.error('Error writing report file:', err.message);
      }

      broadcastSSE('log', {
        timestamp: new Date().toISOString(),
        text: `[PJ LoadLab Engine] Test finished with status "${finalStatus}" (Exit code: ${code}). Report saved to ${path.basename(reportFilePath)}.`,
        stream: 'system',
      });

      broadcastSSE('complete', {
        testId,
        status: finalStatus,
        report: finalReport,
      });

      broadcastSSE('status', {
        state: finalStatus,
        testId,
      });
    });

    child.on('error', (err) => {
      console.error('Child process error:', err);
      if (activeTest.pollInterval) {
        clearInterval(activeTest.pollInterval);
      }
      activeTest.status = 'failed';
      broadcastSSE('log', {
        timestamp: new Date().toISOString(),
        text: `[PJ LoadLab Error] Failed to execute k6 binary: ${err.message}`,
        stream: 'system',
      });
      broadcastSSE('status', { state: 'failed', testId });
    });

    return res.json({
      success: true,
      message: 'Test started successfully.',
      testId,
      config,
    });
  } catch (err) {
    if (activeTest.pollInterval) clearInterval(activeTest.pollInterval);
    activeTest = null;
    return res.status(500).json({
      success: false,
      error: `Failed to spawn k6 process: ${err.message}`,
    });
  }
});

// Emergency Stop
app.post('/api/test/stop', (req, res) => {
  if (!activeTest || activeTest.status !== 'running') {
    return res.status(400).json({
      success: false,
      message: 'No test is currently running to stop.',
    });
  }

  broadcastSSE('log', {
    timestamp: new Date().toISOString(),
    text: '[EMERGENCY STOP TRIGGERED] Operator requested immediate test abortion. Terminating k6 child process...',
    stream: 'system',
  });

  activeTest.status = 'aborted';

  if (activeTest.process) {
    try {
      activeTest.process.kill('SIGINT');
      setTimeout(() => {
        if (activeTest && activeTest.process && !activeTest.process.killed) {
          activeTest.process.kill('SIGKILL');
        }
      }, 1500);
    } catch (e) {
      console.error('Error sending kill signal:', e.message);
    }
  }

  return res.json({
    success: true,
    message: 'Emergency Stop issued. Test process terminated.',
    testId: activeTest.id,
  });
});

// Current Test Status
app.get('/api/test/status', (req, res) => {
  res.json({
    state: activeTest ? activeTest.status : 'idle',
    testId: activeTest ? activeTest.id : null,
    metrics: activeTest ? activeTest.latestMetrics : null,
    config: activeTest ? activeTest.config : null,
    startTime: activeTest ? activeTest.startTime : null,
  });
});

// List Historical Reports
app.get('/api/reports', (req, res) => {
  try {
    const files = fs.readdirSync(REPORTS_DIR).filter((f) => f.startsWith('report-') && f.endsWith('.json'));
    const reports = [];

    for (const file of files) {
      try {
        const fullPath = path.join(REPORTS_DIR, file);
        const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        reports.push({
          testId: data.testId,
          timestamp: data.timestamp,
          testType: data.testType,
          targetUrl: data.targetUrl,
          status: data.status,
          vus: data.configuration ? data.configuration.vus : 0,
          duration: data.configuration ? data.configuration.duration : 'N/A',
          sustainableRPS: data.capacityAnalysis && data.capacityAnalysis.measured ? data.capacityAnalysis.measured.sustainableRPS : 0,
          errorRatePercent: data.capacityAnalysis && data.capacityAnalysis.measured ? data.capacityAnalysis.measured.errorRatePercent : 0,
          p95LatencyMs: data.capacityAnalysis && data.capacityAnalysis.measured ? data.capacityAnalysis.measured.p95LatencyMs : 0,
          fileName: file,
        });
      } catch (e) {
        // ignore corrupted files
      }
    }

    reports.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.json({ success: true, count: reports.length, reports });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get Single Report
app.get('/api/reports/:id', (req, res) => {
  const testId = req.params.id;
  // Prevent directory traversal
  const safeId = path.basename(testId).replace(/[^a-zA-Z0-9_-]/g, '');
  const reportPath = path.join(REPORTS_DIR, `report-${safeId}.json`);

  if (!fs.existsSync(reportPath)) {
    return res.status(404).json({ success: false, error: 'Report not found.' });
  }

  try {
    const content = fs.readFileSync(reportPath, 'utf8');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="pj-loadlab-${safeId}.json"`);
    res.send(content);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Limits Configuration
app.get('/api/config', (req, res) => {
  res.json(loadLimits());
});

// Start Server
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`  PJ LoadLab — Website Stress & Breakpoint Tool`);
  console.log(`  Server running on http://localhost:${PORT}`);
  console.log(`  Demo Endpoints:`);
  console.log(`    - Fast:    http://localhost:${PORT}/api/demo/fast`);
  console.log(`    - Slow:    http://localhost:${PORT}/api/demo/slow`);
  console.log(`    - Flaky:   http://localhost:${PORT}/api/demo/flaky`);
  console.log(`    - Timeout: http://localhost:${PORT}/api/demo/timeout`);
  console.log(`====================================================`);
});
