import { reportDigest } from '../../src/supervisor/verification-evidence.mjs';
import { runIdentity } from '../../src/supervisor/token-usage.mjs';

export function actualModels(op) {
  const receipt = op.outcome?.receipt;
  const models = (receipt?.models ?? []).map(entry => runIdentity({ ...op, routing: null, outcome: { receipt: { model: entry.model } } }).model).filter(Boolean);
  if (models.length) return [...new Set(models)].sort().join(' + ');
  const { model } = runIdentity(op);
  return model && (receipt?.model === model || op.routing?.launch?.model === model) ? model : null;
}

function matches(candidate, review, type) {
  if (!candidate || review.publication_rewrite) return false;
  if ([candidate, review].some(op => op.state !== 'finished' || op.outcome?.class !== 'result' ||
      !op.session_id || op.session_id !== op.outcome.receipt?.sessionId)) return false;
  const result = candidate.outcome.value, checked = review.outcome.value;
  const head = result?.headSha ?? (type === 'report' ? candidate.base_sha : null);
  return result?.result === 'resolved' && typeof result.report === 'string' && result.report.trim() &&
    candidate.session_id !== review.session_id && head && head === review.target_sha && head === checked?.targetSha &&
    ['accepted', 'rejected'].includes(checked.verdict) && checked.reportDigest === review.report_digest &&
    reportDigest(result.report) === checked.reportDigest;
}

function reviewProfile(op) {
  const required = op.packet?.acceptance?.length, criteria = op.outcome.value.criteria;
  if (!required || !Array.isArray(criteria)) return 'V0';
  const seen = new Set();
  let supported = 0;
  for (const item of criteria) {
    const n = item?.criterion;
    if (!Number.isInteger(n) || n < 1 || n > required || seen.has(n)) return 'V0';
    seen.add(n);
    if (['pass', 'fail'].includes(item.result) && item.check && typeof item.evidence === 'string' && item.evidence.trim()) supported++;
  }
  return supported === required ? 'V2' : supported ? 'V1' : 'V0';
}

// The assessment key has no author data. Attribute only after the verdict has been selected.
export function campaignRunRows(ops, type, rubric, audits) {
  const evidence = new Map();
  let candidate, reviews;
  for (const op of ops) {
    const observation = { role: op.kind, profile: 'X' };
    evidence.set(op.id, observation);
    if (op.kind === 'implement') {
      if (candidate && evidence.get(candidate.id).profile === 'I1') observation.role = 'repair';
      candidate = op;
      reviews = 0;
    } else if (op.kind === 'verify' && matches(candidate, op, type)) {
      reviews++;
      evidence.get(candidate.id).profile = reviews === 1 ? (op.outcome.value.verdict === 'accepted' ? 'I2' : 'I1') : 'X';
      observation.profile = reviewProfile(op);
      observation.candidate = candidate.seq;
    }
  }
  return ops.map(op => {
    const { role, profile, candidate } = evidence.get(op.id);
    const value = op.outcome?.value;
    const audited = (audits.get(op.id) ?? []).filter(item => value && reportDigest(JSON.stringify(value)) === item.artifact);
    return { seq: op.seq, role, model: actualModels(op), candidate, profile, score: rubric[profile] ?? null,
      result: op.outcome?.class === 'result' ? value?.verdict ?? value?.result : op.outcome?.class ?? op.state, audited };
  });
}
