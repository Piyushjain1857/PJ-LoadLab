import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// Diagnostic Custom Metrics
export const requestTimeouts = new Counter('request_timeouts');
export const dnsErrors = new Counter('dns_errors');
export const connRefused = new Counter('conn_refused');
export const connReset = new Counter('conn_reset');
export const rateLimited = new Counter('rate_limited');
export const serverErrors = new Counter('server_errors');
export const successRate = new Rate('success_rate');
export const ttfbTrend = new Trend('ttfb_ms');

const targetVUs = Math.min(2, parseInt(__ENV.TARGET_VUS || '1', 10));
const testDuration = __ENV.DURATION || '15s';

export const options = {
  vus: targetVUs,
  duration: testDuration,
  thresholds: {
    http_req_failed: ['rate<0.01'], // < 1% error
    http_req_duration: ['p(95)<1000'], // P95 under 1s
    request_timeouts: ['count<1'], // zero timeouts allowed in smoke
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

export default function () {
  const targetUrl = __ENV.TARGET_URL || 'http://localhost:3000/api/demo/fast';
  const timeoutMs = parseInt(__ENV.REQUEST_TIMEOUT_MS || '10000', 10);

  const res = http.get(targetUrl, {
    timeout: `${timeoutMs}ms`,
    tags: { test_type: 'smoke' },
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

  const sleepMs = parseInt(__ENV.SLEEP_MS || '200', 10);
  if (sleepMs > 0) sleep(sleepMs / 1000);
}
