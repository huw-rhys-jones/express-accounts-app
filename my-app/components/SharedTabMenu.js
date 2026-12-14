import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { deleteUser, signOut, updateProfile } from "firebase/auth";
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { getStorage, ref as storageRef, listAll, deleteObject } from "firebase/storage";
import Constants from "expo-constants";
import appPackage from "../package.json";
import { auth, db } from "../firebaseConfig";
import { getVehicles } from "../utils/appSettings";
import { setAllFilterKeys } from "../utils/appSettings";
import { buildFinancialYearOptions, getFinancialYearLabel } from "../utils/financialPeriods";
import { Colors } from "../utils/sharedStyles";
import { Checkbox } from "react-native-paper";
import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { triggerHaptic } from "../utils/haptics";
import RegisterVehicleModal from "./RegisterVehicleModal";
import YourVehiclesModal from "./YourVehiclesModal";
import WhatsNewModal from "./WhatsNewModal";
import { useData } from "../contexts/DataContext";

const appVersion = appPackage?.version || Constants.expoConfig?.version || "unknown";
const internalBuildLabel = Constants.expoConfig?.extra?.internalBuildLabel || "";
const versionLabel = internalBuildLabel ? `${appVersion} (${internalBuildLabel})` : appVersion;
import { cleanProfileImageUrl } from "../utils/profileImage";
const profileImageStorageKey = (userId) => `express-accounts-profile-image:${userId}`;

export default function SharedTabMenu({ navigation, closeMenu, displayName = "User", open = false, onVehiclesChanged, onFinancialYearScopeChange }) {
  const {
    userProfile,
    displayName: contextDisplayName,
    receipts,
    recurringExpenses,
    incomeItems,
    bankStatements,
    financialYearScope,
    setFinancialYearScope,
  } = useData();
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState("Please wait...");

  const [currentDisplayName, setCurrentDisplayName] = useState(
    contextDisplayName || displayName || "User"
  );
  const [newName, setNewName] = useState(contextDisplayName || displayName || "User");
  const [verifiedName, setVerifiedName] = useState(String(userProfile?.verifiedName || ""));
  const [verificationStatus, setVerificationStatus] = useState(
    String(userProfile?.verificationStatus || "")
  );
  const [profileImageUrl, setProfileImageUrl] = useState(
    cleanProfileImageUrl(userProfile?.profileImageUrl || auth.currentUser?.photoURL || "")
  );
  const [vehicles, setVehicles] = useState(
    Array.isArray(userProfile?.vehicles) ? userProfile.vehicles : []
  );

  const [feedbackModalVisible, setFeedbackModalVisible] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");
  const [nameChangeModalVisible, setNameChangeModalVisible] = useState(false);
  const [deleteModalVisible, setDeleteModalVisible] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [registerVehicleOpen, setRegisterVehicleOpen] = useState(false);
  const [yourVehiclesOpen, setYourVehiclesOpen] = useState(false);
  const [vatSettingsVisible, setVatSettingsVisible] = useState(false);
  const [vatRegistered, setVatRegistered] = useState(false);
  const [vatRegistrationNumber, setVatRegistrationNumber] = useState("");
  const [financialYearModalVisible, setFinancialYearModalVisible] = useState(false);
  const [notifyModalVisible, setNotifyModalVisible] = useState(false);
  const [notifyMessage, setNotifyMessage] = useState("");
  const [whatsNewModalVisible, setWhatsNewModalVisible] = useState(false);

  const isVerifiedAccount = verificationStatus === "verified";
  const handleJoinPress = () => {
    closeMenu?.();
    navigation.navigate("JoinExpressAccounts");
  };
  const financialYearOptions = buildFinancialYearOptions(
    receipts,
    incomeItems,
    bankStatements,
    new Date(),
  );
  const selectedFinancialYearLabel = financialYearScope === "all-time"
    ? "All Time"
    : `Financial Year ${getFinancialYearLabel(Number(financialYearScope))}`;

  const runWithLoading = useCallback(async (text, fn) => {
    setBusyText(text);
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }, []);

  const applyVatProfile = useCallback((profile = {}) => {
    setVatRegistered(profile?.taxProfile?.vat?.isRegistered === true);
    setVatRegistrationNumber(String(profile?.taxProfile?.vat?.registrationNumber || ""));
  }, []);

  const cachedProfileRef = useRef(userProfile);
  cachedProfileRef.current = userProfile;

  const loadMenuContext = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) {
      setCurrentDisplayName(contextDisplayName || displayName || "User");
      getVehicles().then(setVehicles).catch(() => {});
      return;
    }

    setCurrentDisplayName(user.displayName || contextDisplayName || displayName || "User");
    const localProfileImage = await AsyncStorage.getItem(profileImageStorageKey(user.uid)).catch(() => null);
    if (localProfileImage) setProfileImageUrl(localProfileImage);

    const cachedProfile = cachedProfileRef.current;
    if (cachedProfile?.verifiedName || cachedProfile?.verificationStatus) {
      setVerifiedName(String(cachedProfile?.verifiedName || ""));
      setVerificationStatus(String(cachedProfile?.verificationStatus || ""));
    }

    try {
      const userProfileRef = doc(db, "users", user.uid);
      const userProfileSnap = await getDoc(userProfileRef);
      const userProfile = userProfileSnap.exists() ? userProfileSnap.data() || {} : {};
      setVerifiedName(String(userProfile.verifiedName || ""));
      setVerificationStatus(String(userProfile.verificationStatus || ""));
      const remoteProfileImage = cleanProfileImageUrl(userProfile.profileImageUrl || user.photoURL || "");
      setProfileImageUrl(remoteProfileImage || localProfileImage || "");
      applyVatProfile(userProfile);

      const profileUpdate = { email: user.email, updatedAt: serverTimestamp() };
      if (user.displayName) profileUpdate.name = user.displayName;
      setDoc(userProfileRef, profileUpdate, { merge: true }).catch(() => {});
    } catch (error) {
      console.error("Error loading shared menu profile:", error);
    }

    try {
      const vehicleRows = await getVehicles();
      setVehicles(vehicleRows);
    } catch (error) {
      console.error("Error loading vehicles:", error);
    }
  }, [applyVatProfile, contextDisplayName, displayName]);

  useEffect(() => {
    setCurrentDisplayName(contextDisplayName || auth.currentUser?.displayName || displayName || "User");
    setNewName((previous) => previous || contextDisplayName || displayName || "User");
    setVerifiedName(String(userProfile?.verifiedName || ""));
    setVerificationStatus(String(userProfile?.verificationStatus || ""));
    applyVatProfile(userProfile);
    const remoteImage = cleanProfileImageUrl(userProfile?.profileImageUrl || auth.currentUser?.photoURL || "");
    if (remoteImage) setProfileImageUrl(remoteImage);
  }, [applyVatProfile, contextDisplayName, displayName, userProfile]);

  const openVatSettings = useCallback(async () => {
    const user = auth.currentUser;
    if (user) {
      try {
        const userProfileSnap = await getDoc(doc(db, "users", user.uid));
        applyVatProfile(userProfileSnap.exists() ? userProfileSnap.data() || {} : {});
      } catch (error) {
        console.error("Error loading VAT settings:", error);
      }
    }
    setVatSettingsVisible(true);
  }, [applyVatProfile]);

  useEffect(() => {
    loadMenuContext().catch(() => {});
  }, [loadMenuContext]);

  useEffect(() => {
    if (!open) return;
    loadMenuContext().catch(() => {});
  }, [open, loadMenuContext]);

  const handleNotifyAccountant = async () => {
    const user = auth.currentUser;
    if (!user) return;

    triggerHaptic("selection").catch(() => {});

    const trimmedMessage = notifyMessage.trim();
    await runWithLoading("Sending notify request...", async () => {
      const messageEntry = trimmedMessage
        ? {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            text: trimmedMessage,
            sender: "client",
            createdAt: new Date().toISOString(),
          }
        : null;

      const updateData = {
        notifyAccountant: true,
        notifyAccountantAt: serverTimestamp(),
        notifyAccountantMessage: trimmedMessage || null,
        updatedAt: serverTimestamp(),
        ...(user.displayName ? { name: user.displayName } : {}),
        ...(user.email ? { email: user.email } : {}),
      };

      if (messageEntry) {
        updateData.notifyAccountantMessages = arrayUnion(messageEntry);
      }

      await setDoc(doc(db, "users", user.uid), updateData, { merge: true });
    });

    setNotifyModalVisible(false);
    setNotifyMessage("");
    closeMenu();
    triggerHaptic("success").catch(() => {});
    Alert.alert("Accountant Notified", "Your accountant has been notified that your receipts are ready for processing.");
  };

  const selectFinancialYear = async (option) => {
    const nextValue = option.key === "all-time" ? "all-time" : option.startYear;
    const nextFilterKey = option.key === "all-time" ? "all-time" : `year-${option.startYear}`;
    await setFinancialYearScope(nextValue);
    await setAllFilterKeys(nextFilterKey);
    onFinancialYearScopeChange?.(nextValue, nextFilterKey);
    setFinancialYearModalVisible(false);
  };

  const formatFinancialYearCounts = (option) => {
    const counts = option.counts || {};
    const parts = [];
    if (counts.expenses > 0) {
      parts.push(`Expenses ${counts.expenses}`);
    }
    if (counts.income > 0) {
      parts.push(`Income statements ${counts.income}`);
    }
    if (counts.bankStatements > 0) {
      parts.push(`Bank statements ${counts.bankStatements}`);
    }
    return parts.join(" - ");
  };

  const saveVatSettings = async () => {
    const user = auth.currentUser;
    if (!user) return;
    const nextVatRegistered = vatRegistered;
    const nextVatRegistrationNumber = nextVatRegistered ? vatRegistrationNumber.trim() : "";
    await runWithLoading("Saving VAT settings...", async () => {
      await setDoc(doc(db, "users", user.uid), {
        taxProfile: {
          vat: {
            isRegistered: nextVatRegistered,
            registrationNumber: nextVatRegistrationNumber,
            hasAnsweredRegistrationQuestion: true,
            setupCompletedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        },
        hasAnsweredVatRegistration: true,
        updatedAt: serverTimestamp(),
      }, { merge: true });
      setVatRegistered(nextVatRegistered);
      setVatRegistrationNumber(nextVatRegistrationNumber);
      setVatSettingsVisible(false);
    });
  };

  const handleSubmitNameChange = async () => {
    if (!newName.trim()) {
      Alert.alert("Invalid Name", "Please enter a name.");
      return;
    }

    const user = auth.currentUser;
    if (!user) return;

    triggerHaptic("selection").catch(() => {});

    try {
      await updateProfile(user, { displayName: newName.trim() });
      await setDoc(
        doc(db, "users", user.uid),
        { name: newName.trim() },
        { merge: true }
      );
      setCurrentDisplayName(newName.trim());
      triggerHaptic("success").catch(() => {});
      Alert.alert("Success", "Name updated!");
      setNameChangeModalVisible(false);
    } catch (error) {
      console.error("Error updating name:", error);
      Alert.alert("Error", "Could not update name. Please try again.");
    }
  };

  const handleSendFeedback = async () => {
    if (!feedbackText.trim()) {
      Alert.alert("Empty Message", "Please enter your feedback before sending.");
      return;
    }

    const userEmail = auth.currentUser?.email || "Unknown User";

    await runWithLoading("Sending feedback...", async () => {
      const response = await fetch("https://express-accounts-73d38.web.app/submit-feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: currentDisplayName,
          email: userEmail,
          message: feedbackText,
        }),
      });

      if (!response.ok) {
        throw new Error("Server error");
      }
    })
      .then(() => {
        Alert.alert("Success", "Thank you! Your feedback has been sent.");
        setFeedbackModalVisible(false);
        setFeedbackText("");
      })
      .catch((error) => {
        console.error("Feedback Error:", error);
        Alert.alert("Couldn't send feedback", "Something went wrong sending your feedback. Please try again later.");
      });
  };

  const handleLogout = async () => {
    triggerHaptic("selection").catch(() => {});
    closeMenu();
    await runWithLoading("Signing out...", async () => {
      await signOut(auth);
      navigation.replace("SignIn");
    });
  };

  const handleDeleteAccount = () => {
    closeMenu();
    setDeleteModalVisible(true);
  };

  const deleteUserStorage = async (userId) => {
    const storage = getStorage();
    const folderNames = ["receipts", "income", "bankStatements"];

    for (const folderName of folderNames) {
      const userFolderRef = storageRef(storage, `${folderName}/${userId}`);

      try {
        const listResult = await listAll(userFolderRef);
        const deletePromises = listResult.items.map((item) => deleteObject(item));
        await Promise.all(deletePromises);
      } catch (error) {
        console.log("Storage cleanup error (likely no files):", folderName, error);
      }
    }
  };

  const performDeletion = async () => {
    const user = auth.currentUser;
    if (!user) return;

    setDeleteModalVisible(false);
    setConfirmText("");

    await runWithLoading("Permanently erasing data...", async () => {
      try {
        await deleteUserStorage(user.uid);

        const batch = writeBatch(db);
        const [receiptSnapshot, incomeSnapshot, bankSnapshot] = await Promise.all([
          getDocs(query(collection(db, "receipts"), where("userId", "==", user.uid))),
          getDocs(query(collection(db, "income"), where("userId", "==", user.uid))),
          getDocs(query(collection(db, "bankStatements"), where("userId", "==", user.uid))),
        ]);

        receiptSnapshot.forEach((docRef) => batch.delete(docRef.ref));
        incomeSnapshot.forEach((docRef) => batch.delete(docRef.ref));
        bankSnapshot.forEach((docRef) => batch.delete(docRef.ref));
        await batch.commit();

        await deleteDoc(doc(db, "users", user.uid));
        await deleteUser(user);

        navigation.replace("SignIn");
      } catch (error) {
        console.error("Deletion Error:", error);

        if (error.code === "auth/requires-recent-login") {
          Alert.alert(
            "Security Timeout",
            "For your security, you must have logged in recently to delete your account. Please sign out and back in, then try again."
          );
        } else {
          Alert.alert(
            "Error",
            "Something went wrong while deleting your data. Please try again."
          );
        }
      }
    });
  };

  const handleOpenPrivacyPolicy = useCallback(async () => {
    triggerHaptic("selection").catch(() => {});
    const url = "https://caistec.com/privacy-policy.html";
    const canOpen = await Linking.canOpenURL(url);
    if (!canOpen) {
      Alert.alert("Unable to open link", "Could not open Privacy Policy.");
      return;
    }
    await Linking.openURL(url);
  }, []);

  return (
    <>
      <View style={{ flex: 1 }}>
        <View style={styles.userInfo}>
          <Pressable
            onPress={() => {
              closeMenu();
              navigation.navigate("Profile");
            }}
            accessibilityRole="button"
            accessibilityLabel="Open profile"
            android_ripple={{ color: "rgba(0,0,0,0.08)" }}
            style={({ pressed }) => [styles.profileMenuButton, pressed && styles.profileMenuButtonPressed]}
          >
            <View style={styles.menuAvatar}>
              {profileImageUrl ? (
                <Image
                  source={{ uri: profileImageUrl }}
                  style={styles.menuAvatarImage}
                />
              ) : (
                <Ionicons name="person" size={28} color={Colors.textPrimary} />
              )}
            </View>
            <Text style={styles.userEmail}>{currentDisplayName}</Text>
            <Text style={styles.userEmail}>{auth.currentUser?.email}</Text>
            {verificationStatus === "verified" && verifiedName ? (
              <Text style={styles.verifiedAsText}>Verified as {verifiedName}</Text>
            ) : null}
            <Ionicons
              name="chevron-forward"
              size={22}
              color={Colors.textPrimary}
              style={styles.profileChevron}
            />
          </Pressable>
        </View>

        <Image
          source={require("../assets/images/logo.png")}
          style={styles.menuLogo}
          resizeMode="contain"
        />

        <View style={{ marginTop: 20 }}>
          <TouchableOpacity
            onPress={isVerifiedAccount ? () => setNotifyModalVisible(true) : handleJoinPress}
            style={styles.notifyBtnFilled}
          >
            <Text style={styles.filledBtnText}>{isVerifiedAccount ? "Notify Accountant" : "Thinking of joining us?"}</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.footerContainer}>


          <TouchableOpacity
            onPress={() => {
              closeMenu();
              navigation.navigate("RecurringExpenses");
            }}
            style={styles.secondaryMenuButton}
          >
            <Text style={styles.secondaryMenuButtonText}>Recurring Expenses</Text>
            <Text style={styles.periodValueText}>
              {(recurringExpenses || []).filter((r) => r.active !== false).length > 0
                ? `${(recurringExpenses || []).filter((r) => r.active !== false).length} active`
                : "Manage schedules & display"}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => setFinancialYearModalVisible(true)}
            style={[styles.secondaryMenuButton, { marginTop: 10 }]}
          >
            <Text style={styles.secondaryMenuButtonText}>Select Financial Year</Text>
            <Text style={styles.periodValueText}>{selectedFinancialYearLabel}</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => {
              // Keep the menu open: this modal is rendered inside the side menu's Modal,
              // so closing the menu would unmount it immediately.
              setFeedbackModalVisible(true);
            }}
            style={[styles.signOutLink, { marginTop: 12, marginBottom: 0 }]}
          >
            <Text style={[styles.linkBtnText, { textDecorationLine: "none" }]}>Leave Feedback</Text>
          </TouchableOpacity>

          <View style={styles.versionContainer}>
            <Text style={styles.versionText}>Version {versionLabel}</Text>
            <Text style={styles.versionText}> · </Text>
            <TouchableOpacity onPress={() => setWhatsNewModalVisible(true)}>
              <Text style={[styles.versionText, { textDecorationLine: "underline", color: Colors.accent }]}>What's New</Text>
            </TouchableOpacity>
            <Text style={styles.versionText}> · </Text>
            <TouchableOpacity onPress={handleOpenPrivacyPolicy}>
              <Text style={[styles.versionText, { textDecorationLine: "underline", color: Colors.accent }]}>Privacy Policy</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>

      <Modal visible={financialYearModalVisible} transparent animationType="slide" onRequestClose={() => setFinancialYearModalVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.loadingCard}>
            <Text style={styles.title}>Select Financial Year</Text>
            {financialYearOptions.map((option) => (
              <TouchableOpacity
                key={option.key}
                onPress={() => selectFinancialYear(option)}
                style={styles.periodOption}
              >
                <Text style={styles.secondaryMenuButtonText}>{option.label}</Text>
                {formatFinancialYearCounts(option) ? (
                  <Text style={styles.periodCountText}>{formatFinancialYearCounts(option)}</Text>
                ) : null}
              </TouchableOpacity>
            ))}
            <TouchableOpacity onPress={() => setFinancialYearModalVisible(false)} style={[styles.signOutBtn, { width: "100%" }]}>
              <Text style={styles.signOutText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal
        visible={notifyModalVisible}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => {
          setNotifyModalVisible(false);
          setNotifyMessage("");
        }}
      >
        <KeyboardAvoidingView style={styles.modalOverlay} behavior="padding">
          <View style={styles.loadingCard}>
            <Text style={styles.title}>Notify Accountant</Text>
            <Text style={{ textAlign: "center", marginVertical: 10, color: Colors.textPrimary }}>
              Let your accountant know your receipts are ready for processing. You can optionally include a short message below.
            </Text>

            <TextInput
              style={[styles.input, { minHeight: 90, textAlignVertical: "top", color: Colors.textPrimary }]}
              placeholder="Add an optional message or note..."
              placeholderTextColor="#999"
              multiline
              maxLength={300}
              value={notifyMessage}
              onChangeText={setNotifyMessage}
            />

            <View style={{ flexDirection: "row", marginTop: 20, gap: 10, width: "100%" }}>
              <TouchableOpacity
                onPress={() => {
                  setNotifyModalVisible(false);
                  setNotifyMessage("");
                }}
                style={[styles.signOutBtn, { backgroundColor: "#ccc", flex: 1 }]}
              >
                <Text style={{ color: "#000", textAlign: "center" }}>Cancel</Text>
              </TouchableOpacity>

              <TouchableOpacity onPress={handleNotifyAccountant} style={[styles.signOutBtn, { flex: 1 }]}> 
                <Text style={styles.signOutText}>Send</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={feedbackModalVisible} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setFeedbackModalVisible(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior="padding">
          <View style={styles.loadingCard}>
            <Text style={styles.title}>Send Feedback</Text>
            <Text style={{ textAlign: "center", marginVertical: 10, color: Colors.textPrimary }}>
              Have a suggestion or found a bug? Let us know below.
            </Text>

            <TextInput
              style={[styles.input, { minHeight: 120, textAlignVertical: "top", color: Colors.textPrimary }]}
              placeholder="Type your feedback here..."
              placeholderTextColor="#999"
              multiline
              value={feedbackText}
              onChangeText={setFeedbackText}
            />

            <View style={{ flexDirection: "row", marginTop: 20, gap: 10, width: "100%" }}>
              <TouchableOpacity
                onPress={() => {
                  setFeedbackModalVisible(false);
                  setFeedbackText("");
                }}
                style={[styles.signOutBtn, { backgroundColor: "#ccc", flex: 1 }]}
              >
                <Text style={{ color: "#000", textAlign: "center" }}>Cancel</Text>
              </TouchableOpacity>

              <TouchableOpacity onPress={handleSendFeedback} style={[styles.signOutBtn, { flex: 1 }]}> 
                <Text style={styles.signOutText}>Send</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={nameChangeModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setNameChangeModalVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.loadingCard}>
            <Text style={styles.title}>Change Your Name</Text>
            <Text style={{ textAlign: "center", marginVertical: 10, color: Colors.textPrimary }}>
              Enter your new name.
            </Text>

            <TextInput
              style={[styles.input, { color: Colors.textPrimary }]}
              placeholder="New name"
              placeholderTextColor="#999"
              value={newName}
              onChangeText={setNewName}
            />

            <View style={{ flexDirection: "row", marginTop: 20, gap: 10, width: "100%" }}>
              <TouchableOpacity
                onPress={() => setNameChangeModalVisible(false)}
                style={[styles.signOutBtn, { backgroundColor: "#ccc", flex: 1 }]}
              >
                <Text style={{ color: "#000", textAlign: "center" }}>Cancel</Text>
              </TouchableOpacity>

              <TouchableOpacity onPress={handleSubmitNameChange} style={[styles.signOutBtn, { flex: 1 }]}> 
                <Text style={styles.signOutText}>Accept</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={vatSettingsVisible} transparent animationType="slide" onRequestClose={() => setVatSettingsVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.loadingCard}>
            <Text style={styles.title}>VAT Registration</Text>
            <TouchableOpacity style={styles.vatCheckboxRow} onPress={() => setVatRegistered((current) => !current)}>
              <Checkbox status={vatRegistered ? "checked" : "unchecked"} color={Colors.accent} />
              <Text style={styles.vatCheckboxText}>Registered for VAT</Text>
            </TouchableOpacity>
            {vatRegistered ? (
              <TextInput
                style={[styles.input, { color: Colors.textPrimary }]}
                placeholder="VAT registration number (optional)"
                placeholderTextColor="#999"
                value={vatRegistrationNumber}
                onChangeText={setVatRegistrationNumber}
              />
            ) : null}
            <View style={{ flexDirection: "row", marginTop: 20, gap: 10, width: "100%" }}>
              <TouchableOpacity onPress={() => setVatSettingsVisible(false)} style={[styles.signOutBtn, { backgroundColor: "#ccc", flex: 1 }]}>
                <Text style={{ color: "#000", textAlign: "center" }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={saveVatSettings} style={[styles.signOutBtn, { flex: 1 }]}>
                <Text style={styles.signOutText}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={deleteModalVisible} transparent animationType="fade" onRequestClose={() => setDeleteModalVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.loadingCard}>
            <Text style={[styles.title, { color: "#ff4444" }]}>Delete Account?</Text>
            <Text style={{ textAlign: "center", marginVertical: 10, color: Colors.textPrimary }}>
              This will permanently erase all receipts and images. Please type <Text style={{ fontWeight: "bold" }}>DELETE</Text> to confirm.
            </Text>

            <TextInput
              style={[styles.input, { width: "100%", textAlign: "center", color: Colors.textPrimary }]}
              placeholder="Type here"
              placeholderTextColor="#999"
              value={confirmText}
              onChangeText={setConfirmText}
              autoCapitalize="characters"
            />

            <View style={{ flexDirection: "row", marginTop: 20, gap: 10 }}>
              <TouchableOpacity
                onPress={() => {
                  setDeleteModalVisible(false);
                  setConfirmText("");
                }}
                style={[styles.signOutBtn, { backgroundColor: "#ccc", flex: 1 }]}
              >
                <Text style={{ color: "#000" }}>Cancel</Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={performDeletion}
                disabled={confirmText !== "DELETE"}
                style={[
                  styles.signOutBtn,
                  {
                    backgroundColor: confirmText === "DELETE" ? "#ff4444" : "#ffcccc",
                    flex: 1,
                  },
                ]}
              >
                <Text style={{ color: "white" }}>Delete All</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <RegisterVehicleModal
        visible={registerVehicleOpen}
        onClose={() => setRegisterVehicleOpen(false)}
        onSaved={(updated) => {
          setVehicles(updated);
          onVehiclesChanged?.(updated);
        }}
        vehicle={null}
        onRecordMileage={() => {
          closeMenu();
          setTimeout(() => navigation.navigate("MileageRecord", {}), 220);
        }}
      />

      <YourVehiclesModal
        visible={yourVehiclesOpen}
        onClose={() => setYourVehiclesOpen(false)}
        vehicles={vehicles}
        onRecordMileage={() => {
          closeMenu();
          setTimeout(() => navigation.navigate("MileageRecord", {}), 220);
        }}
        onChanged={(updated) => {
          setVehicles(updated);
          onVehiclesChanged?.(updated);
        }}
      />

      <WhatsNewModal
        visible={whatsNewModalVisible}
        onDismiss={() => setWhatsNewModalVisible(false)}
      />

      {busy ? (
        <View style={styles.loadingOverlay}>
          <View style={styles.loadingCard}>
            <ActivityIndicator size="large" color={Colors.accent} />
            <Text style={styles.loadingText}>{busyText}</Text>
          </View>
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  userInfo: {
    marginBottom: 20,
    alignSelf: "stretch",
  },
  profileMenuButton: {
    alignSelf: "stretch",
    alignItems: "center",
    paddingVertical: 14,
    paddingLeft: 16,
    paddingRight: 40,
    backgroundColor: "#F8FAFC",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  profileMenuButtonPressed: { opacity: 0.7 },
  profileChevron: {
    position: "absolute",
    right: 10,
    top: "50%",
    marginTop: -11,
  },
  menuAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
    overflow: "visible",
    marginBottom: 8,
  },
  menuAvatarImage: { width: "100%", height: "100%", borderRadius: 28 },
  vatCheckboxRow: { flexDirection: "row", alignItems: "center", alignSelf: "stretch", marginVertical: 12 },
  vatCheckboxText: { color: Colors.textPrimary, fontSize: 15 },
  userEmail: {
    color: "#7B7B7B",
    fontSize: 14,
    marginBottom: 6,
  },
  verifiedAsText: {
    color: "#2e86de",
    fontSize: 13,
    fontWeight: "700",
    marginBottom: 6,
  },
  menuLogo: {
    width: "100%",
    height: 60,
    marginTop: 8,
    marginBottom: 4,
  },
  notifyBtnFilled: {
    backgroundColor: "#2e86de",
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    marginBottom: 10,
  },
  notifyPlaceholder: {
    backgroundColor: "#b9bcc8",
  },
  filledBtnText: {
    color: "white",
    fontWeight: "700",
    textAlign: "center",
  },
  secondaryMenuButton: {
    backgroundColor: Colors.surface,
    borderColor: Colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  secondaryMenuButtonText: {
    color: Colors.textPrimary,
    fontWeight: "600",
    textAlign: "center",
  },
  periodValueText: {
    color: "#777",
    fontSize: 12,
    marginTop: 3,
    textAlign: "center",
  },
  periodOption: {
    width: "100%",
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 12,
    marginTop: 8,
    alignItems: "center",
  },
  disabledPeriodOption: {
    backgroundColor: "#eeeef2",
    opacity: 0.6,
  },
  periodCountText: {
    color: "#777",
    fontSize: 12,
    marginTop: 3,
  },
  disabledMenuButton: {
    backgroundColor: "#f0f0f0",
    borderColor: "#ddd",
    opacity: 0.55,
  },
  disabledMenuButtonText: {
    color: "#aaa",
  },
  footerContainer: {
    marginTop: "auto",
    paddingBottom: 10,
  },
  referralBtn: {
    backgroundColor: "#27ae60",
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
  },
  disabledActionButton: {
    backgroundColor: "#b9bcc8",
  },
  disabledActionButtonText: {
    color: "#f5f6f8",
  },
  redButton: {
    backgroundColor: Colors.accent,
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
  },
  redButtonText: {
    color: "white",
    fontWeight: "700",
    textAlign: "center",
  },
  signOutLink: {
    backgroundColor: "transparent",
    paddingVertical: 10,
    marginBottom: 20,
  },
  linkBtnText: {
    color: Colors.textPrimary,
    fontWeight: "600",
    textAlign: "center",
    textDecorationLine: "underline",
  },
  versionContainer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 20,
    paddingBottom: 10,
  },
  versionText: {
    color: "#B5B3C6",
    fontSize: 12,
    fontWeight: "600",
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  loadingCard: {
    backgroundColor: Colors.surface,
    paddingVertical: 20,
    paddingHorizontal: 26,
    borderRadius: 12,
    alignItems: "center",
    minWidth: 200,
    width: "100%",
    maxWidth: 420,
  },
  title: {
    fontSize: 19,
    fontWeight: "bold",
    color: Colors.textPrimary,
  },
  input: {
    width: "100%",
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.inputBg,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 12,
    color: Colors.textPrimary,
  },
  signOutBtn: {
    backgroundColor: Colors.accent,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    marginTop: 20,
  },
  signOutText: {
    color: "white",
    fontWeight: "700",
    textAlign: "center",
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.35)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 9999,
  },
  loadingText: {
    marginTop: 10,
    fontSize: 16,
    fontWeight: "600",
    color: Colors.textPrimary,
  },
  verificationWarningText: {
    color: Colors.accent,
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
    marginBottom: 10,
  },
});