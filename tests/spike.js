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

const spikeVUs = parseInt(__ENV.TARGET_VUS || '30', 10);
const baselineVUs = Math.max(1, Math.round(spikeVUs * 0.1));
const totalSeconds = parseDurationSec(__ENV.DURATION || '40s', 40);

const s1 = Math.max(3, Math.round(totalSeconds * 0.20)); // Baseline
const s2 = Math.max(2, Math.round(totalSeconds * 0.10)); // Spike surge
const s3 = Math.max(3, Math.round(totalSeconds * 0.20)); // Spike sustained
const s4 = Math.max(2, Math.round(totalSeconds * 0.10)); // Sharp drop
const s5 = Math.max(3, totalSeconds - s1 - s2 - s3 - s4); // Baseline observation

export const options = {
  stages: [
    { duration: `${s1}s`, target: baselineVUs }, // Baseline
    { duration: `${s2}s`, target: spikeVUs },    // Rapid surge to peak
    { duration: `${s3}s`, target: spikeVUs },    // Hold peak
    { duration: `${s4}s`, target: baselineVUs }, // Drop back to baseline
    { duration: `${s5}s`, target: baselineVUs }, // Post-spike recovery monitoring
  ],
  thresholds: {
    http_req_failed: ['rate<0.10'], // Less than 10% errors during spike
    http_req_duration: ['p(95)<3000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

export default function () {
  const targetUrl = __ENV.TARGET_URL || 'http://localhost:3000/api/demo/fast';
  const timeoutMs = parseInt(__ENV.REQUEST_TIMEOUT_MS || '10000', 10);

  const res = http.get(targetUrl, {
    timeout: `${timeoutMs}ms`,
    tags: { test_type: 'spike' },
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

  const sleepMs = parseInt(__ENV.SLEEP_MS || '100', 10);
  if (sleepMs > 0) sleep(sleepMs / 1000);
}
