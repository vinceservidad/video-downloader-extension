// In-memory text patches, applied to the real sources only inside the checkers
// (never written to disk).
//   mut-*  : deliberate bugs ("mutants") used by run-mutants.cjs to prove that a
//            checker is able to see the class of bug it claims to rule out
// Each entry: { bg: [...], off: [...], popup: [...] } of [anchor, replacement]
// (the anchor must occur exactly once in the file).
const P = (module.exports.PATCHES = {});

// (The earlier fix-* proposals - dup-done, late-progress, ui-saveas, ffmpeg-load-leak, popup
// poll/pct/sticky - are now real changes in the sources, so they were removed here.)

// ------------------------------------------------------------------ mutants
P['mut-terminal-not-sticky'] = { expect: 'terminal-sticky|status-forward-only', equivalent: 'canTransition guard in patch() is defence in depth: every caller already checks isTerminal()/rank before patch(); no violation within depth 9 (the old mutant on the pre-fix guard behaved the same)', bg: [['  if (fields.status !== undefined && !canTransition(job, fields.status, opts)) return false;\n', '']] };
P['mut-blob-leak'] = { expect: 'blob-revoked-when-not-delivered', args: ['--jobs=2'], bg: [['    revokeBlob(job.blobUrl);\n    job.blobUrl = null;', '    job.blobUrl = null;']] };
P['mut-rules-leak'] = { expect: 'terminal-no-ruleIds|ruleIds-released', bg: [['    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: job.ruleIds }).catch(() => {});\n    job.ruleIds = [];', '    job.ruleIds = [];']] };
P['mut-uihold-leak'] = { expect: 'terminal-no-uiHold|uiOptions-matches-holds', bg: [['  if (job.uiHold || job.uiShow) {\n    job.uiHold = false;\n    job.uiShow = false;\n    syncDownloadUi();\n  }\n', '']] };
P['mut-cancel-during-download-call'] = { expect: 'no-untracked-download', bg: [['    chrome.downloads.cancel(id).catch(() => {});\n    return;', '    return;']] };
P['mut-done-after-terminal'] = { expect: 'no-untracked-download|blob-revoked-when-not-delivered|one-download-per-job', bg: [['  if (!job || isTerminal(job)) {\n    if (msg.blobUrl) revokeBlob(msg.blobUrl);\n    return;\n  }\n  // Duplicate delivery', '  if (!job) return;\n  // Duplicate delivery']] };
P['mut-no-reconcile-reap'] = { expect: 'stuck-job-liveness', bg: [['      if (known && !known.has(j.id) && idle() > 60_000) {', '      if (false) {']] };
P['mut-offscreen-concurrent'] = { expect: 'O1-at-most-one-active-assemble', off: [['  if (active || !queue.length) return;', '  if (!queue.length) return;']] };
P['mut-offscreen-no-idempotent'] = { args: ['--dup'], expect: 'O2-queue-no-duplicates|O3-one-done-per-assemble', off: [['  if (!id || active?.id === id || queue.some((j) => j.id === id)) return; // idempotent', '  if (!id) return;']] };
P['mut-queued-cancel-silent'] = { expect: 'O7-each-job-gets-exactly-one-done', off: [['    postDone({ type: "offscreen:done", jobId: id, ok: false, canceled: true, error: "Canceled" });\n    return;', '    return;']] };
P['mut-pump-stall'] = { expect: 'O4-pump-never-stalls|O6-drains-to-idle', off: [['    active = null;\n    pump();', '    active = null;']] };
P['mut-ffmpeg-no-reset-guard'] = { expect: 'F4-no-leaked-worker|F5-at-most-one-live-worker|F6-resolved-load-yields-live-worker|F1|F2', off: [['    if (ffHost.token !== token) {\n      // resetFFmpeg() ran while we were loading: don\'t leave this worker behind.\n      try {\n        ff.terminate();\n      } catch {}\n      throw new Error("ffmpeg was reset while loading");\n    }\n', '']] };
P['mut-ffmpeg-reset-no-terminate'] = { expect: 'F4-no-leaked-worker|F5-at-most-one-live-worker', off: [['  try {\n    ff?.terminate();\n  } catch {}\n}\n\nfunction ffmpegTail', '}\n\nfunction ffmpegTail']] };
P['mut-spa-nav-no-stale'] = { expect: 'D6-spa-nav-stales-old-top-frame-items', bg: [['        else it.stale = true;', '        else {}']] };
P['mut-commit-keeps-old-items'] = { expect: 'D9-commit-drops-old-page-items', bg: [['      if (!fromNewPage) map.delete(u);', '']] };
P['mut-record-never-refreshes'] = { expect: 'D15-resighting-refreshes-item', bg: [['      existing.stale = false;\n', '']] };
P['mut-popup-details-sticky'] = { expect: 'P1', popup: [['    details.hidden = !v.detail;', '    if (v.detail) details.hidden = false;']] };
P['mut-popup-no-clear-interval'] = { expect: 'P4', popup: [['    show();\n    clearInterval(pollTimer);\n    pollTimer = null;\n', '    show();\n']] };
