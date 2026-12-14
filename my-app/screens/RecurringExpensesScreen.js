import React, { useMemo, useState } from "react";
import {
  Alert,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import DeleteRecurringModal from "../components/DeleteRecurringModal";
import { useData } from "../contexts/DataContext";
import { formatCurrency, formatDate } from "../utils/format_style";
import {
  buildRecurringSeriesList,
  formatRecurrenceSummary,
  parseYmdLocal,
} from "../utils/recurringExpenses";
import { Colors } from "../utils/sharedStyles";

export default function RecurringExpensesScreen({ navigation }) {
  const {
    receipts,
    recurringExpenses,
    hideRecurringExpenses,
    setHideRecurringExpenses,
    collapseRecurringExpenses,
    setCollapseRecurringExpenses,
  } = useData();

  const [selectedSeries, setSelectedSeries] = useState(null);
  const [deleteModalVisible, setDeleteModalVisible] = useState(false);

  const seriesList = useMemo(
    () => buildRecurringSeriesList(recurringExpenses, receipts),
    [recurringExpenses, receipts],
  );

  const activeSeries = useMemo(() => seriesList.filter((s) => s.active), [seriesList]);
  const endedSeries = useMemo(() => seriesList.filter((s) => !s.active), [seriesList]);

  const openDeleteFlow = (series) => {
    setSelectedSeries(series);
    setDeleteModalVisible(true);
  };

  const renderSeriesCard = (series) => {
    const title = String(series.label || series.category || "Recurring Expense");
    const showCategorySub = Boolean(series.label && series.category);
    const scheduleText = formatRecurrenceSummary(series);
    const nextDate = series.nextDueDate ? parseYmdLocal(series.nextDueDate) : null;
    const entryCount = series.entries.length;

    return (
      <View key={series.key} style={styles.card}>
        <View style={styles.cardTopRow}>
          <View style={{ flex: 1, paddingRight: 12 }}>
            <Text style={styles.cardTitle} numberOfLines={1}>
              {title}
            </Text>
            {showCategorySub ? (
              <Text style={styles.cardSub} numberOfLines={1}>
                {series.category}
              </Text>
            ) : null}
          </View>
          <Text style={styles.cardAmount}>{formatCurrency(series.amount)}</Text>
        </View>

        <View style={styles.metaRow}>
          <Ionicons name="repeat-outline" size={14} color="#52606d" />
          <Text style={styles.metaText}>{scheduleText}</Text>
        </View>

        <View style={styles.metaRow}>
          <Ionicons name="calendar-outline" size={14} color="#52606d" />
          <Text style={styles.metaText}>
            {series.isLegacy
              ? `Legacy recurring series · ${entryCount} logged ${entryCount === 1 ? "entry" : "entries"}`
              : series.active && nextDate
                ? `Next scheduled: ${formatDate(nextDate)} · ${entryCount} logged`
                : `Schedule ended · ${entryCount} logged ${entryCount === 1 ? "entry" : "entries"}`}
          </Text>
        </View>

        <View style={styles.cardActions}>
          <TouchableOpacity
            style={styles.deleteBtn}
            onPress={() => openDeleteFlow(series)}
          >
            <Ionicons name="trash-outline" size={15} color="#b42318" />
            <Text style={styles.deleteBtnText}>
              {series.active ? "End / Delete" : "Delete"}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar backgroundColor="#1C1C4E" barStyle="light-content" />

      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={styles.headerBtn}
          accessibilityLabel="Back"
        >
          <Text style={styles.headerBackText}>‹</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Recurring Expenses</Text>
        <View style={styles.headerBtn} />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
      >
        <Text style={styles.sectionHeading}>Expenses List Display</Text>
        <View style={styles.settingsCard}>
          <View style={styles.settingRow}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.settingTitle}>Hide recurring expenses</Text>
              <Text style={styles.settingDesc}>
                Turn off display of regular expenses in the Expenses tab (Summary totals and accountant exports still include them).
              </Text>
            </View>
            <Switch
              value={hideRecurringExpenses}
              onValueChange={setHideRecurringExpenses}
              trackColor={{ false: "#d1d5db", true: "#e5a3bd" }}
              thumbColor={hideRecurringExpenses ? Colors.accent : "#f9fafb"}
            />
          </View>

          <View style={styles.settingDivider} />

          <View style={[styles.settingRow, hideRecurringExpenses && { opacity: 0.45 }]}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.settingTitle}>Collapse into folder view</Text>
              <Text style={styles.settingDesc}>
                Group regular expenses into a collapsible dropdown folder inside the Expenses tab.
              </Text>
            </View>
            <Switch
              value={collapseRecurringExpenses}
              onValueChange={setCollapseRecurringExpenses}
              disabled={hideRecurringExpenses}
              trackColor={{ false: "#d1d5db", true: "#e5a3bd" }}
              thumbColor={collapseRecurringExpenses ? Colors.accent : "#f9fafb"}
            />
          </View>
        </View>

        <Text style={styles.sectionHeading}>
          Active Schedules ({activeSeries.length})
        </Text>
        {activeSeries.length === 0 ? (
          <View style={styles.emptyCard}>
            <Ionicons name="repeat-outline" size={28} color="#9aa5b1" />
            <Text style={styles.emptyTitle}>No active recurring expenses</Text>
            <Text style={styles.emptySub}>
              Tick "Recurring expense" when adding a receipt to schedule automatic entries on their due dates.
            </Text>
          </View>
        ) : (
          activeSeries.map(renderSeriesCard)
        )}

        {endedSeries.length > 0 ? (
          <>
            <Text style={[styles.sectionHeading, { marginTop: 18 }]}>
              Completed / Ended ({endedSeries.length})
            </Text>
            {endedSeries.map(renderSeriesCard)}
          </>
        ) : null}
      </ScrollView>

      <DeleteRecurringModal
        visible={deleteModalVisible}
        onClose={() => setDeleteModalVisible(false)}
        series={selectedSeries}
        allReceipts={receipts}
        onCompleted={({ deletedEntries, deletedCount }) => {
          const msg = deletedEntries
            ? `Recurring expense ended and ${deletedCount} existing ${deletedCount === 1 ? "entry" : "entries"} deleted.`
            : "Recurring expense schedule ended. Existing entries were kept.";
          Alert.alert("Updated", msg);
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#1C1C4E",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "#1C1C4E",
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  headerBtn: {
    width: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  headerBackText: {
    color: "#fff",
    fontSize: 30,
    lineHeight: 32,
    fontWeight: "500",
  },
  headerTitle: {
    color: "#fff",
    fontSize: 18,
    fontWeight: "700",
  },
  scroll: {
    flex: 1,
    backgroundColor: "#f4f6f9",
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 36,
  },
  sectionHeading: {
    fontSize: 13,
    fontWeight: "800",
    color: "#486581",
    textTransform: "uppercase",
    letterSpacing: 0.6,
    marginBottom: 8,
    marginTop: 6,
  },
  settingsCard: {
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 16,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: "#e4e7eb",
  },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  settingTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#1C1C4E",
  },
  settingDesc: {
    fontSize: 12,
    color: "#616e7c",
    marginTop: 3,
    lineHeight: 17,
  },
  settingDivider: {
    height: 1,
    backgroundColor: "#eceff3",
    marginVertical: 14,
  },
  emptyCard: {
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 24,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#e4e7eb",
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#1C1C4E",
    marginTop: 8,
  },
  emptySub: {
    fontSize: 13,
    color: "#616e7c",
    textAlign: "center",
    marginTop: 4,
    lineHeight: 18,
  },
  card: {
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#e4e7eb",
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#1C1C4E",
  },
  cardSub: {
    fontSize: 12,
    color: "#616e7c",
    marginTop: 1,
  },
  cardAmount: {
    fontSize: 16,
    fontWeight: "800",
    color: Colors.accent,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  metaText: {
    fontSize: 12,
    color: "#52606d",
  },
  cardActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: "#f0f2f5",
  },
  deleteBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  deleteBtnText: {
    color: "#b42318",
    fontSize: 13,
    fontWeight: "700",
  },
});
