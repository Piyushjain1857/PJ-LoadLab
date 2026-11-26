// PJ LoadLab Frontend Controller (Vanilla JavaScript)

// Determine API backend base URL:
// When served from backend port 3000, use relative paths.
// When opened via Live Server (port 5500) or file://, target backend at http://localhost:3000
const API_BASE = (window.location.protocol.startsWith('http') && window.location.port === '3000')
  ? ''
  : 'http://localhost:3000';

document.addEventListener('DOMContentLoaded', () => {
  // DOM Elements
  const testForm = document.getElementById('test-form');
  const targetUrlInput = document.getElementById('target-url');
  const testTypeSelect = document.getElementById('test-type');
  const vusInput = document.getElementById('target-vus');
  const durationInput = document.getElementById('test-duration');
  const maxRateInput = document.getElementById('max-rate');
  const timeoutInput = document.getElementById('timeout-sec');
  const authStagingChk = document.getElementById('auth-staging');

  const btnStart = document.getElementById('btn-start');
  const btnStop = document.getElementById('btn-stop');
  const btnDownloadActive = document.getElementById('btn-download-active');
  const btnClearTerminal = document.getElementById('btn-clear-terminal');
  const autoscrollChk = document.getElementById('autoscroll-chk');

  const globalStatusBadge = document.getElementById('global-status-badge');
  const activeStateText = document.getElementById('active-state-text');
  const activeTestIdText = document.getElementById('active-test-id');
  const activeElapsedText = document.getElementById('active-elapsed');

  const progressBarFill = document.getElementById('progress-bar-fill');
  const progressPercentText = document.getElementById('progress-percent');
  const progressStageText = document.getElementById('progress-stage');

  const infoMode = document.getElementById('info-mode');
  const infoVus = document.getElementById('info-vus');
  const infoDur = document.getElementById('info-dur');
  const infoTarget = document.getElementById('info-target');

  // Metrics elements
  const mTotalRequests = document.getElementById('m-total-requests');
  const mRps = document.getElementById('m-rps');
  const mActiveVus = document.getElementById('m-active-vus');
  const mSuccessful = document.getElementById('m-successful');
  const mFailed = document.getElementById('m-failed');
  const mTimeouts = document.getElementById('m-timeouts');
  const mErrorPct = document.getElementById('m-error-pct');
  const mAvgDuration = document.getElementById('m-avg-duration');
  const mP95 = document.getElementById('m-p95');
  const mP99 = document.getElementById('m-p99');
  const mDropped = document.getElementById('m-dropped');
  const mDuration = document.getElementById('m-duration');

  // Capacity elements
  const capSustainableRps = document.getElementById('cap-sustainable-rps');
  const capSustainableVus = document.getElementById('cap-sustainable-vus');
  const capP95 = document.getElementById('cap-p95');
  const capSlaStatus = document.getElementById('cap-sla-status');
  const capLastSuccess = document.getElementById('cap-last-success');
  const capFirstFailed = document.getElementById('cap-first-failed');

  // Calculator elements
  const calcUsers = document.getElementById('calc-users');
  const calcReqs = document.getElementById('calc-reqs');
  const calcLatency = document.getElementById('calc-latency');
  const calcPodCap = document.getElementById('calc-pod-cap');
  const calcRps = document.getElementById('calc-rps');
  const calcConcurrency = document.getElementById('calc-concurrency');
  const calcPods = document.getElementById('calc-pods');
  const calcLbs = document.getElementById('calc-lbs');
  const calcBandwidth = document.getElementById('calc-bandwidth');
  const calcScaleFactor = document.getElementById('calc-scale-factor');

  // Diagnostics and tables
  const diagTbody = document.getElementById('diag-tbody');
  const terminalOutput = document.getElementById('terminal-output');
  const reportsTbody = document.getElementById('reports-tbody');

  // Demo Endpoint buttons
  document.querySelectorAll('.btn-demo').forEach((btn) => {
    btn.addEventListener('click', () => {
      targetUrlInput.value = btn.getAttribute('data-url');
      infoTarget.textContent = targetUrlInput.value;
    });
  });

  // Local state
  let currentTestId = null;
  let testStartTime = null;
  let totalDurationSec = 20;
  let eventSource = null;
  let lastReportData = null;

  function parseDurationSec(str) {
    if (!str) return 20;
    const m = String(str).match(/^(\d+)([smh]?)$/i);
    if (!m) return 20;
    const v = parseInt(m[1], 10);
    const u = (m[2] || 's').toLowerCase();
    if (u === 's') return v;
    if (u === 'm') return v * 60;
    if (u === 'h') return v * 3600;
    return v;
  }

  function appendTerminal(text) {
    if (!text) return;
    terminalOutput.textContent += (terminalOutput.textContent ? '\n' : '') + text;
    if (autoscrollChk.checked) {
      terminalOutput.scrollTop = terminalOutput.scrollHeight;
    }
  }

  btnClearTerminal.addEventListener('click', () => {
    terminalOutput.textContent = '';
  });

  function updateStatusUI(state, testId) {
    activeStateText.textContent = state.toUpperCase();
    activeStateText.className = `value state-${state}`;

    globalStatusBadge.textContent = state === 'idle' ? 'SYSTEM READY' : `TEST ${state.toUpperCase()}`;
    globalStatusBadge.className = `badge badge-${state}`;

    if (state === 'running') {
      btnStart.disabled = true;
      btnStop.disabled = false;
      btnDownloadActive.disabled = true;
    } else {
      btnStart.disabled = false;
      btnStop.disabled = true;
      if (currentTestId) {
        btnDownloadActive.disabled = false;
      }
    }

    if (testId) {
      activeTestIdText.textContent = testId;
    }
  }

  function updateMetricsUI(metrics) {
    if (!metrics) return;

    mTotalRequests.textContent = Number(metrics.totalRequests || 0).toLocaleString();
    mRps.textContent = Number(metrics.rps || 0).toFixed(1);
    mActiveVus.textContent = Number(metrics.vus || 0);
    mSuccessful.textContent = Number(metrics.successfulRequests || 0).toLocaleString();
    mFailed.textContent = Number(metrics.failedRequests || 0).toLocaleString();
    mTimeouts.textContent = Number(metrics.timeouts || 0).toLocaleString();

    mErrorPct.textContent = `${Number(metrics.errorPercentage || 0).toFixed(2)}%`;
    mAvgDuration.textContent = `${Number(metrics.avgDuration || 0).toFixed(1)} ms`;
    mP95.textContent = `${Number(metrics.p95Latency || 0).toFixed(1)} ms`;
    mP99.textContent = `${Number(metrics.p99Latency || 0).toFixed(1)} ms`;
    mDropped.textContent = Number(metrics.droppedIterations || 0);

    const elapsed = metrics.elapsedSeconds !== undefined ? metrics.elapsedSeconds : Math.round((Date.now() - (testStartTime || Date.now())) / 1000);
    mDuration.textContent = `${elapsed}s`;
    activeElapsedText.textContent = `${elapsed}s`;

    if (totalDurationSec > 0) {
      const pct = Math.min(100, Math.round((elapsed / totalDurationSec) * 100));
      progressBarFill.style.width = `${pct}%`;
      progressPercentText.textContent = `${pct}%`;

      if (pct < 20) progressStageText.textContent = 'Ramp-up / Warmup';
      else if (pct < 80) progressStageText.textContent = 'Sustained Load Execution';
      else if (pct < 100) progressStageText.textContent = 'Cooldown / Finalizing';
      else progressStageText.textContent = 'Completed';
    }
  }

  function renderDiagnostics(diagnostics) {
    if (!diagnostics || !Array.isArray(diagnostics) || diagnostics.length === 0) {
      diagTbody.innerHTML = '<tr><td colspan="4" class="text-center">No diagnostic anomalies found.</td></tr>';
      return;
    }

    diagTbody.innerHTML = diagnostics.map((d) => {
      const verdictClass = d.verdict.toLowerCase();
      return `
        <tr>
          <td><strong>${escapeHtml(d.category)}</strong></td>
          <td><span class="badge-diag ${verdictClass}">${escapeHtml(d.verdict)}</span></td>
          <td>${escapeHtml(d.evidence)}</td>
          <td>${escapeHtml(d.recommendation)}</td>
        </tr>
      `;
    }).join('');
  }

  function renderCapacity(capacity) {
    if (!capacity) return;
    const m = capacity.measured;
    if (m) {
      capSustainableRps.textContent = `${m.sustainableRPS} req/s`;
      capSustainableVus.textContent = `${m.sustainableVUs} VUs`;
      capP95.textContent = `${m.p95LatencyMs} ms`;
      capSlaStatus.textContent = m.sloMet ? 'PASS (Under Thresholds)' : 'FAIL (Thresholds Breached)';
      capSlaStatus.style.color = m.sloMet ? '#1a7f37' : '#cf222e';

      capLastSuccess.textContent = m.lastSuccessfulStage || '—';
      capFirstFailed.textContent = m.firstFailedStage || '—';
    }

    const t = capacity.theoretical10M;
    if (t) {
      calcLatency.value = Math.max(5, Math.round(t.measuredAvgLatencyMs || 80));
      recompute10M();
    }
  }

  function recompute10M() {
    const users = parseFloat(calcUsers.value) || 10000000;
    const reqsPerUser = parseFloat(calcReqs.value) || 3;
    const latencyMs = parseFloat(calcLatency.value) || 80;
    const podCap = parseFloat(calcPodCap.value) || 250;

    const usersPerSec = users / 60;
    const reqRps = Math.round(usersPerSec * reqsPerUser);
    const latencySec = latencyMs / 1000;
    const concurrency = Math.round(reqRps * latencySec);
    const pods = Math.ceil(concurrency / podCap);
    const lbs = Math.max(2, Math.ceil(concurrency / 40000));
    const bandwidthGbps = ((reqRps * 15 * 8) / 1000000).toFixed(1);

    calcRps.textContent = `${reqRps.toLocaleString()} req/s`;
    calcConcurrency.textContent = `${concurrency.toLocaleString()} in-flight`;
    calcPods.textContent = `${pods.toLocaleString()} pods`;
    calcLbs.textContent = `${lbs} instances`;
    calcBandwidth.textContent = `${bandwidthGbps} Gbps`;

    const measuredRps = lastReportData && lastReportData.capacityAnalysis && lastReportData.capacityAnalysis.measured
      ? lastReportData.capacityAnalysis.measured.sustainableRPS
      : 0;

    if (measuredRps > 0) {
      const multiplier = Math.round(reqRps / measuredRps);
      calcScaleFactor.textContent = `${multiplier.toLocaleString()}x scale needed`;
    } else {
      calcScaleFactor.textContent = 'Run test to compute';
    }
  }

  [calcUsers, calcReqs, calcLatency, calcPodCap].forEach((el) => {
    el.addEventListener('input', recompute10M);
  });

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // Connect SSE
  function initSSE() {
    if (eventSource) {
      eventSource.close();
    }

    eventSource = new EventSource(`${API_BASE}/api/test/events`);

    eventSource.addEventListener('status', (e) => {
      try {
        const data = JSON.parse(e.data);
        updateStatusUI(data.state || 'idle', data.testId);
      } catch (err) {}
    });

    eventSource.addEventListener('log', (e) => {
      try {
        const data = JSON.parse(e.data);
        appendTerminal(data.text);
      } catch (err) {}
    });

    eventSource.addEventListener('metric', (e) => {
      try {
        const data = JSON.parse(e.data);
        updateMetricsUI(data);
      } catch (err) {}
    });

    eventSource.addEventListener('complete', (e) => {
      try {
        const data = JSON.parse(e.data);
        updateStatusUI(data.status, data.testId);
        lastReportData = data.report;
        if (data.report) {
          if (data.report.diagnostics) renderDiagnostics(data.report.diagnostics);
          if (data.report.capacityAnalysis) renderCapacity(data.report.capacityAnalysis);
        }
        loadReportsArchive();
      } catch (err) {}
    });

    eventSource.onerror = () => {
      // Reconnect automatically handled by EventSource
    };
  }

  // Start Test Form Submission
  testForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    if (!authStagingChk.checked) {
      alert('Please confirm staging / local authorization before starting load generation.');
      return;
    }

    const payload = {
      targetUrl: targetUrlInput.value.trim(),
      testType: testTypeSelect.value,
      vus: parseInt(vusInput.value, 10),
      duration: durationInput.value.trim(),
      maxRate: parseInt(maxRateInput.value, 10),
      timeoutSeconds: parseInt(timeoutInput.value, 10),
    };

    totalDurationSec = parseDurationSec(payload.duration);
    testStartTime = Date.now();
    infoMode.textContent = testTypeSelect.options[testTypeSelect.selectedIndex].text;
    infoVus.textContent = payload.vus;
    infoDur.textContent = payload.duration;
    infoTarget.textContent = payload.targetUrl;

    appendTerminal(`\n--- Starting ${payload.testType.toUpperCase()} test on ${payload.targetUrl} ---`);
    updateStatusUI('running', 'Initializing...');

    try {
      const res = await fetch(`${API_BASE}/api/test/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) {
        alert(data.error || (data.errors && data.errors.join('\n')) || 'Failed to start test.');
        updateStatusUI('idle', null);
      } else {
        currentTestId = data.testId;
        activeTestIdText.textContent = data.testId;
      }
    } catch (err) {
      alert(`Network error starting test: ${err.message}`);
      updateStatusUI('idle', null);
    }
  });

  // Emergency Stop Button
  btnStop.addEventListener('click', async () => {
    if (!confirm('Execute Emergency Stop? This will immediately terminate all active k6 workers.')) {
      return;
    }

    try {
      btnStop.disabled = true;
      const res = await fetch(`${API_BASE}/api/test/stop`, { method: 'POST' });
      const data = await res.json();
      appendTerminal('[EMERGENCY STOP TRIGGERED] Stop command sent to backend.');
    } catch (err) {
      alert(`Error triggering stop: ${err.message}`);
    }
  });

  // Download Latest Report Button
  btnDownloadActive.addEventListener('click', () => {
    if (!currentTestId) return;
    window.location.href = `${API_BASE}/api/reports/${currentTestId}`;
  });

  // Fetch Reports Archive
  async function loadReportsArchive() {
    try {
      const res = await fetch(`${API_BASE}/api/reports`);
      const data = await res.json();
      if (data.success && data.reports) {
        if (data.reports.length === 0) {
          reportsTbody.innerHTML = '<tr><td colspan="10" class="text-center">No reports generated yet.</td></tr>';
          return;
        }

        reportsTbody.innerHTML = data.reports.map((r) => {
          const dateStr = new Date(r.timestamp).toLocaleString();
          return `
            <tr>
              <td>${dateStr}</td>
              <td><code>${escapeHtml(r.testId)}</code></td>
              <td><strong>${escapeHtml(r.testType.toUpperCase())}</strong></td>
              <td><span class="code-span">${escapeHtml(r.targetUrl)}</span></td>
              <td>${r.vus}</td>
              <td>${escapeHtml(r.duration)}</td>
              <td><span class="badge badge-${escapeHtml(r.status)}">${escapeHtml(r.status)}</span></td>
              <td><strong>${r.sustainableRPS}</strong> req/s</td>
              <td>${r.p95LatencyMs} ms</td>
              <td>
                <a href="${API_BASE}/api/reports/${escapeHtml(r.testId)}" class="btn btn-sm btn-outline" download>Download JSON</a>
              </td>
            </tr>
          `;
        }).join('');
      }
    } catch (e) {
      reportsTbody.innerHTML = '<tr><td colspan="10" class="text-center">Failed to load reports archive.</td></tr>';
    }
  }

  // Initial Boot
  initSSE();
  loadReportsArchive();
  recompute10M();
});
