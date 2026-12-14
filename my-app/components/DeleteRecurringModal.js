import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { deleteDoc, doc, updateDoc, writeBatch } from "firebase/firestore";
import { db } from "../firebaseConfig";
import { formatCurrency } from "../utils/format_style";
import {
  deleteRecurringRuleAndReceipts,
  filterMatchingRecurringReceipts,
  formatRecurrenceSummary,
  getDeletionScopePeriod,
} from "../utils/recurringExpenses";
import { Colors } from "../utils/sharedStyles";

const SCOPE_KEYS = ["current-quarter", "current-year", "all-time"];

export default function DeleteRecurringModal({
  visible,
  onClose,
  series,
  allReceipts = [],
  onCompleted,
}) {
  const [step, setStep] = useState("ask"); // "ask" | "scope" | "confirm"
  const [deleteEntries, setDeleteEntries] = useState(false);
  const [scopeKey, setScopeKey] = useState("all-time");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (visible) {
      setStep("ask");
      setDeleteEntries(false);
      setScopeKey("all-time");
      setBusy(false);
    }
  }, [visible, series?.key]);

  const scopeSummaries = useMemo(() => {
    if (!series?.key) return [];
    return SCOPE_KEYS.map((key) => {
      const period = getDeletionScopePeriod(key, new Date());
      const matches = filterMatchingRecurringReceipts(allReceipts, series.key, key, new Date());
      const totalAmount = matches.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
      return {
        key,
        label:
          key === "current-quarter"
            ? "Current Financial Quarter"
            : key === "current-year"
              ? "Current Financial Year"
              : "All Time",
        periodLabel: period.label,
        matches,
        count: matches.length,
        totalAmount,
      };
    });
  }, [allReceipts, series?.key]);

  const selectedScope =
    scopeSummaries.find((s) => s.key === scopeKey) ||
    scopeSummaries[2] ||
    { key: "all-time", label: "All Time", periodLabel: "All Time", matches: [], count: 0, totalAmount: 0 };

  const allTimeCount = scopeSummaries.find((s) => s.key === "all-time")?.count || 0;

  if (!visible || !series) return null;

  const seriesTitle = String(series.label || series.category || "Recurring Expense");
  const scheduleSummary = formatRecurrenceSummary(series);

  const handleConfirmDelete = async () => {
    setBusy(true);
    try {
      const matchesToDelete = deleteEntries ? selectedScope.matches : [];
      await deleteRecurringRuleAndReceipts({
        db,
        doc,
        deleteDoc,
        updateDoc,
        writeBatch,
        ruleId: series.ruleId || null,
        matchingReceipts: matchesToDelete,
        deleteEntries,
        legacyParentId: series.legacyParentId || null,
      });
      onClose?.();
      onCompleted?.({
        seriesKey: series.key,
        deletedEntries: deleteEntries,
        deletedCount: matchesToDelete.length,
        deletedIds: matchesToDelete.map((m) => m.id).filter(Boolean),
      });
    } catch (error) {
      console.error("Could not delete recurring expense", error);
      Alert.alert("Error", "Could not complete deletion. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (!busy) onClose?.();
      }}
    >
      <View style={styles.overlay}>
        <View style={styles.card}>
          <Text style={styles.seriesBadge}>
            {seriesTitle} · {formatCurrency(series.amount)}
          </Text>
          {scheduleSummary && scheduleSummary !== "Off" ? (
            <Text style={styles.scheduleSub}>{scheduleSummary}</Text>
          ) : null}

          {step === "ask" ? (
            <>
              <Text style={styles.title}>End Recurring Expense</Text>
              <Text style={styles.bodyText}>
                {series.hasRule
                  ? "This will stop future automatic expenses for this rule. Do you also want to delete existing expenses logged for this recurring expense?"
                  : "Do you also want to delete existing expenses belonging to this recurring series?"}
              </Text>

              <TouchableOpacity
                style={[styles.choiceBtn, styles.choiceBtnPrimary]}
                onPress={() => {
                  setDeleteEntries(true);
                  setStep("scope");
                }}
              >
                <Text style={styles.choiceBtnPrimaryText}>Yes, delete existing entries</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.choiceBtn, styles.choiceBtnSecondary]}
                onPress={() => {
                  setDeleteEntries(false);
                  setStep("confirm");
                }}
              >
                <Text style={styles.choiceBtnSecondaryText}>No, keep existing entries</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.cancelLink} onPress={onClose}>
                <Text style={styles.cancelLinkText}>Cancel</Text>
              </TouchableOpacity>
            </>
          ) : null}

          {step === "scope" ? (
            <>
              <Text style={styles.title}>Select Entries to Delete</Text>
              <Text style={styles.bodyText}>
                Choose the time period of existing entries to remove:
              </Text>

              <View style={styles.scopeList}>
                {scopeSummaries.map((opt) => {
                  const selected = opt.key === scopeKey;
                  return (
                    <TouchableOpacity
                      key={opt.key}
                      style={[styles.scopeOption, selected && styles.scopeOptionSelected]}
                      onPress={() => setScopeKey(opt.key)}
                    >
                      <View style={styles.scopeHeaderRow}>
                        <View style={[styles.radioOuter, selected && styles.radioOuterActive]}>
                          {selected ? <View style={styles.radioInner} /> : null}
                        </View>
                        <Text style={styles.scopeLabel}>{opt.label}</Text>
                      </View>
                      <Text style={styles.scopeMeta}>
                        {opt.periodLabel !== opt.label ? `${opt.periodLabel} · ` : ""}
                        {opt.count} {opt.count === 1 ? "entry" : "entries"} ({formatCurrency(opt.totalAmount)})
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View style={styles.footerRow}>
                <TouchableOpacity
                  style={[styles.footerBtn, styles.footerSecondary]}
                  onPress={() => setStep("ask")}
                >
                  <Text style={styles.footerSecondaryText}>Back</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.footerBtn, styles.footerPrimary]}
                  onPress={() => setStep("confirm")}
                >
                  <Text style={styles.footerPrimaryText}>Continue</Text>
                </TouchableOpacity>
              </View>
            </>
          ) : null}

          {step === "confirm" ? (
            <>
              <Text style={styles.title}>Final Confirmation</Text>
              <View style={styles.summaryBox}>
                <Text style={styles.summaryItem}>
                  • {series.hasRule
                    ? `Delete the recurring schedule for "${seriesTitle}" so no future expenses are generated.`
                    : `Remove recurring status from "${seriesTitle}".`}
                </Text>
                <Text style={styles.summaryItem}>
                  • {deleteEntries
                    ? `Permanently delete ${selectedScope.count} existing ${selectedScope.count === 1 ? "entry" : "entries"} (${formatCurrency(selectedScope.totalAmount)}) from ${selectedScope.label}${selectedScope.periodLabel !== selectedScope.label ? ` (${selectedScope.periodLabel})` : ""}.`
                    : `Keep all ${allTimeCount} existing logged ${allTimeCount === 1 ? "entry" : "entries"} untouched.`}
                </Text>
              </View>

              <View style={styles.footerRow}>
                <TouchableOpacity
                  style={[styles.footerBtn, styles.footerSecondary]}
                  disabled={busy}
                  onPress={() => setStep(deleteEntries ? "scope" : "ask")}
                >
                  <Text style={styles.footerSecondaryText}>Back</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.footerBtn, styles.footerSecondary]}
                  disabled={busy}
                  onPress={onClose}
                >
                  <Text style={styles.footerSecondaryText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.footerBtn, styles.footerDanger]}
                  disabled={busy}
                  onPress={handleConfirmDelete}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={styles.footerPrimaryText}>Confirm</Text>
                  )}
                </TouchableOpacity>
              </View>
            </>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    backgroundColor: "#fff",
    borderRadius: 16,
    padding: 20,
    elevation: 12,
  },
  seriesBadge: {
    fontSize: 13,
    fontWeight: "700",
    color: Colors.accent,
    textAlign: "center",
  },
  scheduleSub: {
    fontSize: 12,
    color: "#666",
    textAlign: "center",
    marginTop: 2,
    marginBottom: 8,
  },
  title: {
    fontSize: 18,
    fontWeight: "800",
    color: "#1C1C4E",
    textAlign: "center",
    marginTop: 4,
    marginBottom: 8,
  },
  bodyText: {
    fontSize: 14,
    color: "#444",
    textAlign: "center",
    lineHeight: 20,
    marginBottom: 16,
  },
  choiceBtn: {
    paddingVertical: 13,
    borderRadius: 10,
    alignItems: "center",
    marginBottom: 10,
  },
  choiceBtnPrimary: {
    backgroundColor: "#b42318",
  },
  choiceBtnPrimaryText: {
    color: "#fff",
    fontWeight: "700",
    fontSize: 15,
  },
  choiceBtnSecondary: {
    backgroundColor: "#eef2f6",
  },
  choiceBtnSecondaryText: {
    color: "#1C1C4E",
    fontWeight: "700",
    fontSize: 15,
  },
  cancelLink: {
    alignItems: "center",
    paddingVertical: 8,
    marginTop: 2,
  },
  cancelLinkText: {
    color: "#666",
    fontWeight: "600",
    fontSize: 14,
  },
  scopeList: {
    gap: 10,
    marginBottom: 18,
  },
  scopeOption: {
    borderWidth: 1,
    borderColor: "#d4dce5",
    borderRadius: 10,
    padding: 12,
    backgroundColor: "#fafbfc",
  },
  scopeOptionSelected: {
    borderColor: Colors.accent,
    backgroundColor: "#fdf2f6",
  },
  scopeHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  radioOuter: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: "#8b98a6",
    alignItems: "center",
    justifyContent: "center",
  },
  radioOuterActive: {
    borderColor: Colors.accent,
  },
  radioInner: {
    width: 9,
    height: 9,
    borderRadius: 5,
    backgroundColor: Colors.accent,
  },
  scopeLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: "#1C1C4E",
  },
  scopeMeta: {
    fontSize: 12,
    color: "#555",
    marginTop: 4,
    marginLeft: 28,
  },
  summaryBox: {
    backgroundColor: "#f8fafc",
    borderWidth: 1,
    borderColor: "#e2e8f0",
    borderRadius: 10,
    padding: 14,
    gap: 8,
    marginBottom: 18,
  },
  summaryItem: {
    fontSize: 14,
    color: "#1e293b",
    lineHeight: 20,
  },
  footerRow: {
    flexDirection: "row",
    gap: 8,
  },
  footerBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  footerSecondary: {
    backgroundColor: "#eef2f6",
  },
  footerSecondaryText: {
    color: "#1C1C4E",
    fontWeight: "700",
    fontSize: 14,
  },
  footerPrimary: {
    backgroundColor: Colors.accent,
  },
  footerDanger: {
    backgroundColor: "#b42318",
  },
  footerPrimaryText: {
    color: "#fff",
    fontWeight: "700",
    fontSize: 14,
  },
});
