'use strict';

const { parseExpressionAt } = require('acorn');
const { HttpError, numericId, webUrl } = require('./contract.cjs');

// Nuxt serializes the mobile player's data as an immediately invoked function.
// Read only its data literals and literal aliases. Never evaluate the page script.
function playerInfo(html) {
  const script = /<script\b[^>]*>\s*window\.__NUXT__\s*=\s*([\s\S]*?)<\/script>/i.exec(html)?.[1];
  if (!script || script.length > 256 * 1024) throw new HttpError(502, '公开 MV 播放页未提供可识别的播放器数据');
  try {
    const call = parseExpressionAt(script, 0, { ecmaVersion: 2022 });
    const fn = call.callee;
    if (call.type !== 'CallExpression' || fn.type !== 'FunctionExpression' || fn.body.body.length !== 1 || fn.body.body[0].type !== 'ReturnStatement') throw Error();
    const aliases = new Map(fn.params.map((p, i) => [p.name, call.arguments[i]]));
    const field = (node, key) => node?.properties?.find(p => !p.computed && (p.key.name ?? p.key.value) === key)?.value;
    function value(node) {
      if (node?.type === 'Identifier') node = aliases.get(node.name);
      if (node?.type === 'Literal') return node.value;
      if (node?.type === 'ObjectExpression') return Object.fromEntries(node.properties.map(p => [p.key.name ?? p.key.value, value(p.value)]));
    }
    const page = field(fn.body.body[0].argument, 'data')?.elements?.[0];
    const info = value(field(page, 'VideoInfo'));
    if (!info) throw Error();
    return info;
  } catch { throw new HttpError(502, '公开 MV 播放页缺少视频数据或结构已变化'); }
}

const zero = value => value === 0 || value === '0';

function playerCandidate(html, recordingId, vid, expectedDuration) {
  const info = playerInfo(html);
  const pay = info.mv_pay_info;
  if (numericId(info.id) !== recordingId || numericId(pay?.vid) !== vid || String(info.source) !== '7') {
    throw new HttpError(404, '公开播放器返回的录音或 MV 与波点关联不符');
  }
  if (!zero(info.mv_is_offline) || (info.disable != null && !zero(info.disable))) throw new HttpError(403, '该 MV 当前不可在线播放');
  if (pay?.fee_type == null || pay.play == null) throw new HttpError(502, '公开播放器未确认 MV 权益');
  if (!zero(pay.fee_type) || !zero(pay.play)) throw new HttpError(403, `公开播放器未授权完整播放该 MV（权益类型 ${pay.fee_type}）`);
  const durationSeconds = Number(info.duration);
  if (info.freeTrialInfo || [1, '1', true].includes(info.isAudition) || (durationSeconds > 0 && expectedDuration - durationSeconds > 4)) {
    throw new HttpError(403, '公开播放器仅提供试听或短版 MV');
  }
  const url = webUrl(info.url);
  if (!url || !/\.mp4$/i.test(new URL(url).pathname) || !(durationSeconds > 0)) throw new HttpError(404, '公开播放器未提供有效的完整 MP4');
  return { quality: 'mp4', format: 'mp4', urls: [url], durationSeconds, offline: false };
}

module.exports = { playerCandidate };
