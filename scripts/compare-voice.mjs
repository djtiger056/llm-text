import { readFile } from 'node:fs/promises';

// Supply only matched fixtures. Each manifest row names one attempt per lane.
const manifestPath = process.argv[2];
if (!manifestPath) {
  console.error('Usage: node scripts/compare-voice.mjs <manifest.json>');
  process.exit(1);
}
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (!Array.isArray(manifest) || !manifest.length) throw new Error('Manifest must be a non-empty array of matched attempts');

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}
const stats = values => ({ n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) });
const metrics = (rows, key) => stats(rows.map(row => row[key]).filter(Number.isFinite));
const json = async file => file == null ? null : JSON.parse(await readFile(file, 'utf8'));
const details = [];
for (const { fixture, legacy, pipecat } of manifest) {
  if (!fixture || !['streaming', 'batch'].includes(legacy?.asrMode) || !pipecat) {
    throw new Error('Each row must specify fixture, legacy.asrMode (streaming/batch) and pipecat');
  }
  const oldLog = await json(legacy.log);
  const newLog = await json(pipecat.log);
  if (newLog && newLog.config?.asrMode !== 'streaming') throw new Error(`Fixture ${fixture} needs a live Pipecat turn`);
  const events = await json(pipecat.events);
  const detected = events?.find(event => event.type === 'browser.audio.detected' && event.turnId === newLog?.turnId);
  const oldErrors = oldLog?.errors?.length || 0;
  details.push({ fixture, legacy: {
    mode: legacy.asrMode, status: oldLog && oldLog.ok !== false && !oldErrors ? 'ok' : 'failed',
    llmTtftMs: oldLog?.metrics?.llmTtftMs, legacyEstimatedEndToAudioMs: oldLog?.browser?.stopToAudioMs,
    segmentationError: legacy.segmentationError, notes: legacy.notes,
  }, pipecat: {
    mode: 'streaming', status: newLog?.status ?? 'failed', llmTtftMs: newLog?.metrics?.llmTtftMs,
    vadDecisionToPcmMs: newLog?.metrics?.speechEndToPcmMs, browserMarkerToSignalMs: detected?.data?.markerToSignalMs,
    segmentationError: pipecat.segmentationError, notes: pipecat.notes,
  } });
}
function summary(rows) {
  const rated = rows.filter(row => typeof row.segmentationError === 'boolean');
  const ignored = rows.filter(row => row.status === 'ignored').length;
  const failed = rows.filter(row => !['ok', 'interrupted', 'ignored'].includes(row.status)).length;
  const attempted = rows.length - ignored;
  return { attempts: rows.length, ignored, failed, failureRate: attempted ? failed / attempted : null,
    segmentationErrorRate: rated.length ? rated.filter(row => row.segmentationError).length / rated.length : null,
    llmTtftMs: metrics(rows, 'llmTtftMs') };
}
const old = details.map(detail => detail.legacy);
const current = details.map(detail => detail.pipecat);
const legacyGroups = Object.fromEntries(['streaming', 'batch'].flatMap(mode => {
  const rows = old.filter(row => row.mode === mode);
  return rows.length ? [[mode, { ...summary(rows), estimatedEndToAudioMs: metrics(rows, 'legacyEstimatedEndToAudioMs') }]] : [];
}));
console.log(JSON.stringify({ legacy: legacyGroups, pipecat: {
  ...summary(current), vadDecisionToPcmMs: metrics(current, 'vadDecisionToPcmMs'),
  browserMarkerToSignalMs: metrics(current, 'browserMarkerToSignalMs'),
}, details }, null, 2));
