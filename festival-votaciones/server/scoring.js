'use strict';
// Lógica pura de consolidación, clasificación y desempate (RF-28, RF-31, RF-32, RF-33).
// La fórmula (promedio/suma) y el desempate están PENDIENTES de aprobación oficial,
// por eso son configurables en Ajustes.

const round2 = n => Math.round(n * 100) / 100;

/**
 * @param {Array} participants  [{id, code, display_name, song, category_id, category_name}]
 * @param {Array} evals         [{participant_id, juror_id, total, scores:{criterionId:points}}]
 * @param {Array} criteria      [{id,name,max_points}] ordenados por posición
 * @param {Object} opts         {consolidation:'promedio'|'suma', tie_break:'ninguno'|'criterios', expected:{categoryId:nJurados}}
 */
function consolidate(participants, evals, criteria, opts) {
  const byPart = new Map();
  for (const e of evals) {
    if (!byPart.has(e.participant_id)) byPart.set(e.participant_id, []);
    byPart.get(e.participant_id).push(e);
  }
  const rows = participants.map(p => {
    const list = byPart.get(p.id) || [];
    const n = list.length;
    const sum = list.reduce((a, e) => a + e.total, 0);
    const final = n === 0 ? null : round2(opts.consolidation === 'suma' ? sum : sum / n);
    const crit = {};
    for (const c of criteria) {
      const vals = list.map(e => e.scores[c.id]).filter(v => v != null);
      crit[c.id] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    }
    const expected = (opts.expected && opts.expected[p.category_id]) || 0;
    return { ...p, evaluations: n, expected, complete: expected > 0 ? n >= expected : n > 0, final, criteria: crit };
  });

  // Clasificación por categoría
  const groups = new Map();
  for (const r of rows) {
    const k = r.category_id == null ? 0 : r.category_id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const cmp = (a, b) => {
    if (a.final == null && b.final == null) return a.code.localeCompare(b.code);
    if (a.final == null) return 1;
    if (b.final == null) return -1;
    if (b.final !== a.final) return b.final - a.final;
    if (opts.tie_break === 'criterios') {
      for (const c of criteria) {
        const x = a.criteria[c.id] ?? -1, y = b.criteria[c.id] ?? -1;
        if (Math.abs(x - y) > 1e-9) return y - x;
      }
    }
    return a.code.localeCompare(b.code);
  };
  const sameRank = (a, b) => {
    if (a.final !== b.final) return false;
    if (opts.tie_break === 'criterios') {
      return criteria.every(c => Math.abs((a.criteria[c.id] ?? -1) - (b.criteria[c.id] ?? -1)) <= 1e-9);
    }
    return true;
  };
  for (const list of groups.values()) {
    list.sort(cmp);
    let rank = 0;
    list.forEach((r, i) => {
      if (r.final == null) { r.rank = null; r.tied = false; return; }
      if (i === 0 || !sameRank(list[i - 1], r) || list[i - 1].final == null) rank = i + 1;
      r.rank = rank;
    });
    for (const r of list) r.tied = r.rank != null && list.filter(o => o.rank === r.rank).length > 1;
  }
  return rows;
}

// Valida y calcula una evaluación contra la rúbrica. Lanza Error con mensaje claro.
function scoreEvaluation(criteria, input) {
  const scores = {};
  let total = 0, totalMax = 0;
  const weighted = criteria.length > 0 && criteria.every(c => c.weight != null);
  if (weighted && Math.abs(criteria.reduce((a,c)=>a+Number(c.weight),0)-100)>1e-8) throw new Error('La ponderación debe sumar 100%.');
  for (const c of criteria) {
    const raw = input ? input[c.id] : undefined;
    if (raw === undefined || raw === null || raw === '') throw new Error(`Falta el puntaje de «${c.name}».`);
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`El puntaje de «${c.name}» no es un número válido.`);
    const min = weighted ? 1 : 0;
    if (v < min || v > c.max_points) throw new Error(`El puntaje de «${c.name}» debe estar entre ${min} y ${c.max_points}.`);
    if (Math.round(v * 2) / 2 !== v) throw new Error(`El puntaje de «${c.name}» solo admite enteros o medios puntos (ej. 7 o 7.5).`);
    scores[c.id] = v; total += weighted ? v * c.weight / 100 : v; totalMax += weighted ? c.weight / 10 : c.max_points;
  }
  return { scores, total: round2(total), totalMax: round2(totalMax) };
}

module.exports = { consolidate, scoreEvaluation, round2 };
