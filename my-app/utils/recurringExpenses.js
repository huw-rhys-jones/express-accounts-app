import {
  ALL_TIME_FILTER_OPTION,
  filterReceiptsByDateRange,
  getCurrentFinancialQuarter,
  getFinancialYearPeriod,
  getFinancialYearStartYear,
} from "./financialPeriods";

export function formatYmdLocal(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseYmdLocal(ymd) {
  const match = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function daysInUtcMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function advanceOccurrenceDate(ymd, interval = 1, unit = "months", anchorDay = null) {
  const match = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  const step = Math.max(1, parseInt(interval, 10) || 1);

  if (unit === "days") {
    return new Date(Date.UTC(y, m - 1, d + step)).toISOString().slice(0, 10);
  }
  if (unit === "weeks") {
    return new Date(Date.UTC(y, m - 1, d + step * 7)).toISOString().slice(0, 10);
  }
  if (unit === "years") {
    const targetYear = y + step;
    const maxDay = daysInUtcMonth(targetYear, m);
    const targetDay = Math.min(anchorDay || d, maxDay);
    return `${String(targetYear).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
  }

  const zeroMonth = (m - 1) + step;
  const targetYear = y + Math.floor(zeroMonth / 12);
  const targetMonth = (zeroMonth % 12) + 1;
  const maxDay = daysInUtcMonth(targetYear, targetMonth);
  const targetDay = Math.min(anchorDay || d, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

export function buildDueDatesUpToToday(startYmd, config, todayYmd = formatYmdLocal(new Date())) {
  if (!startYmd || !config) {
    return { dueDates: [], nextDueDate: null, completed: true };
  }

  const interval = Math.max(1, parseInt(config.interval, 10) || 1);
  const unit = config.unit || "months";
  const anchorDay = parseInt(startYmd.split("-")[2], 10) || 1;
  const durationType = config.durationType || "ongoing";
  const maxOccurrences =
    durationType === "count" && Number.isFinite(Number(config.maxOccurrences)) && Number(config.maxOccurrences) > 0
      ? Math.floor(Number(config.maxOccurrences))
      : null;
  const endDate = durationType === "untilDate" && config.endDate ? String(config.endDate) : null;

  const dueDates = [];
  let cursor = startYmd;
  const effectiveCeiling = startYmd > todayYmd ? startYmd : todayYmd;

  // Always allow the selected start date as the 1st occurrence (unless already past count=0 which cannot happen),
  // and catch up any past-due occurrences strictly <= todayYmd, never pre-creating future dates > todayYmd.
  for (let guard = 0; guard < 120 && cursor && cursor <= effectiveCeiling; guard += 1) {
    if (maxOccurrences !== null && dueDates.length >= maxOccurrences) {
      break;
    }
    if (endDate && cursor > endDate) {
      break;
    }
    dueDates.push(cursor);
    cursor = advanceOccurrenceDate(cursor, interval, unit, anchorDay);
  }

  const reachedCountLimit = maxOccurrences !== null && dueDates.length >= maxOccurrences;
  const passedEndDate = Boolean(endDate && (!cursor || cursor > endDate));
  const completed = reachedCountLimit || passedEndDate;

  return {
    dueDates,
    nextDueDate: completed ? null : cursor,
    completed,
  };
}

export function formatFrequencyLabel(config) {
  if (!config) return "Off";
  const freq = String(config.frequency || "").toLowerCase();
  const interval = Math.max(1, parseInt(config.interval, 10) || 1);
  const unit = config.unit || "months";

  if (freq !== "custom" && interval === 1) {
    const map = {
      daily: "Daily",
      weekly: "Weekly",
      monthly: "Monthly",
      annually: "Annually",
    };
    if (map[freq]) return map[freq];
  }

  const singularUnit = interval === 1 ? unit.replace(/s$/, "") : unit;
  return interval === 1 ? `Every ${singularUnit}` : `Every ${interval} ${unit}`;
}

export function formatDurationLabel(config) {
  if (!config) return "";
  const durationType = config.durationType || "ongoing";
  if (durationType === "count" && Number(config.maxOccurrences) > 0) {
    const count = Math.floor(Number(config.maxOccurrences));
    return `${count} ${count === 1 ? "payment" : "payments"}`;
  }
  if (durationType === "untilDate" && config.endDate) {
    const parsed = parseYmdLocal(config.endDate);
    if (parsed) {
      const dd = String(parsed.getDate()).padStart(2, "0");
      const mm = String(parsed.getMonth() + 1).padStart(2, "0");
      const yyyy = parsed.getFullYear();
      return `Until ${dd}/${mm}/${yyyy}`;
    }
    return `Until ${config.endDate}`;
  }
  return "Ongoing";
}

export function formatRecurrenceSummary(config) {
  if (!config) return "Off";
  const freq = formatFrequencyLabel(config);
  const dur = formatDurationLabel(config);
  return dur ? `${freq} · ${dur}` : freq;
}

export function isReceiptRecurring(receipt) {
  return Boolean(
    receipt &&
      (receipt.recurringRuleId ||
        receipt.recurringParentId ||
        receipt.recurrence ||
        receipt.isRecurring),
  );
}

export function getRecurringGroupKey(receipt) {
  if (!receipt) return null;
  if (receipt.recurringRuleId) return String(receipt.recurringRuleId);
  if (receipt.recurringParentId) return String(receipt.recurringParentId);
  if (receipt.recurrence) return String(receipt.id || "");
  return null;
}

export function getDeletionScopePeriod(scopeKey, now = new Date()) {
  if (scopeKey === "current-quarter") {
    const q = getCurrentFinancialQuarter(now);
    return { key: "current-quarter", label: q.label, startDate: q.startDate, endDate: q.endDate };
  }
  if (scopeKey === "current-year") {
    const fy = getFinancialYearPeriod(getFinancialYearStartYear(now));
    return { key: "current-year", label: fy.label, startDate: fy.startDate, endDate: fy.endDate };
  }
  return {
    key: "all-time",
    label: ALL_TIME_FILTER_OPTION.label,
    startDate: null,
    endDate: null,
  };
}

export function filterMatchingRecurringReceipts(allReceipts = [], groupKey, scopeKey = "all-time", now = new Date()) {
  if (!groupKey) return [];
  const matchingSeries = allReceipts.filter((receipt) => getRecurringGroupKey(receipt) === String(groupKey));
  const period = getDeletionScopePeriod(scopeKey, now);
  if (!period.startDate || !period.endDate) return matchingSeries;
  return filterReceiptsByDateRange(matchingSeries, period.startDate, period.endDate);
}

export function buildRecurringSeriesList(recurringRules = [], allReceipts = []) {
  const receiptsByGroup = new Map();
  for (const receipt of allReceipts) {
    const key = getRecurringGroupKey(receipt);
    if (!key) continue;
    const list = receiptsByGroup.get(key) || [];
    list.push(receipt);
    receiptsByGroup.set(key, list);
  }

  const seriesList = [];
  const coveredGroupKeys = new Set();

  for (const rule of recurringRules) {
    coveredGroupKeys.add(rule.id);
    const entries = receiptsByGroup.get(rule.id) || [];
    seriesList.push({
      key: rule.id,
      ruleId: rule.id,
      legacyParentId: null,
      hasRule: true,
      isLegacy: false,
      active: rule.active !== false,
      amount: Number(rule.amount) || 0,
      category: rule.category || "Sundry items",
      label: rule.label || "",
      frequency: rule.frequency || "monthly",
      interval: Number(rule.interval) || 1,
      unit: rule.unit || "months",
      durationType: rule.durationType || "ongoing",
      maxOccurrences: rule.maxOccurrences || null,
      endDate: rule.endDate || null,
      nextDueDate: rule.nextDueDate || null,
      startDate: rule.startDate || null,
      generatedCount: Number(rule.generatedCount) || entries.length,
      entries,
    });
  }

  for (const [groupKey, entries] of receiptsByGroup.entries()) {
    if (coveredGroupKeys.has(groupKey)) continue;
    const sorted = [...entries].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
    const seed = sorted.find((r) => r.recurrence) || sorted[0] || {};
    const rec = seed.recurrence || {};
    seriesList.push({
      key: groupKey,
      ruleId: null,
      legacyParentId: seed.recurringParentId || seed.id || groupKey,
      hasRule: false,
      isLegacy: true,
      active: true,
      amount: Number(seed.amount) || 0,
      category: seed.category || "Sundry items",
      label: seed.label || "",
      frequency: rec.frequency || "monthly",
      interval: Number(rec.interval) || 1,
      unit: rec.unit || "months",
      durationType: rec.durationType || "ongoing",
      maxOccurrences: rec.maxOccurrences || null,
      endDate: rec.endDate || null,
      nextDueDate: null,
      startDate: seed.date ? formatYmdLocal(new Date(seed.date)) : null,
      generatedCount: entries.length,
      entries: sorted,
    });
  }

  return seriesList.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const nameA = String(a.label || a.category || "");
    const nameB = String(b.label || b.category || "");
    return nameA.localeCompare(nameB);
  });
}

export async function deleteRecurringRuleAndReceipts({
  db,
  doc,
  deleteDoc,
  updateDoc,
  writeBatch,
  ruleId = null,
  matchingReceipts = [],
  deleteEntries = false,
  legacyParentId = null,
}) {
  if (ruleId) {
    await deleteDoc(doc(db, "recurringExpenses", ruleId));
  } else if (!deleteEntries && legacyParentId) {
    await updateDoc(doc(db, "receipts", legacyParentId), {
      recurrence: null,
      isRecurring: false,
    }).catch(() => {});
  }

  if (deleteEntries && matchingReceipts.length > 0) {
    for (let i = 0; i < matchingReceipts.length; i += 450) {
      const batch = writeBatch(db);
      for (const item of matchingReceipts.slice(i, i + 450)) {
        if (item?.id) {
          batch.delete(doc(db, "receipts", item.id));
        }
      }
      await batch.commit();
    }
  }
}
