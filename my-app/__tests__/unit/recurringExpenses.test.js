import {
  advanceOccurrenceDate,
  buildDueDatesUpToToday,
  buildRecurringSeriesList,
  filterMatchingRecurringReceipts,
  formatRecurrenceSummary,
  getRecurringGroupKey,
  isReceiptRecurring,
} from "../../utils/recurringExpenses";

describe("recurringExpenses helpers", () => {
  describe("advanceOccurrenceDate", () => {
    it("advances daily, weekly, and yearly schedules accurately", () => {
      expect(advanceOccurrenceDate("2026-12-14", 1, "days")).toBe("2026-12-15");
      expect(advanceOccurrenceDate("2026-12-14", 2, "weeks")).toBe("2026-12-28");
      expect(advanceOccurrenceDate("2024-02-29", 1, "years", 29)).toBe("2025-02-28");
    });

    it("clamps month-end dates and restores the anchor day when possible", () => {
      const feb = advanceOccurrenceDate("2026-01-31", 1, "months", 31);
      expect(feb).toBe("2026-02-28");
      const mar = advanceOccurrenceDate(feb, 1, "months", 31);
      expect(mar).toBe("2026-03-31");
    });
  });

  describe("buildDueDatesUpToToday", () => {
    it("only logs today's occurrence when starting today and sets future nextDueDate", () => {
      const res = buildDueDatesUpToToday(
        "2026-12-14",
        { frequency: "monthly", interval: 1, unit: "months", durationType: "ongoing" },
        "2026-12-14",
      );
      expect(res.dueDates).toEqual(["2026-12-14"]);
      expect(res.nextDueDate).toBe("2027-01-14");
      expect(res.completed).toBe(false);
    });

    it("catches up backdated expenses up to today without pre-creating future dates", () => {
      const res = buildDueDatesUpToToday(
        "2026-10-14",
        { frequency: "monthly", interval: 1, unit: "months", durationType: "ongoing" },
        "2026-12-14",
      );
      expect(res.dueDates).toEqual(["2026-10-14", "2026-11-14", "2026-12-14"]);
      expect(res.nextDueDate).toBe("2027-01-14");
      expect(res.completed).toBe(false);
    });

    it("stops at maxOccurrences when durationType is count", () => {
      const single = buildDueDatesUpToToday(
        "2026-12-14",
        { frequency: "monthly", interval: 1, unit: "months", durationType: "count", maxOccurrences: 1 },
        "2026-12-14",
      );
      expect(single.dueDates).toEqual(["2026-12-14"]);
      expect(single.nextDueDate).toBeNull();
      expect(single.completed).toBe(true);

      const multi = buildDueDatesUpToToday(
        "2026-10-14",
        { frequency: "monthly", interval: 1, unit: "months", durationType: "count", maxOccurrences: 2 },
        "2026-12-14",
      );
      expect(multi.dueDates).toEqual(["2026-10-14", "2026-11-14"]);
      expect(multi.nextDueDate).toBeNull();
      expect(multi.completed).toBe(true);
    });

    it("stops at endDate when durationType is untilDate", () => {
      const res = buildDueDatesUpToToday(
        "2026-11-01",
        { frequency: "monthly", interval: 1, unit: "months", durationType: "untilDate", endDate: "2026-12-15" },
        "2026-12-14",
      );
      expect(res.dueDates).toEqual(["2026-11-01", "2026-12-01"]);
      expect(res.nextDueDate).toBeNull();
      expect(res.completed).toBe(true);
    });
  });

  describe("filtering & series grouping", () => {
    const sampleReceipts = [
      { id: "r1", recurringRuleId: "rule1", amount: 20, category: "Software", label: "Adobe", date: "2025-05-10T12:00:00.000Z" },
      { id: "r2", recurringRuleId: "rule1", amount: 20, category: "Software", label: "Adobe", date: "2026-06-10T12:00:00.000Z" },
      { id: "r3", recurringRuleId: "rule1", amount: 20, category: "Software", label: "Adobe", date: "2026-11-10T12:00:00.000Z" },
      { id: "r4", amount: 50, category: "Fuel", date: "2026-11-12T12:00:00.000Z" },
      { id: "leg1", amount: 15, category: "Telephone", recurrence: { frequency: "monthly", interval: 1, unit: "months" }, date: "2026-10-01T12:00:00.000Z" },
      { id: "leg2", amount: 15, category: "Telephone", recurringParentId: "leg1", date: "2026-11-01T12:00:00.000Z" },
    ];

    it("identifies recurring receipts and their group keys", () => {
      expect(isReceiptRecurring(sampleReceipts[0])).toBe(true);
      expect(isReceiptRecurring(sampleReceipts[3])).toBe(false);
      expect(getRecurringGroupKey(sampleReceipts[0])).toBe("rule1");
      expect(getRecurringGroupKey(sampleReceipts[4])).toBe("leg1");
      expect(getRecurringGroupKey(sampleReceipts[5])).toBe("leg1");
    });

    it("filters matching recurring receipts by current quarter, current year, and all time", () => {
      const now = new Date(2026, 11, 14, 12, 0, 0); // Q3 2026/27 (6 Oct 2026 - 5 Jan 2027)
      expect(filterMatchingRecurringReceipts(sampleReceipts, "rule1", "current-quarter", now).map((r) => r.id)).toEqual(["r3"]);
      expect(filterMatchingRecurringReceipts(sampleReceipts, "rule1", "current-year", now).map((r) => r.id)).toEqual(["r2", "r3"]);
      expect(filterMatchingRecurringReceipts(sampleReceipts, "rule1", "all-time", now).map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    });

    it("merges Firestore rules and legacy series into a unified list", () => {
      const rules = [
        {
          id: "rule1",
          amount: 20,
          category: "Software",
          label: "Adobe",
          frequency: "monthly",
          interval: 1,
          unit: "months",
          durationType: "count",
          maxOccurrences: 12,
          active: true,
          nextDueDate: "2027-01-10",
        },
      ];
      const list = buildRecurringSeriesList(rules, sampleReceipts);
      expect(list).toHaveLength(2);
      const adobe = list.find((s) => s.key === "rule1");
      expect(adobe.hasRule).toBe(true);
      expect(adobe.entries).toHaveLength(3);
      expect(formatRecurrenceSummary(adobe)).toBe("Monthly · 12 payments");

      const legacy = list.find((s) => s.key === "leg1");
      expect(legacy.isLegacy).toBe(true);
      expect(legacy.entries).toHaveLength(2);
    });
  });
});
