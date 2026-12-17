import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { pathToFileURL } from "node:url";

// This file is installed as-is in Sandbox. The manifest and artifact paths are
// assigned by the application after it authorizes the selected artifact IDs.
export const analysisRuntimeLimits = { artifactBytes: 1024 * 1024, reportBytes: 8192, reportRows: 20 };
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const isEligibleReturn = row => row.status === "completed" && row.decision === "approved";
const compareId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function analysisDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The API interprets date-only lower bounds at UTC start of day and upper
// bounds at UTC end of day. Retain sub-millisecond precision on ISO values.
export function analysisBound(value, upper) {
  if (value.length === 10) value += upper ? "T23:59:59.999Z" : "T00:00:00Z";
  const remainder = value.match(/\.(\d+)/)?.[1].slice(3).replace(/0+$/, "") ?? "";
  return `${Date.parse(value)}:${remainder}`;
}

function sameWindow(a, b) {
  return analysisBound(a.from, false) === analysisBound(b.from, false) &&
    analysisBound(a.to, true) === analysisBound(b.to, true);
}

/**
 * @template Row
 * @param {readonly Row[]} rows
 * @param {(row: Row) => string} identity
 * @param {(row: Row) => string} fingerprint
 * @returns {Map<string, Row[]>}
 */
function groupRecords(rows, identity, fingerprint = JSON.stringify) {
  const grouped = new Map();
  const fingerprints = new Map();
  for (const row of rows) {
    const id = identity(row);
    const key = fingerprint(row);
    if (!grouped.has(id)) {
      grouped.set(id, []);
      fingerprints.set(id, new Set());
    }
    if (!fingerprints.get(id).has(key)) {
      grouped.get(id).push(row);
      fingerprints.get(id).add(key);
    }
  }
  return grouped;
}

/** @param {{ items: readonly {productId: string, quantity: number}[] }} row */
function returnFingerprint(row) {
  const items = [...row.items].sort((a, b) => compareId(a.productId, b.productId) || a.quantity - b.quantity);
  return JSON.stringify({ ...row, items });
}

/**
 * @template {{ id: string, items: readonly {productId: string, quantity: number}[] }} Row
 * @param {readonly Row[]} rows
 */
export function groupAnalysisReturns(rows) {
  return groupRecords(rows, row => row.id, returnFingerprint);
}

/**
 * @template {{ productId: string }} Row
 * @param {readonly Row[]} rows
 */
export function groupAnalysisProducts(rows) {
  return groupRecords(rows, row => row.productId);
}
export const consistentStock = row => row.inStock === (row.stock > 0) &&
  row.lowStock === (row.stock > 0 && row.stock <= 5);

function returnRate(returns, sales) {
  const salesByProduct = groupAnalysisProducts(sales.rows);
  const returnedByProduct = new Map();
  const conflicting = new Set();

  for (const records of groupAnalysisReturns(returns.rows).values()) {
    if (records.length > 1) {
      for (const row of records) for (const item of row.items) conflicting.add(item.productId);
    } else if (isEligibleReturn(records[0])) {
      for (const { productId, quantity } of records[0].items) {
        returnedByProduct.set(productId, (returnedByProduct.get(productId) ?? BigInt(0)) + BigInt(quantity));
      }
    }
  }

  const available = !returns.coverage.reasons.includes("returns_selection_excludes_eligible");
  const windowsMatch = sameWindow(returns.responseWindow, sales.responseWindow);
  const outcome = !windowsMatch ? "window_mismatch" : available ? "calculated" : "returns_unavailable";
  const selection = { status: "completed", decision: "approved", timestamp: "createdAt" };
  const scope = { outcome, selection, measure: "Return units per unit sold in the reporting window" };
  const reasons = [];
  if (!windowsMatch) reasons.push("actual_windows_differ");
  const ranked = [];
  const exceptions = [];
  const productIds = new Set([...salesByProduct.keys(), ...returnedByProduct.keys(), ...conflicting]);

  for (const productId of productIds) {
    const salesRows = salesByProduct.get(productId) ?? [];
    const sale = salesRows.length === 1 ? salesRows[0] : null;
    const units = returnedByProduct.get(productId) ?? BigInt(0);
    const overflow = units > maxSafe;
    if (overflow && !reasons.includes("return_units_out_of_range")) reasons.push("return_units_out_of_range");
    const returnsComplete = returns.coverage.state === "complete";
    const returnedUnits = available && !conflicting.has(productId) && !overflow && (units > 0 || returnsComplete)
      ? Number(units)
      : null;
    const row = {
      productId,
      productName: sale?.productName ?? null,
      salesCurrency: sale?.currency ?? null,
      returnedUnits,
      soldUnits: sale?.unitsSold ?? null,
      percent: null,
    };
    let status;
    if (conflicting.has(productId)) status = "conflicting_returns";
    else if (overflow) status = "return_units_out_of_range";
    else if (salesRows.length > 1) status = "conflicting_sales";
    else if (!sale) status = "sales_unavailable";
    else if (sale.unitsSold === 0) status = "zero_sales";
    else if (!windowsMatch) status = "window_mismatch";
    else if (!available) status = "returns_unavailable";
    else if (returnedUnits === null) status = "none_observed";
    else {
      const denominator = BigInt(sale.unitsSold);
      const hundredths = (units * BigInt(20_000) + denominator) / (BigInt(2) * denominator);
      ranked.push({ ...row, status: "ranked", percent: Number(hundredths) / 100 });
      continue;
    }
    exceptions.push({ ...row, status });
  }

  ranked.sort((a, b) => {
    const left = BigInt(a.returnedUnits) * BigInt(b.soldUnits);
    const right = BigInt(b.returnedUnits) * BigInt(a.soldUnits);
    return left > right ? -1 : left < right ? 1 : compareId(a.productId, b.productId);
  });
  if (exceptions.some(row => row.status === "sales_unavailable")) reasons.push("sales_missing_products");
  exceptions.sort((a, b) => compareId(a.productId, b.productId));
  return { rows: [...ranked, ...exceptions], scope, reasons };
}

function topSellers(sales, inventory, topN) {
  const inventoryByProduct = groupAnalysisProducts(inventory.rows);
  const { productIds, lowStock, inStock } = inventory.requestedFilters;
  const sold = [...groupAnalysisProducts(sales.rows).values()]
    .filter(rows => rows.length === 1)
    .map(rows => rows[0])
    .sort((a, b) => b.unitsSold - a.unitsSold || compareId(a.productId, b.productId));

  const rows = sold.slice(0, topN).map((sale, index) => {
    const observations = inventoryByProduct.get(sale.productId);
    const stock = observations?.length === 1 && consistentStock(observations[0]) ? observations[0] : null;
    let status;
    if (stock) status = stock.stock === 0 ? "out_of_stock" : stock.lowStock ? "low_stock" : "in_stock";
    else if (observations) status = "conflicting_inventory";
    else if (lowStock !== undefined || inStock !== undefined || (productIds && !productIds.includes(sale.productId))) {
      status = "outside_inventory_filter";
    } else status = "inventory_unavailable";
    return {
      productId: sale.productId,
      productName: sale.productName ?? stock?.productName ?? null,
      rank: index + 1,
      soldUnits: sale.unitsSold,
      status,
      stock: stock?.stock ?? null,
      lowStock: stock?.lowStock ?? null,
      inStock: stock?.inStock ?? null,
      updatedAt: stock?.updatedAt ?? null,
    };
  });

  // Present findings first, while keeping each product's original sales rank.
  const priority = ["low_stock", "out_of_stock", "conflicting_inventory",
    "outside_inventory_filter", "inventory_unavailable", "in_stock"];
  rows.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status) || a.rank - b.rank);
  const missing = rows.some(row => row.status === "inventory_unavailable" || row.status === "outside_inventory_filter");
  return { rows, scope: {}, reasons: missing ? ["inventory_missing_products"] : [] };
}

export function analysisSourceKinds(kind) {
  if (kind === "return-rate") return ["returns", "sales"];
  if (kind === "low-stock-top-sellers") return ["sales", "inventory"];
  throw new Error("Unsupported analysis report.");
}

export function runAdminAnalysisReport(request, entries) {
  const kinds = analysisSourceKinds(request.kind);
  if (entries.length !== kinds.length || !kinds.every(kind => entries.some(entry => entry.artifact.sourceKind === kind))) {
    throw new Error("Select one artifact of each required source kind.");
  }
  const ordered = kinds.map(kind => entries.find(entry => entry.artifact.sourceKind === kind));
  const artifacts = ordered.map(entry => entry.artifact);
  if (artifacts.some(artifact => artifact.schemaVersion !== 1 ||
    artifact.conversationId !== artifacts[0].conversationId || artifact.runId !== artifacts[0].runId)) {
    throw new Error("Analysis artifacts must belong to the same conversation and run.");
  }

  const isRate = request.kind === "return-rate";
  if (!isRate && (!Number.isSafeInteger(request.topN) || request.topN < 1 || request.topN > analysisRuntimeLimits.reportRows)) {
    throw new Error("Invalid top seller count.");
  }
  const calculation = isRate
    ? returnRate(artifacts[0], artifacts[1])
    : topSellers(artifacts[0], artifacts[1], request.topN);
  const sources = ordered.map(({ artifact, digest }) => {
    const { shownCount, ...coverage } = artifact.coverage;
    return {
      sourceKind: artifact.sourceKind, artifactId: artifact.artifactId, digest,
      fetchedAt: artifact.fetchedAt, responseWindow: artifact.responseWindow, coverage,
    };
  });
  const counts = {};
  for (const { status } of calculation.rows) counts[status] = (counts[status] ?? 0) + 1;
  const state = calculation.reasons.length || sources.some(source => source.coverage.state === "partial")
    ? "partial"
    : sources.some(source => source.coverage.state === "unknown") ? "unknown" : "complete";
  const report = {
    schemaVersion: 1,
    request,
    helperVersion: `${request.kind}@1`,
    sources,
    coverage: { state, reasons: [...new Set([...sources.flatMap(source => source.coverage.reasons), ...calculation.reasons])] },
    sourceCurrency: artifacts[isRate ? 1 : 0].sourceCurrency,
    ...calculation.scope,
    counts,
    totalRowCount: calculation.rows.length,
    rows: [],
  };
  if (Buffer.byteLength(JSON.stringify(report)) > analysisRuntimeLimits.reportBytes) {
    throw new Error("Analysis report metadata exceeds the byte limit.");
  }
  for (const row of calculation.rows.slice(0, analysisRuntimeLimits.reportRows)) {
    report.rows.push(row);
    if (Buffer.byteLength(JSON.stringify(report)) > analysisRuntimeLimits.reportBytes) {
      report.rows.pop();
      break;
    }
  }
  return report;
}

function readBounded(path, cap) {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(cap + 1);
    let length = 0;
    while (length <= cap) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) return bytes.subarray(0, length);
      length += read;
    }
    throw new Error("Analysis input exceeds the byte limit.");
  } finally {
    closeSync(fd);
  }
}

export function runAdminAnalysisManifest(manifest, readArtifact) {
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.artifacts) || manifest.artifacts.length !== 2) {
    throw new Error("Invalid analysis manifest.");
  }
  const request = manifest.request.kind === "return-rate" ? { kind: "return-rate" }
    : { kind: manifest.request.kind, topN: manifest.request.topN ?? 5 };
  const entries = manifest.artifacts.map(source => {
    const bytes = readArtifact(source.path);
    if (bytes.length > analysisRuntimeLimits.artifactBytes) throw new Error("Analysis artifact exceeds the byte limit.");
    const digest = analysisDigest(bytes);
    if (digest !== source.digest) throw new Error("Analysis artifact digest mismatch.");
    const artifact = JSON.parse(bytes.toString("utf8"));
    if (artifact.artifactId !== source.artifactId || artifact.sourceKind !== source.sourceKind) {
      throw new Error("Analysis artifact identity mismatch.");
    }
    return { artifact, digest };
  });
  return runAdminAnalysisReport(request, entries);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const manifest = JSON.parse(readBounded(process.argv[2], 16 * 1024).toString("utf8"));
    const report = runAdminAnalysisManifest(manifest, path => readBounded(path, analysisRuntimeLimits.artifactBytes));
    process.stdout.write(JSON.stringify(report));
  } catch {
    process.stderr.write("The analysis helper could not validate or process its inputs.\n");
    process.exitCode = 1;
  }
}
