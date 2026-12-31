// ── DOM References ──
const navBtns = document.querySelectorAll('.nav-btn');
const viewPanels = document.querySelectorAll('.view-panel');
const sidebarExamples = document.getElementById('sidebarExamples');
const sidebarHealthBtn = document.getElementById('sidebarHealthBtn');
const sidebarHealthDot = document.getElementById('sidebarHealthDot');
const sidebarHealthText = document.getElementById('sidebarHealthText');

// Chat elements
const chatForm = document.getElementById('chatForm');
const queryInput = document.getElementById('queryInput');
const sendBtn = document.getElementById('sendBtn');
const clearChatBtn = document.getElementById('clearChatBtn');
const chatMessages = document.getElementById('chatMessages');
const exampleBtns = document.querySelectorAll('.example-btn');

// PDF Studio elements
const pdfDropzone = document.getElementById('pdfDropzone');
const pdfFileInput = document.getElementById('pdfFileInput');
const selectedFileLabel = document.getElementById('selectedFileLabel');
const startUploadBtn = document.getElementById('startUploadBtn');
const startSampleBtn = document.getElementById('startSampleBtn');
const ingestFeedback = document.getElementById('ingestFeedback');
const refreshJobsBtn = document.getElementById('refreshJobsBtn');
const activeJobCard = document.getElementById('activeJobCard');
const jobFileTitle = document.getElementById('jobFileTitle');
const jobMetaLine = document.getElementById('jobMetaLine');
const jobStatusBadge = document.getElementById('jobStatusBadge');
const resumeActiveJobBtn = document.getElementById('resumeActiveJobBtn');
const ingestStepper = document.getElementById('ingestStepper');
const jobProgressFill = document.getElementById('jobProgressFill');
const jobProgressMessage = document.getElementById('jobProgressMessage');
const jobProgressPct = document.getElementById('jobProgressPct');
const statChunks = document.getElementById('statChunks');
const statExtracted = document.getElementById('statExtracted');
const statGraph = document.getElementById('statGraph');
const statVector = document.getElementById('statVector');
const jobLogConsole = document.getElementById('jobLogConsole');
const jobsListContainer = document.getElementById('jobsListContainer');

// Status view elements
const refreshStatsBtn = document.getElementById('refreshStatsBtn');
const statusLastChecked = document.getElementById('statusLastChecked');
const kpiServerStatus = document.getElementById('kpiServerStatus');
const kpiServerUptime = document.getElementById('kpiServerUptime');
const kpiNeo4jNodes = document.getElementById('kpiNeo4jNodes');
const kpiNeo4jRels = document.getElementById('kpiNeo4jRels');
const kpiPineconeVectors = document.getElementById('kpiPineconeVectors');
const kpiPineconeDim = document.getElementById('kpiPineconeDim');
const kpiLlmModel = document.getElementById('kpiLlmModel');
const kpiLlmMeta = document.getElementById('kpiLlmMeta');
const neo4jLatency = document.getElementById('neo4jLatency');
const neo4jBreakdown = document.getElementById('neo4jBreakdown');
const readinessList = document.getElementById('readinessList');

// ── API URL Helper (prevents trailing/double-slash bugs like //healthz) ──
function apiUrl(pathname) {
    const base =
        typeof window.CINEPULSE_API_BASE === 'string'
            ? window.CINEPULSE_API_BASE.trim().replace(/\/+$/, '')
            : '';
    const cleanPath = `/${String(pathname || '').replace(/^\/+/, '')}`;
    return `${base}${cleanPath}`;
}

function setSidebarHealth(state, text) {
    sidebarHealthDot.className = `status-dot ${state}`;
    sidebarHealthText.textContent = text;
}

// ── State ──
const STREAM_IDLE_TIMEOUT_MS = 45000; // Resets on every SSE chunk or keepalive heartbeat
const MAX_CLIENT_PDF_MB = 15;
let isSubmitting = false;
let selectedFile = null;
let activeEventSource = null;
let currentWatchedJobId = null;

// ── Safe Markdown Sanitizer (zero external deps) ──
const ALLOWED_TAGS = new Set([
    'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'a',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'small',
]);

const DROP_WITH_CONTENT_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed',
    'svg', 'math', 'form', 'noscript', 'template',
]);

function isSafeUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl, window.location.origin);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
    } catch {
        return false;
    }
}

function sanitizeNode(node, doc) {
    for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.COMMENT_NODE) {
            child.remove();
            continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;

        const tag = child.tagName.toLowerCase();
        if (DROP_WITH_CONTENT_TAGS.has(tag)) {
            child.remove();
            continue;
        }

        if (!ALLOWED_TAGS.has(tag)) {
            sanitizeNode(child, doc);
            const fragment = doc.createDocumentFragment();
            while (child.firstChild) fragment.appendChild(child.firstChild);
            child.replaceWith(fragment);
            continue;
        }

        for (const attr of Array.from(child.attributes)) {
            const name = attr.name.toLowerCase();
            if (tag === 'a' && name === 'href' && isSafeUrl(attr.value)) continue;
            child.removeAttribute(attr.name);
        }

        if (tag === 'a' && child.hasAttribute('href')) {
            child.setAttribute('rel', 'noopener noreferrer');
            child.setAttribute('target', '_blank');
        }

        sanitizeNode(child, doc);
    }
}

function renderSafeMarkdown(markdown) {
    const text = String(markdown ?? '');
    if (typeof window.marked?.parse !== 'function') {
        const p = document.createElement('p');
        p.style.whiteSpace = 'pre-wrap';
        p.textContent = text;
        return p;
    }
    const rawHtml = window.marked.parse(text, { breaks: true });
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    sanitizeNode(doc.body, doc);

    const fragment = document.createDocumentFragment();
    while (doc.body.firstChild) fragment.appendChild(doc.body.firstChild);
    return fragment;
}

// ── Formatting Helpers ──
function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${m}m ${r}s`;
    if (m > 0) return `${m}m ${r}s`;
    return `${r}s`;
}

// ── View Switching ──
function switchView(viewName) {
    navBtns.forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    viewPanels.forEach((panel) => {
        panel.classList.toggle('active', panel.id === `view-${viewName}`);
    });
    sidebarExamples.classList.toggle('hidden', viewName !== 'chat');

    if (viewName === 'studio') loadJobs();
    if (viewName === 'status') loadSystemStats();
    pingHealth();
}

navBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
});

sidebarHealthBtn.addEventListener('click', () => switchView('status'));

// ── Chat UI ──
function setControlsDisabled(disabled) {
    queryInput.disabled = disabled;
    if (sendBtn) sendBtn.disabled = disabled;
    exampleBtns.forEach((btn) => {
        btn.disabled = disabled;
    });
}

function createMessageElement(isUser) {
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${isUser ? 'user-message' : 'bot-message'}`;

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = isUser ? 'U' : 'AI';

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    msgDiv.appendChild(avatar);
    msgDiv.appendChild(bubble);
    return { msgDiv, bubble };
}

function addMessage(content, isUser = false, { classification = null, timings = null } = {}) {
    const { msgDiv, bubble } = createMessageElement(isUser);

    if (isUser) {
        const p = document.createElement('p');
        p.textContent = String(content ?? '');
        bubble.appendChild(p);
    } else {
        if (classification !== null) {
            const badge = document.createElement('small');
            badge.className = `source-badge ${classification}`;
            if (classification === 'similarity') {
                badge.textContent = '🧠 Fetched via Vector Similarity';
            } else if (classification === 'out_of_domain') {
                badge.textContent = '🎬 Scope Guide';
            } else {
                badge.textContent = '⚡ Fetched via Graph Knowledge';
            }
            bubble.appendChild(badge);
        }
        bubble.appendChild(renderSafeMarkdown(content));

        if (timings && typeof timings === 'object') {
            const labels = {
                totalMs: 'Total',
                domain_guard: 'Guard',
                entity_resolution: 'Entities',
                query_classification: 'Classify',
                graph_handler: 'Graph',
                similarity_handler: 'Hybrid Vector',
            };
            const bar = document.createElement('div');
            bar.className = 'timing-bar';
            ['totalMs', 'entity_resolution', 'query_classification', 'graph_handler', 'similarity_handler', 'domain_guard']
                .filter((k) => typeof timings[k] === 'number')
                .forEach((k) => {
                    const chip = document.createElement('span');
                    chip.className = 'timing-chip';
                    chip.textContent = `${labels[k]}: ${formatMs(timings[k])}`;
                    bar.appendChild(chip);
                });
            if (bar.childNodes.length > 0) bubble.appendChild(bar);
        }
    }

    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;
}

function addErrorMessage(label, message, { retryQuery = null } = {}) {
    const { msgDiv, bubble } = createMessageElement(false);
    const p = document.createElement('p');
    const em = document.createElement('em');
    em.textContent = `${label}:`;
    p.appendChild(em);
    p.appendChild(document.createTextNode(` ${message}`));
    bubble.appendChild(p);

    if (retryQuery) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'retry-btn';
        retryBtn.textContent = '↻ Retry';
        retryBtn.addEventListener('click', () => {
            if (isSubmitting) return;
            msgDiv.remove();
            handleQuery(retryQuery, { appendUserBubble: false });
        });
        bubble.appendChild(retryBtn);
    }

    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;
}

function createLiveStatusBubble() {
    hideLiveStatus();
    const { msgDiv, bubble } = createMessageElement(false);
    msgDiv.classList.add('typing');

    const row = document.createElement('div');
    row.className = 'status-stream-row';

    const indicator = document.createElement('div');
    indicator.className = 'typing-indicator';
    for (let i = 0; i < 3; i += 1) {
        const dot = document.createElement('div');
        dot.className = 'typing-dot';
        indicator.appendChild(dot);
    }

    const text = document.createElement('span');
    text.className = 'status-stream-text';
    text.textContent = 'Connecting…';

    const elapsed = document.createElement('span');
    elapsed.className = 'status-elapsed';
    elapsed.textContent = '0.0s';

    row.appendChild(indicator);
    row.appendChild(text);
    row.appendChild(elapsed);
    bubble.appendChild(row);
    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;

    const startedAt = Date.now();
    const timer = setInterval(() => {
        elapsed.textContent = `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    }, 100);

    return {
        setStatus(message) {
            text.textContent = message;
            chatMessages.scrollTop = chatMessages.scrollHeight;
        },
        stop() {
            clearInterval(timer);
            msgDiv.remove();
        },
    };
}

function hideLiveStatus() {
    chatMessages.querySelectorAll('.typing').forEach((el) => el.remove());
}

function parseSseBlock(block) {
    let eventName = 'message';
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) {
            eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart());
        }
    }
    if (dataLines.length === 0) return null;
    try {
        return { event: eventName, data: JSON.parse(dataLines.join('\n')) };
    } catch {
        return null;
    }
}

async function handleQuery(rawQuery, { appendUserBubble = true } = {}) {
    const query = String(rawQuery ?? '').trim();
    if (!query || isSubmitting) return;

    switchView('chat');
    isSubmitting = true;
    if (appendUserBubble) addMessage(query, true);
    queryInput.value = '';
    setControlsDisabled(true);

    const liveStatus = createLiveStatusBubble();
    const controller = new AbortController();
    let idleTimer = null;

    const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(), STREAM_IDLE_TIMEOUT_MS);
    };
    resetIdleTimer();

    try {
        const response = await fetch(apiUrl('/api/chat/stream'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
            signal: controller.signal,
        });

        if (!response.ok) {
            const contentType = response.headers.get('content-type') || '';
            const errBody = contentType.includes('application/json')
                ? await response.json().catch(() => null)
                : null;
            liveStatus.stop();
            addErrorMessage(
                'Error',
                errBody?.error || `Server returned HTTP ${response.status}.`,
                { retryQuery: errBody?.retryable !== false ? query : null }
            );
            return;
        }

        if (!response.body) {
            throw new Error('Streaming response body unavailable.');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let gotFinalEvent = false;

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            resetIdleTimer();

            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() || '';

            for (const block of blocks) {
                const evt = parseSseBlock(block);
                if (!evt) continue;

                if (evt.event === 'status') {
                    liveStatus.setStatus(evt.data.message || 'Processing…');
                } else if (evt.event === 'result') {
                    gotFinalEvent = true;
                    liveStatus.stop();
                    const cls =
                        evt.data.classification === 'similarity'
                            ? 'similarity'
                            : evt.data.classification === 'out_of_domain'
                              ? 'out_of_domain'
                              : 'graph';
                    addMessage(evt.data.answer, false, {
                        classification: cls,
                        timings: evt.data.timings || null,
                    });
                } else if (evt.event === 'error') {
                    gotFinalEvent = true;
                    liveStatus.stop();
                    addErrorMessage('Error', evt.data.error || 'Request failed.', {
                        retryQuery: evt.data.retryable !== false ? query : null,
                    });
                }
            }
        }

        if (!gotFinalEvent) {
            liveStatus.stop();
            addErrorMessage(
                'Connection Error',
                'The stream ended before a complete answer arrived.',
                { retryQuery: query }
            );
        }
    } catch (err) {
        liveStatus.stop();
        if (err?.name === 'AbortError') {
            addErrorMessage(
                'Timeout Error',
                'No response activity was received before timeout.',
                { retryQuery: query }
            );
        } else {
            addErrorMessage(
                'Connection Error',
                'Could not reach the server. Please verify it is running.',
                { retryQuery: query }
            );
        }
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
        isSubmitting = false;
        setControlsDisabled(false);
        queryInput.focus();
    }
}

chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleQuery(queryInput.value);
});

exampleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
        if (btn.disabled) return;
        handleQuery(btn.textContent);
    });
});

clearChatBtn.addEventListener('click', () => {
    chatMessages.querySelectorAll('.message:not([data-welcome="true"])').forEach((el) => el.remove());
});

// ── PDF Knowledge Studio ──
function setIngestFeedback(message, type = '') {
    ingestFeedback.textContent = message;
    ingestFeedback.className = `inline-feedback ${type}`.trim();
}

function selectPdfFile(file) {
    if (!file) {
        selectedFile = null;
        startUploadBtn.disabled = true;
        selectedFileLabel.textContent = `Supports PDF files up to ${MAX_CLIENT_PDF_MB} MB · Saved locally to gitignored uploads/`;
        return;
    }

    const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
    if (!isPdf) {
        selectedFile = null;
        startUploadBtn.disabled = true;
        setIngestFeedback('Please select a valid .pdf file.', 'error');
        return;
    }

    if (file.size > MAX_CLIENT_PDF_MB * 1024 * 1024) {
        selectedFile = null;
        startUploadBtn.disabled = true;
        setIngestFeedback(`File exceeds ${MAX_CLIENT_PDF_MB} MB limit.`, 'error');
        return;
    }

    selectedFile = file;
    startUploadBtn.disabled = false;
    selectedFileLabel.textContent = `Selected: ${file.name} (${formatBytes(file.size)})`;
    setIngestFeedback('');
}

pdfDropzone.addEventListener('click', () => pdfFileInput.click());
pdfDropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pdfFileInput.click();
    }
});
pdfFileInput.addEventListener('change', (e) => selectPdfFile(e.target.files?.[0] || null));

['dragenter', 'dragover'].forEach((evt) => {
    pdfDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        pdfDropzone.classList.add('dragover');
    });
});
['dragleave', 'drop'].forEach((evt) => {
    pdfDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        pdfDropzone.classList.remove('dragover');
    });
});
pdfDropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0] || null;
    selectPdfFile(file);
});

const STAGE_ORDER = ['parsing', 'extracting', 'graph', 'vector', 'completed'];

function updateStepper(stage, status) {
    const steps = ingestStepper.querySelectorAll('.step');
    const activeIdx = STAGE_ORDER.indexOf(stage);
    steps.forEach((step) => {
        const idx = STAGE_ORDER.indexOf(step.dataset.stage);
        step.classList.remove('active', 'done');
        if (status === 'completed' || status === 'completed_with_warnings') {
            step.classList.add('done');
        } else if (activeIdx >= 0) {
            if (idx < activeIdx) step.classList.add('done');
            else if (idx === activeIdx) step.classList.add('active');
        }
    });
}

function appendLogEntry(entry) {
    if (!entry) return;
    const line = document.createElement('div');
    line.className = `log-line ${entry.level || 'info'}`;
    const ts = document.createElement('span');
    ts.className = 'log-ts';
    const timeStr = entry.ts ? new Date(entry.ts).toLocaleTimeString() : '';
    ts.textContent = timeStr ? `[${timeStr}]` : '';
    line.appendChild(ts);
    line.appendChild(document.createTextNode(String(entry.message || '')));
    jobLogConsole.appendChild(line);

    while (jobLogConsole.childNodes.length > 150) {
        jobLogConsole.firstChild.remove();
    }
    jobLogConsole.scrollTop = jobLogConsole.scrollHeight;
}

function renderJobSummary(job, { replaceLogs = false } = {}) {
    if (!job) return;
    currentWatchedJobId = job.jobId;
    activeJobCard.classList.remove('hidden');
    jobFileTitle.textContent = job.fileName || job.jobId;
    jobMetaLine.textContent = `${job.jobId} · ${formatBytes(job.fileSize)} · Stage: ${job.stage}`;

    jobStatusBadge.textContent = job.status.replace(/_/g, ' ');
    jobStatusBadge.className = `badge ${job.status}`;

    const pct = job.progress?.percent ?? 0;
    jobProgressFill.style.width = `${pct}%`;
    jobProgressPct.textContent = `${pct}%`;
    jobProgressMessage.textContent = job.error || job.progress?.message || '—';

    statChunks.textContent = `${job.completedChunkCount || 0} / ${job.totalChunks || 0}`;
    statExtracted.textContent = `${job.extractedCount || 0}`;
    statGraph.textContent = `${job.graph?.insertedCount || 0} / ${job.graph?.total || 0}`;
    statVector.textContent = `${job.vector?.upsertedCount || 0} / ${job.vector?.total || 0}`;

    updateStepper(job.stage, job.status);

    resumeActiveJobBtn.classList.toggle('hidden', !job.canResume);
    resumeActiveJobBtn.onclick = () => resumeJob(job.jobId);

    if (replaceLogs) {
        jobLogConsole.textContent = '';
        (job.logs || []).forEach(appendLogEntry);
    }
}

function closeJobStream() {
    if (activeEventSource) {
        activeEventSource.close();
        activeEventSource = null;
    }
}

function watchJobEvents(jobId) {
    closeJobStream();
    currentWatchedJobId = jobId;
    const es = new EventSource(apiUrl(`/api/ingest/${encodeURIComponent(jobId)}/events`));
    activeEventSource = es;

    es.addEventListener('snapshot', (e) => {
        try {
            renderJobSummary(JSON.parse(e.data), { replaceLogs: true });
        } catch {
            // ignore
        }
    });

    es.addEventListener('progress', (e) => {
        try {
            renderJobSummary(JSON.parse(e.data));
        } catch {
            // ignore
        }
    });

    es.addEventListener('log', (e) => {
        try {
            appendLogEntry(JSON.parse(e.data));
        } catch {
            // ignore
        }
    });

    es.addEventListener('done', (e) => {
        try {
            renderJobSummary(JSON.parse(e.data));
            setIngestFeedback('Indexing finished. Graph & vectors updated.', 'ok');
        } catch {
            // ignore
        }
        closeJobStream();
        loadJobs();
    });

    es.addEventListener('error', (e) => {
        if (e?.data) {
            try {
                const payload = JSON.parse(e.data);
                renderJobSummary(payload);
                setIngestFeedback(payload.message || 'Job failed — checkpoint saved for resume.', 'error');
            } catch {
                // ignore
            }
            closeJobStream();
            loadJobs();
        }
    });
}

async function startUploadIngest() {
    if (!selectedFile) return;
    startUploadBtn.disabled = true;
    startSampleBtn.disabled = true;
    setIngestFeedback('Uploading PDF…');

    try {
        const formData = new FormData();
        formData.append('file', selectedFile);

        const res = await fetch(apiUrl('/api/ingest/start'), {
            method: 'POST',
            body: formData,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            setIngestFeedback(data?.error || `Upload failed (HTTP ${res.status}).`, 'error');
            return;
        }

        setIngestFeedback(`Started job ${data.jobId}. Streaming live progress…`, 'ok');
        selectedFile = null;
        pdfFileInput.value = '';
        selectedFileLabel.textContent = `Supports PDF files up to ${MAX_CLIENT_PDF_MB} MB · Saved locally to gitignored uploads/`;
        renderJobSummary(data.job, { replaceLogs: true });
        watchJobEvents(data.jobId);
        loadJobs();
    } catch {
        setIngestFeedback('Network error while uploading PDF.', 'error');
    } finally {
        startUploadBtn.disabled = !selectedFile;
        loadJobs();
    }
}

async function startSampleIngest() {
    startSampleBtn.disabled = true;
    setIngestFeedback('Starting bundled movie.pdf job…');
    try {
        const res = await fetch(apiUrl('/api/ingest/start'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ useBundledSample: true }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            setIngestFeedback(data?.error || `Failed to start job (HTTP ${res.status}).`, 'error');
            return;
        }
        setIngestFeedback(`Started job ${data.jobId}. Streaming live progress…`, 'ok');
        renderJobSummary(data.job, { replaceLogs: true });
        watchJobEvents(data.jobId);
        loadJobs();
    } catch {
        setIngestFeedback('Network error while starting job.', 'error');
    }
}

async function resumeJob(jobId) {
    setIngestFeedback(`Resuming ${jobId}…`);
    try {
        const res = await fetch(apiUrl('/api/ingest/start'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ resumeJobId: jobId }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            setIngestFeedback(data?.error || `Failed to resume job (HTTP ${res.status}).`, 'error');
            return;
        }
        setIngestFeedback(`Resumed ${jobId} from checkpoint.`, 'ok');
        renderJobSummary(data.job, { replaceLogs: true });
        watchJobEvents(jobId);
        loadJobs();
    } catch {
        setIngestFeedback('Network error while resuming job.', 'error');
    }
}

async function loadJobs() {
    try {
        const res = await fetch(apiUrl('/api/ingest/jobs'));
        if (!res.ok) return;
        const data = await res.json();

        const hasActive = Boolean(data.activeJobId);
        startSampleBtn.disabled = !data.bundledPdfAvailable || hasActive;
        if (data.bundledPdfAvailable) {
            startSampleBtn.textContent = `Index Bundled ${data.bundledPdfName} (${formatBytes(data.bundledPdfSize)})`;
        } else {
            startSampleBtn.textContent = 'No Bundled Sample PDF';
        }

        const jobs = Array.isArray(data.jobs) ? data.jobs : [];
        jobsListContainer.textContent = '';

        if (jobs.length === 0) {
            const p = document.createElement('p');
            p.className = 'empty-state';
            p.textContent = 'No ingestion jobs yet. Upload a PDF above to get started.';
            jobsListContainer.appendChild(p);
            return;
        }

        jobs.forEach((job) => {
            const row = document.createElement('div');
            row.className = 'job-row';

            const info = document.createElement('div');
            info.className = 'job-row-info';

            const title = document.createElement('div');
            title.className = 'job-row-title';
            title.textContent = job.fileName;

            const meta = document.createElement('div');
            meta.className = 'job-row-meta';
            meta.textContent = `${job.jobId} · Chunks ${job.completedChunkCount}/${job.totalChunks} · Movies ${job.extractedCount} · Neo4j ${job.graph.insertedCount} · Pinecone ${job.vector.upsertedCount}`;

            info.appendChild(title);
            info.appendChild(meta);

            const actions = document.createElement('div');
            actions.className = 'job-row-actions';

            const badge = document.createElement('span');
            badge.className = `badge ${job.status}`;
            badge.textContent = job.status.replace(/_/g, ' ');
            actions.appendChild(badge);

            const watchBtn = document.createElement('button');
            watchBtn.type = 'button';
            watchBtn.className = 'secondary-btn small';
            watchBtn.textContent = job.isActive ? 'Watch Live' : 'View Log';
            watchBtn.addEventListener('click', () => watchJobEvents(job.jobId));
            actions.appendChild(watchBtn);

            if (job.canResume && !hasActive) {
                const resBtn = document.createElement('button');
                resBtn.type = 'button';
                resBtn.className = 'primary-btn small';
                resBtn.textContent = '↻ Resume';
                resBtn.addEventListener('click', () => resumeJob(job.jobId));
                actions.appendChild(resBtn);
            }

            row.appendChild(info);
            row.appendChild(actions);
            jobsListContainer.appendChild(row);
        });

        // Auto-attach to active job on refresh
        if (data.activeJobId && currentWatchedJobId !== data.activeJobId) {
            watchJobEvents(data.activeJobId);
        }
    } catch {
        // Keep current view
    }
}

startUploadBtn.addEventListener('click', startUploadIngest);
startSampleBtn.addEventListener('click', startSampleIngest);
refreshJobsBtn.addEventListener('click', loadJobs);

// ── DB & System Status View ──
function addReadinessRow(name, detail, statusClass, statusLabel) {
    const row = document.createElement('div');
    row.className = 'readiness-row';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'readiness-name';
    title.textContent = name;
    const sub = document.createElement('div');
    sub.className = 'readiness-detail';
    sub.textContent = detail;
    left.appendChild(title);
    left.appendChild(sub);

    const badge = document.createElement('span');
    badge.className = `badge ${statusClass}`;
    badge.textContent = statusLabel;

    row.appendChild(left);
    row.appendChild(badge);
    readinessList.appendChild(row);
}

async function loadSystemStats() {
    refreshStatsBtn.disabled = true;
    try {
        const res = await fetch(apiUrl('/api/stats'), { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        if (data.status === 'healthy') {
            setSidebarHealth('ok', 'Server Online');
        } else if (data.neo4j?.ok || data.pinecone?.ok) {
            setSidebarHealth('warn', 'Partial Service');
        } else {
            setSidebarHealth('warn', 'Config Incomplete');
        }

        statusLastChecked.textContent = `Last checked: ${new Date(data.timestamp).toLocaleTimeString()} · Node ${data.nodeVersion}`;
        kpiServerStatus.textContent = data.status === 'healthy' ? 'Healthy' : 'Degraded';
        kpiServerUptime.textContent = `Uptime: ${formatUptime(data.uptimeSeconds)}`;

        if (data.neo4j?.ok) {
            kpiNeo4jNodes.textContent = `${data.neo4j.nodes.toLocaleString()} nodes`;
            kpiNeo4jRels.textContent = `${data.neo4j.relationships.toLocaleString()} relationships`;
            neo4jLatency.textContent = `Latency: ${formatMs(data.neo4j.latencyMs)}`;
        } else {
            kpiNeo4jNodes.textContent = 'Unavailable';
            kpiNeo4jRels.textContent = data.neo4j?.error || 'Check credentials';
            neo4jLatency.textContent = 'Offline';
        }

        if (data.pinecone?.ok) {
            kpiPineconeVectors.textContent = `${data.pinecone.totalVectors.toLocaleString()} vectors`;
            kpiPineconeDim.textContent = `Dim: ${data.pinecone.dimension} · ${data.config.pinecone.indexName}`;
        } else {
            kpiPineconeVectors.textContent = 'Unavailable';
            kpiPineconeDim.textContent = data.pinecone?.error || 'Check credentials';
        }

        kpiLlmModel.textContent = data.config.llm.model;
        kpiLlmMeta.textContent = `Timeout ${formatMs(data.config.llm.timeoutMs)} · Retries ${data.config.llm.maxRetries} · Stream ${data.config.llm.streamEnabled ? 'ON' : 'OFF'}`;

        // Neo4j label breakdown bars
        neo4jBreakdown.textContent = '';
        const labels = data.neo4j?.labels || {};
        const entries = Object.entries(labels);
        if (!data.neo4j?.ok || entries.length === 0) {
            const p = document.createElement('p');
            p.className = 'empty-state';
            p.textContent = data.neo4j?.ok ? 'No nodes indexed yet.' : 'Neo4j metrics unavailable.';
            neo4jBreakdown.appendChild(p);
        } else {
            const maxVal = Math.max(1, ...entries.map(([, c]) => c));
            entries.forEach(([label, count]) => {
                const row = document.createElement('div');
                row.className = 'breakdown-row';

                const top = document.createElement('div');
                top.className = 'breakdown-top';
                const nameEl = document.createElement('span');
                nameEl.textContent = label;
                const countEl = document.createElement('strong');
                countEl.textContent = count.toLocaleString();
                top.appendChild(nameEl);
                top.appendChild(countEl);

                const track = document.createElement('div');
                track.className = 'breakdown-track';
                const fill = document.createElement('div');
                fill.className = 'breakdown-fill';
                fill.style.width = `${Math.max(4, Math.round((count / maxVal) * 100))}%`;
                track.appendChild(fill);

                row.appendChild(top);
                row.appendChild(track);
                neo4jBreakdown.appendChild(row);
            });
        }

        // Readiness checklist
        readinessList.textContent = '';
        const svc = data.config.services;
        addReadinessRow(
            data.config.llm.provider || 'AI API Bank Gateway',
            data.config.llm.note || 'Endpoint hidden (server-side env)',
            data.config.llm.configured ? 'ok' : 'err',
            data.config.llm.configured ? 'Configured' : 'Missing key'
        );
        addReadinessRow(
            'Neo4j Aura Graph',
            data.neo4j?.ok ? `Connected (${formatMs(data.neo4j.latencyMs)})` : (data.neo4j?.error || 'Not connected'),
            data.neo4j?.ok ? 'ok' : (svc.neo4j ? 'warn' : 'err'),
            data.neo4j?.ok ? 'Online' : (svc.neo4j ? 'Unreachable' : 'Missing env')
        );
        addReadinessRow(
            'Pinecone Vector Store',
            `${data.config.pinecone.indexName} (expected ${data.config.pinecone.expectedDimension}d)`,
            data.pinecone?.ok ? 'ok' : (svc.pinecone ? 'warn' : 'err'),
            data.pinecone?.ok ? 'Online' : (svc.pinecone ? 'Unreachable' : 'Missing env')
        );
        addReadinessRow(
            'Gemini Embeddings',
            `${data.config.embeddings.model} (${data.config.embeddings.dimension}d)`,
            svc.embeddings ? 'ok' : 'err',
            svc.embeddings ? 'Configured' : 'Missing key'
        );
        addReadinessRow(
            'CORS Allowlist',
            data.config.cors.restricted
                ? `${data.config.cors.allowedOriginCount} allowed origin(s)`
                : 'Same-origin only (CORS_ORIGINS unset)',
            'ok',
            data.config.cors.restricted ? 'Restricted' : 'Same-origin'
        );
    } catch {
        statusLastChecked.textContent = 'Failed to fetch /api/stats. Verify server is running.';
    } finally {
        refreshStatsBtn.disabled = false;
    }
}

refreshStatsBtn.addEventListener('click', loadSystemStats);

// ── Sidebar Lightweight Health Ping (handles non-JSON /healthz & falls back to /api/stats) ──
async function pingHealth() {
    try {
        const res = await fetch(apiUrl('/healthz'), { cache: 'no-store' });
        if (res.ok) {
            const contentType = res.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
                const data = await res.json().catch(() => null);
                if (data?.configured) {
                    const allConfigured = Object.values(data.configured).every(Boolean);
                    setSidebarHealth(
                        allConfigured ? 'ok' : 'warn',
                        allConfigured ? 'Server Online' : 'Config Incomplete'
                    );
                    return;
                }
            }
            // Any HTTP 200 from /healthz (even plain-text proxy reply) means server is online
            setSidebarHealth('ok', 'Server Online');
            return;
        }
    } catch {
        // Fall through to /api/stats check
    }

    try {
        const statsRes = await fetch(apiUrl('/api/stats'), { cache: 'no-store' });
        if (statsRes.ok) {
            const stats = await statsRes.json().catch(() => null);
            if (stats?.status === 'healthy' || stats?.neo4j?.ok || stats?.pinecone?.ok) {
                setSidebarHealth('ok', 'Server Online');
            } else {
                setSidebarHealth('warn', 'Config Incomplete');
            }
            return;
        }
    } catch {
        // Both probes failed
    }

    setSidebarHealth('err', 'Server Offline');
}

pingHealth();
setInterval(pingHealth, 30000);
