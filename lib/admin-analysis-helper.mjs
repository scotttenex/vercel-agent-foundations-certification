import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { pathToFileURL } from "node:url";

// This file is installed as-is in Sandbox. The manifest and artifact paths are
// assigned by the application after it authorizes the selected artifact IDs.
export const analysisRuntimeLimits = { artifactBytes: 1024 * 1024, reportBytes: 8192, reportRows: 20, inventoryPages: 50, inventoryRows: 10_000 };
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const isEligibleReturn = row => row.status === "completed" && row.decision === "approved";
const compareId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function analysisDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const timestampPattern = /^(\d{4})-(\d{2})-(\d{2})(?:T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

/** @param {unknown} value @param {boolean} [upper] */
export function analysisBound(value, upper) {
  if (typeof value !== "string") return null;
  const match = timestampPattern.exec(value);
  if (!match) return null;
  const [, year, month, day, time, fraction, offset] = match;
  const y = Number(year);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!days[Number(month) - 1] || Number(day) < 1 || Number(day) > days[Number(month) - 1]) return null;
  // Parse a validated whole second and compare its normalized fraction separately.
  const milliseconds = Date.parse(`${year}-${month}-${day}T${time ?? (upper ? "23:59:59" : "00:00:00")}${offset ?? "Z"}`);
  return { milliseconds, fraction: (fraction ?? (!time && upper ? "999" : "")).replace(/0+$/, "") };
}

/** @param {{milliseconds: number, fraction: string}} a @param {typeof a} b */
export function compareAnalysisInstants(a, b) {
  // Fractions without trailing zeros sort lexicographically, including a prefix.
  return a.milliseconds - b.milliseconds || compareId(a.fraction, b.fraction);
}

/** @param {{from?: unknown, to?: unknown} | null | undefined} window */
export function analysisWindow(window) {
  const from = analysisBound(window?.from);
  const to = analysisBound(window?.to, true);
  return from && to && compareAnalysisInstants(from, to) <= 0 ? { from, to } : null;
}

/** @param {{status: string, decision: string | null, createdAt: string}} row
 * @param {NonNullable<ReturnType<typeof analysisWindow>>} window */
export function eligibleReturnTimestampIssue(row, window) {
  if (!isEligibleReturn(row)) return null;
  // Date-only values are valid bounds, but cannot establish a row's instant.
  const created = typeof row.createdAt === "string" && row.createdAt.length > 10 ? analysisBound(row.createdAt) : null;
  if (!created) return "return_timestamp_invalid";
  if (compareAnalysisInstants(created, window.from) < 0 || compareAnalysisInstants(created, window.to) > 0) {
    return "return_timestamp_outside_window";
  }
  return null;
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

function returnRate(returns, sales, returnsWindow, salesWindow) {
  const salesByProduct = groupAnalysisProducts(sales.rows);
  const returnedByProduct = new Map();
  const conflicting = new Set();
  const invalidTimestamps = new Set();
  const timestampReasons = new Set();

  for (const records of groupAnalysisReturns(returns.rows).values()) {
    for (const row of records) {
      const issue = eligibleReturnTimestampIssue(row, returnsWindow);
      if (issue) timestampReasons.add(issue);
      const eligible = !issue && records.length === 1 && isEligibleReturn(row);
      for (const { productId, quantity } of row.items) {
        if (issue) invalidTimestamps.add(productId);
        if (records.length > 1) conflicting.add(productId);
        if (eligible) returnedByProduct.set(productId, (returnedByProduct.get(productId) ?? BigInt(0)) + BigInt(quantity));
      }
    }
  }

  const available = !returns.coverage.reasons.includes("returns_selection_excludes_eligible");
  // Timestamp failures affect the products named by those rows. Other coverage
  // gaps can make a zero unreliable for every product.
  const supportsZero = returns.coverage.state === "complete" || (returns.coverage.state === "partial" && timestampReasons.size > 0 &&
    returns.coverage.reasons.every(reason => reason === "refund_currency_not_supplied" || timestampReasons.has(reason)));
  const windowsMatch = compareAnalysisInstants(returnsWindow.from, salesWindow.from) === 0 &&
    compareAnalysisInstants(returnsWindow.to, salesWindow.to) === 0;
  const outcome = !windowsMatch ? "window_mismatch" : available ? "calculated" : "returns_unavailable";
  const selection = { status: "completed", decision: "approved", timestamp: "createdAt" };
  const scope = { outcome, selection, measure: "Return units per unit sold in the reporting window" };
  const reasons = [...timestampReasons];
  if (!windowsMatch) reasons.push("actual_windows_differ");
  const ranked = [];
  const exceptions = [];
  const productIds = new Set([...salesByProduct.keys(), ...returnedByProduct.keys(), ...conflicting, ...invalidTimestamps]);

  for (const productId of productIds) {
    const salesRows = salesByProduct.get(productId) ?? [];
    const sale = salesRows.length === 1 ? salesRows[0] : null;
    const units = returnedByProduct.get(productId) ?? BigInt(0);
    const overflow = units > maxSafe;
    if (overflow && !reasons.includes("return_units_out_of_range")) reasons.push("return_units_out_of_range");
    const returnedUnits = available && !conflicting.has(productId) && !invalidTimestamps.has(productId) && !overflow && (units > 0 || supportsZero)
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
    if (invalidTimestamps.has(productId)) status = "returns_unavailable";
    else if (conflicting.has(productId)) status = "conflicting_returns";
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

function validInventoryPrefix(inventory) {
  const { pages, validatedPrefix } = inventory.sourceMetadata ?? {};
  const { page = 1, limit = 50 } = inventory.requestedFilters;
  if (!Array.isArray(pages) || !pages.length || pages.length > analysisRuntimeLimits.inventoryPages ||
    !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return false;
  let fetchedCount = 0;
  let previous;
  // The stored rows are flattened and may have been deduplicated. Reconcile the
  // original row count with the retained pagination metadata on every run.
  for (const [index, current] of pages.entries()) {
    if (!current || current.page !== page + index || current.limit !== limit ||
      !Number.isSafeInteger(current.total) || current.total < 0 ||
      (current.totalPages !== Math.ceil(current.total / limit) && !(current.total === 0 && current.totalPages === 1)) ||
      current.hasNextPage !== (current.page < current.totalPages) || current.hasPreviousPage !== (current.page > 1) ||
      (previous && (!previous.hasNextPage || previous.total !== current.total || previous.totalPages !== current.totalPages))) return false;
    fetchedCount += Math.max(0, Math.min(limit, current.total - (current.page - 1) * limit));
    previous = current;
  }
  return fetchedCount === inventory.coverage.fetchedCount && fetchedCount <= analysisRuntimeLimits.inventoryRows && inventory.rows.length <= fetchedCount &&
    (validatedPrefix === true || !inventory.coverage.reasons.includes("inventory_pagination_inconsistent"));
}

function topSellers(sales, inventory, topN) {
  const groups = [...groupAnalysisProducts(sales.rows).values()];
  const inventoryValid = validInventoryPrefix(inventory);
  const reasons = inventoryValid ? [] : ["inventory_pagination_inconsistent"];
  if (groups.some(rows => rows.length > 1)) {
    return { rows: [], scope: {}, reasons: [...reasons, "conflicting_sales", "sales_ranking_unavailable"] };
  }
  const inventoryByProduct = groupAnalysisProducts(inventoryValid ? inventory.rows : []);
  const { productIds, lowStock, inStock } = inventory.requestedFilters;
  const sold = groups
    .map(rows => rows[0])
    .sort((a, b) => b.unitsSold - a.unitsSold || compareId(a.productId, b.productId));

  const rows = sold.slice(0, topN).map((sale, index) => {
    const observations = inventoryByProduct.get(sale.productId);
    const stock = observations?.length === 1 && consistentStock(observations[0]) ? observations[0] : null;
    let status;
    if (!inventoryValid) status = "inventory_unavailable";
    else if (stock) status = stock.stock === 0 ? "out_of_stock" : stock.lowStock ? "low_stock" : "in_stock";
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
  if (inventoryValid && rows.some(row => row.status === "inventory_unavailable" || row.status === "outside_inventory_filter")) {
    reasons.push("inventory_missing_products");
  }
  return { rows, scope: {}, reasons };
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
  const windows = artifacts.map(artifact => {
    if (artifact.sourceKind === "inventory") return null;
    const window = analysisWindow(artifact.responseWindow);
    if (!window) throw new Error("Invalid analysis reporting window.");
    return window;
  });
  const calculation = isRate
    ? returnRate(artifacts[0], artifacts[1], windows[0], windows[1])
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
    helperVersion: `${request.kind}@2`,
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
