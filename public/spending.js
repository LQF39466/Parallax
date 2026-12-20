// Job projections include spend to date. Only their incremental part is
// forecast. Jobs with missing observations contribute known costs, never a
// fabricated zero forecast. Each currency gets its own scale.
export function jobCost(j) {
  if (!j.estimatedSamples && !j.estimated) return j.cost;
  return { [j.budgetCurrency]: j.spent };
}

export function forecastFor(j, authorized) {
  if (authorized) return { count: j.authorizedCount, total: j.authorizedProjected };
  const { queued = 0, running = 0, waiting = 0 } = j.counts;
  return { count: queued + running + waiting, total: j.projected };
}

export function spending(jobs, authorized = false) {
  const currencies = new Map();
  let unassigned = 0;
  const bucket = (code) => {
    if (!currencies.has(code))
      currencies.set(code, {
        code,
        receipts: 0,
        estimates: 0,
        future: 0,
        missing: 0,
        known: 0,
        billed: 0,
        remaining: 0,
        jobs: [],
      });
    return currencies.get(code);
  };
  for (const j of jobs) {
    const costs = Object.entries(jobCost(j));
    const { count: pending, total } = forecastFor(j, authorized);
    if (!costs.length && !j.unknown && !pending) continue;
    if (!costs.length && !j.currencyKnown) {
      unassigned++;
      continue;
    }
    if (!costs.length) costs.push([j.budgetCurrency, null]);
    for (const [code, n] of costs) {
      const b = bucket(code);
      b.jobs.push(j);
      b.remaining += pending || 0;
      if (n != null) {
        b.billed += j.pricedSamples || 0;
        b.known++;
        const estimate = j.estimated || 0;
        b.receipts += Math.max(0, n - estimate);
        b.estimates += estimate;
      }
      if (j.unknown || (pending && (total == null || code !== j.budgetCurrency || costs.length > 1)))
        b.missing++;
      else if (pending) b.future += Math.max(0, total - j.spent);
    }
  }
  if (unassigned && !currencies.size) bucket("unknown");
  for (const b of currencies.values()) b.missing += unassigned;
  return currencies;
}

// Model IDs are provider-scoped. Legacy multi-model jobs cannot be split
// reliably using overview totals, so they remain a separate row.
export function byModel(jobs, code, byCost) {
  const groups = new Map();
  for (const j of jobs) {
    if (!j.concludedAttempts) continue;
    const mixed = j.mixedUsage || j.models.length !== 1 || j.providers.length !== 1;
    const [provider, model] = mixed ? ["", "多个模型"] : [j.providers[0], j.models[0]];
    const id = JSON.stringify([provider, model]);
    const amount = jobCost(j)[code];
    if (byCost && amount == null && j.currencyKnown && j.budgetCurrency !== code) continue;
    if (!groups.has(id))
      groups.set(id, { id, provider, model, jobs: [], tokens: 0, cost: null, estimated: 0, partial: false });
    const row = groups.get(id);
    row.jobs.push(j);
    row.tokens += j.inputTokens + j.outputTokens;
    if (amount != null) {
      row.cost = (row.cost ?? 0) + amount;
      row.estimated += j.estimated || 0;
    }
    if (j.unknown) row.partial = true;
  }
  const value = byCost ? (a) => a.cost ?? -1 : (a) => a.tokens;
  return [...groups.values()].sort((a, b) => value(b) - value(a) || a.id.localeCompare(b.id));
}
