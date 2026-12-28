'use strict';

/** 极简行级 diff（LCS），用于把配置改动精确展示给用户看。 */

function lineDiff(a, b, labelA = 'before', labelB = 'after') {
  const A = String(a == null ? '' : a).split(/\r?\n/);
  const B = String(b == null ? '' : b).split(/\r?\n/);
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push(' ' + A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push('-' + A[i]); i++; }
    else { out.push('+' + B[j]); j++; }
  }
  while (i < n) { out.push('-' + A[i]); i++; }
  while (j < m) { out.push('+' + B[j]); j++; }
  return out.join('\n');
}

module.exports = { lineDiff };
