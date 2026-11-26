import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

export const requestTimeouts = new Counter('request_timeouts');
export const dnsErrors = new Counter('dns_errors');
export const connRefused = new Counter('conn_refused');
export const connReset = new Counter('conn_reset');
export const rateLimited = new Counter('rate_limited');
export const serverErrors = new Counter('server_errors');
export const successRate = new Rate('success_rate');
export const ttfbTrend = new Trend('ttfb_ms');

function parseDurationSec(str, defaultSec) {
  if (!str) return defaultSec;
  const match = String(str).match(/^(\d+)([smh]?)$/);
  if (!match) return defaultSec;
  const num = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === 'm') return num * 60;
  if (unit === 'h') return num * 3600;
  return num;
}

const targetVUs = parseInt(__ENV.TARGET_VUS || '20', 10);
const totalSeconds = parseDurationSec(__ENV.DURATION || '60s', 60);

const rampSec = Math.max(3, Math.round(totalSeconds * 0.2));
const holdSec = Math.max(5, Math.round(totalSeconds * 0.6));
const coolSec = Math.max(2, totalSeconds - rampSec - holdSec);

export const options = {
  stages: [
    { duration: `${rampSec}s`, target: targetVUs }, // Ramp-up
    { duration: `${holdSec}s`, target: targetVUs }, // Steady load
    { duration: `${coolSec}s`, target: 0 },         // Ramp-down
  ],
  thresholds: {
    http_req_failed: ['rate<0.05'], // < 5% errors
    http_req_duration: ['p(95)<2000'], // 95% under 2s
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

export default function () {
  const targetUrl = __ENV.TARGET_URL || 'http://localhost:3000/api/demo/fast';
  const timeoutMs = parseInt(__ENV.REQUEST_TIMEOUT_MS || '10000', 10);

  const res = http.get(targetUrl, {
    timeout: `${timeoutMs}ms`,
    tags: { test_type: 'load' },
  });

  if (res.timings && typeof res.timings.waiting === 'number') {
    ttfbTrend.add(res.timings.waiting);
  }

  const isSuccess = res.status >= 200 && res.status < 400;
  successRate.add(isSuccess ? 1 : 0);

  if (res.status === 429) rateLimited.add(1);
  if (res.status >= 500) serverErrors.add(1);

  if (res.error_code || res.error) {
    const err = (res.error || '').toLowerCase();
    const code = res.error_code;
    if (code === 1050 || err.includes('timeout') || err.includes('deadline exceeded')) {
      requestTimeouts.add(1);
    } else if (code === 1010 || err.includes('lookup') || err.includes('no such host')) {
      dnsErrors.add(1);
    } else if (code === 1020 || err.includes('connection refused') || err.includes('connect: refused')) {
      connRefused.add(1);
    } else if (err.includes('connection reset') || err.includes('reset by peer')) {
      connReset.add(1);
    }
  }

  check(res, {
    'status is 2xx/3xx': (r) => r.status >= 200 && r.status < 400,
  });

  const sleepMs = parseInt(__ENV.SLEEP_MS || '150', 10);
  if (sleepMs > 0) sleep(sleepMs / 1000);
}
