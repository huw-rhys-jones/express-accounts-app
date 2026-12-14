import React, { useRef, useMemo, useState, useEffect } from "react";
import {
  Animated,
  PanResponder,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  Pressable,
  Image,
  ScrollView,
  findNodeHandle,
  FlatList,
  Alert,
  Keyboard,
  InteractionManager,
  Modal,
  ActivityIndicator,
  Platform,
  PermissionsAndroid,
  KeyboardAvoidingView,
  StyleSheet,
  Dimensions,
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-aware-scroll-view";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Checkbox } from "react-native-paper";
import DateTimePickerModal from "react-native-modal-datetime-picker";
import DropDownPicker from "react-native-dropdown-picker";
import * as ImagePicker from "react-native-image-picker";
import { Ionicons } from "@expo/vector-icons";
import { db, auth } from "../firebaseConfig";
import { doc, updateDoc, deleteDoc, getDoc, setDoc } from "firebase/firestore";
import CategorySelector from "../components/CategorySelector";
import {
  getStorage,
  ref,
  uploadBytes,
  getDownloadURL,
  deleteObject,
} from "firebase/storage";
import { categories_meta } from "../constants/arrays";
import { formatDate, formatCurrency } from "../utils/format_style";
import { extractData } from "../utils/extractors";
import ImageViewer from "react-native-image-zoom-viewer";
import { Colors, ReceiptStyles } from "../utils/sharedStyles";
import { useReceiptOcr } from "../utils/ocrHelpers";
import { autoAdjustImages } from "../utils/receiptImageProcessing";
import { getCurrentYearAprilSix } from "../utils/financialPeriods";
import { triggerHaptic } from "../utils/haptics";
import { getAnnotateImages, setAnnotateImages as saveAnnotateImages } from "../utils/appSettings";
import { isVatRegistered } from "../utils/taxCalculations";
import { useData } from "../contexts/DataContext";
import DeleteRecurringModal from "../components/DeleteRecurringModal";
import {
  buildRecurringSeriesList,
  formatRecurrenceSummary,
  getRecurringGroupKey,
  isReceiptRecurring,
} from "../utils/recurringExpenses";

const IMAGE_HEIGHT = Math.round(Dimensions.get("window").height * 0.45);
const HERO_EXPANDED_HEIGHT = Math.round(Dimensions.get("window").height * 0.45);
const HERO_COLLAPSED_HEIGHT = Math.round(Dimensions.get("window").height * 0.35);
const DEBUG_DISABLE_KEYBOARD_DISMISS_WRAPPER = true;
const ANNOTATION_MIN_BOX_WIDTH = 64;
const ANNOTATION_MIN_BOX_HEIGHT = 26;
const ANNOTATIONS = [
  { key: "amount", label: "Amount", color: "#2E9F46" },
  { key: "date", label: "Date", color: "#1A73E8" },
  { key: "vat", label: "VAT", color: "#E06B6B" },
];

const formatMoneyInput = (value) => {
  if (value === null || value === undefined || value === "") return "";
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue.toFixed(2) : String(value);
};

export default function ReceiptDetailsScreen({ route, navigation }) {
  const insets = useSafeAreaInsets();
  const { receipts: allReceipts, recurringExpenses, userProfile } = useData();
  const vatEnabled = userProfile === undefined || userProfile === null ? true : isVatRegistered(userProfile);
  const vatAnnotationsEnabled = isVatRegistered(userProfile);
  const heroExpandedHeight = vatEnabled
    ? HERO_EXPANDED_HEIGHT
    : Math.round(Dimensions.get("window").height * 0.5);
  const heroCollapsedHeight = vatEnabled
    ? HERO_COLLAPSED_HEIGHT
    : Math.round(Dimensions.get("window").height * 0.38);
  const heroHeightAnim = useRef(new Animated.Value(heroExpandedHeight)).current;
  const receipt = route?.params?.receipt;
  const initialReceiptList = useMemo(() => {
    if (Array.isArray(route?.params?.receiptList) && route.params.receiptList.length > 0) {
      return route.params.receiptList;
    }
    return receipt ? [receipt] : [];
  }, [receipt, route?.params?.receiptList]);
  const [editableReceiptList, setEditableReceiptList] = useState(initialReceiptList);
  const [currentIndex, setCurrentIndex] = useState(route?.params?.initialIndex || 0);

  useEffect(() => {
    setEditableReceiptList(initialReceiptList);
    setCurrentIndex(route?.params?.initialIndex || 0);
  }, [initialReceiptList, route?.params?.initialIndex]);

  const currentReceipt = editableReceiptList[currentIndex] || receipt;

  // --- base form state
  const [amount, setAmount] = useState(
    formatMoneyInput(receipt?.amount)
  );

  // VAT state (mirrors ReceiptAdd.js)
  const [vatAmount, setVatAmount] = useState(
    formatMoneyInput(receipt?.vatAmount)
  );
  const [vatRate, setVatRate] = useState(
    receipt?.vatRate != null ? String(receipt.vatRate) : ""
  ); // string
  const [vatAmountEdited, setVatAmountEdited] = useState(
    receipt?.vatAmount != null && receipt.vatAmount !== ""
  );

  const [selectedDate, setSelectedDate] = useState(
    receipt?.date ? new Date(receipt.date) : new Date()
  );
  const [selectedCategory, setSelectedCategory] = useState(
    receipt?.category || ""
  );
  const [label, setLabel] = useState(receipt?.label || "");
  const [categoryModalVisible, setCategoryModalVisible] = useState(false);
  const [images, setImages] = useState(
    (receipt?.images || []).map((url) => ({ uri: url }))
  );

  const originalUrls = useMemo(
    () => new Set(currentReceipt?.images || []),
    [currentReceipt?.id],
  );

  const [debugScrollState, setDebugScrollState] = useState("idle");
  const [debugPanState, setDebugPanState] = useState("idle");
  const [debugKeyboardState, setDebugKeyboardState] = useState("hidden");
  const [debugLastEvent, setDebugLastEvent] = useState("init");
  const [isDatePickerVisible, setDatePickerVisibility] = useState(false);

  const [isUploading, setIsUploading] = useState(false);
  const [isPickerBusy, setIsPickerBusy] = useState(false);
  const [pickerBusyText, setPickerBusyText] = useState("Opening image options…");
  const [showOcrCheckboxTip, setShowOcrCheckboxTip] = useState(false);
  const [deleteRecurringModalVisible, setDeleteRecurringModalVisible] = useState(false);

  const liveCurrentReceipt = useMemo(
    () => allReceipts.find((r) => r.id === currentReceipt?.id) || currentReceipt,
    [allReceipts, currentReceipt],
  );
  const isRecurringEntry = isReceiptRecurring(liveCurrentReceipt);
  const recurringGroupKey = getRecurringGroupKey(liveCurrentReceipt);
  const recurringSeries = useMemo(() => {
    if (!isRecurringEntry) return null;
    const list = buildRecurringSeriesList(recurringExpenses, allReceipts);
    return (
      list.find((s) => s.key === recurringGroupKey) || {
        key: recurringGroupKey || liveCurrentReceipt?.id || "legacy",
        ruleId: liveCurrentReceipt?.recurringRuleId || null,
        legacyParentId: liveCurrentReceipt?.recurringParentId || liveCurrentReceipt?.id || null,
        hasRule: Boolean(liveCurrentReceipt?.recurringRuleId),
        isLegacy: !liveCurrentReceipt?.recurringRuleId,
        active: true,
        amount: Number(liveCurrentReceipt?.amount) || 0,
        category: liveCurrentReceipt?.category || "Sundry items",
        label: liveCurrentReceipt?.label || "",
        frequency: liveCurrentReceipt?.recurrence?.frequency || "monthly",
        interval: Number(liveCurrentReceipt?.recurrence?.interval) || 1,
        unit: liveCurrentReceipt?.recurrence?.unit || "months",
        durationType: liveCurrentReceipt?.recurrence?.durationType || "ongoing",
        maxOccurrences: liveCurrentReceipt?.recurrence?.maxOccurrences || null,
        endDate: liveCurrentReceipt?.recurrence?.endDate || null,
        nextDueDate: null,
        entries: liveCurrentReceipt ? [liveCurrentReceipt] : [],
      }
    );
  }, [allReceipts, isRecurringEntry, liveCurrentReceipt, recurringExpenses, recurringGroupKey]);

  const [toastVisible, setToastVisible] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const toastOpacity = useRef(new Animated.Value(0)).current;

  const showToast = (message) => {
    setToastMessage(message);
    setToastVisible(true);
    toastOpacity.setValue(0);
    Animated.sequence([
      Animated.timing(toastOpacity, { toValue: 1, duration: 300, useNativeDriver: true }),
      Animated.delay(2000),
      Animated.timing(toastOpacity, { toValue: 0, duration: 400, useNativeDriver: true }),
    ]).start(() => setToastVisible(false));
  };

  // VAT helper used by hook as well as local logic
  const computeVat = (grossStr, rateStr) => {
    const gross = parseFloat(grossStr);
    const rate = parseFloat(rateStr);
    if (!isFinite(gross) || !isFinite(rate)) return "";
    const net = gross / (1 + rate / 100);
    const vat = gross - net;
    return vat.toFixed(2);
  };

  const beginPickerHold = (text = "Opening image options…") => {
    setPickerBusyText(text);
    setIsPickerBusy(true);
  };

  const endPickerHold = () => {
    setIsPickerBusy(false);
  };

  // OCR state and helpers provided by shared hook
  const {
    preview,
    ocrResult,
    acceptFlags,
    ocrLoading,
    ocrModalVisible,
    isNewImageSession,
    ensureFileFromAsset,
    openOcrModal,
    runOcr,
    toggleAccept,
    applyAcceptedValues,
    deleteCurrentImage,
    handleCancelModal,
    handleImagePicked,
    setOcrModalVisible,
    setPreview,
    setOcrResult,
    setAcceptFlags,
    setIsNewImageSession,
  } = useReceiptOcr({ computeVat });
  // ===== Fullscreen viewer =====
  const [fullScreenImage, setFullScreenImage] = useState(null);
  const [imageContainerWidth, setImageContainerWidth] = useState(0);
  const [imageContainerHeight, setImageContainerHeight] = useState(heroExpandedHeight);
  const [imageAnnotationsByUrl, setImageAnnotationsByUrl] = useState({});
  const [annotateImages, setAnnotateImages] = useState(true);

  useEffect(() => {
    let active = true;
    const loadAnnotateImages = () => {
      getAnnotateImages()
        .then((enabled) => {
          if (active) setAnnotateImages(enabled);
        })
        .catch(() => {
          if (active) setAnnotateImages(true);
        });
    };

    loadAnnotateImages();
    const unsubscribeFocus = navigation.addListener("focus", loadAnnotateImages);
    return () => {
      active = false;
      unsubscribeFocus?.();
    };
  }, [navigation]);

  // ===== VAT rate options from categories_meta =====
  const deriveVatRateItems = () => {
    const unique = Array.from(
      new Set(
        (categories_meta || [])
          .map((c) => c?.vatRate)
          .filter((r) => r !== undefined && r !== null && !Number.isNaN(r))
      )
    ).sort((a, b) => Number(a) - Number(b));
    return unique.map((r) => ({ label: `${r}%`, value: String(r) }));
  };
  const [vatRateOpen, setVatRateOpen] = useState(false);
  const [vatRateItems, setVatRateItems] = useState(deriveVatRateItems());

  const flatListRef = useRef(null);

  const scrollRef = useRef(null);
  const isFormScrollActiveRef = useRef(false);

  const categoryWrapperRef = useRef(null);

  const [categoryY, setCategoryY] = useState(0);
  const markDebugEvent = (label) => {
    setDebugLastEvent(`${new Date().toLocaleTimeString()} ${label}`);
  };

  const detailSwipeResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onPanResponderTerminationRequest: () => true,
        onShouldBlockNativeResponder: () => false,
        onPanResponderGrant: () => {
          setDebugPanState("active");
          markDebugEvent("pan grant");
        },
        onPanResponderTerminate: () => {
          setDebugPanState("terminated");
          markDebugEvent("pan terminate");
        },
        onMoveShouldSetPanResponder: (_, gestureState) => {
          if (editableReceiptList.length <= 1) return false;
          if (isFormScrollActiveRef.current) return false;
          if (categoryModalVisible || vatRateOpen) return false;
          const { dx, dy } = gestureState;
          const shouldSet = Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy) * 1.8;
          if (shouldSet) {
            setDebugPanState("captured");
            markDebugEvent(`pan capture dx=${Math.round(dx)} dy=${Math.round(dy)}`);
          }
          return shouldSet;
        },
        onPanResponderRelease: (_, gestureState) => {
          const { dx, dy } = gestureState;
          setDebugPanState("released");
          markDebugEvent(`pan release dx=${Math.round(dx)} dy=${Math.round(dy)}`);
          if (editableReceiptList.length <= 1) return;
          if (Math.abs(dx) < 72 || Math.abs(dx) < Math.abs(dy) * 1.2) return;

          Keyboard.dismiss();
          setCategoryModalVisible(false);
          setVatRateOpen(false);

          if (dx < 0) {
            setCurrentIndex((prev) => Math.min(prev + 1, editableReceiptList.length - 1));
          } else {
            setCurrentIndex((prev) => Math.max(prev - 1, 0));
          }
        },
      }),
    [editableReceiptList.length, categoryModalVisible, vatRateOpen],
  );

  useEffect(() => {
    if (!currentReceipt) return;
    setAmount(
      formatMoneyInput(currentReceipt?.amount),
    );
    setVatAmount(
      formatMoneyInput(currentReceipt?.vatAmount),
    );
    setVatRate(
      currentReceipt?.vatRate != null ? String(currentReceipt.vatRate) : "",
    );
    setVatAmountEdited(
      currentReceipt?.vatAmount != null && currentReceipt?.vatAmount !== "",
    );
    setSelectedDate(
      currentReceipt?.date ? new Date(currentReceipt.date) : new Date(),
    );
    setSelectedCategory(currentReceipt?.category || "");
    setLabel(currentReceipt?.label || "");
    setImages((currentReceipt?.images || []).map((url) => ({ uri: url })));
    setImageAnnotationsByUrl(currentReceipt?.imageAnnotations || {});
  }, [currentReceipt?.id]);

  const applyEditedReceiptImage = React.useCallback((editedImage, editedImageIndex = 0) => {
    if (!editedImage) return;
    setImages((prev) => {
      const next = [...prev];
      if (editedImageIndex >= 0 && editedImageIndex < next.length) {
        next[editedImageIndex] = editedImage;
      }
      return next;
    });
    showToast("Photo updated");
  }, []);

  // Handle edited image returned from ReceiptCropScreen
  useEffect(() => {
    const editedImage = route?.params?.editedImage;
    if (!editedImage) return;
    const editedImageIndex = route?.params?.editedImageIndex ?? 0;
    applyEditedReceiptImage(editedImage, editedImageIndex);
    navigation.setParams({ editedImage: undefined, editedImageIndex: undefined });
  }, [route?.params?.editedImage, applyEditedReceiptImage]);

  // ===== helpers =====
  // computeVat defined earlier to satisfy hook dependency
  // Auto-calc VAT when amount/rate present but vatAmount not manually overridden
  useEffect(() => {
    if (!vatAmountEdited && amount && vatRate) {
      setVatAmount(computeVat(amount, vatRate));
    }
  }, [amount, vatRate, vatAmountEdited]);

  // Seed rate from category on mount if blank (use existing category)
  useEffect(() => {
    if (!vatRate && selectedCategory) {
      const cat = categories_meta.find((c) => c.name === selectedCategory);
      const r = cat?.vatRate;
      if (r !== undefined && r !== null && !Number.isNaN(r)) {
        const rStr = String(r);
        setVatRate(rStr);
        // include in the dropdown items if missing
        setVatRateItems((prev) => {
          const has = prev.some((it) => it.value === rStr);
          return has
            ? prev
            : [...prev, { label: `${r}%`, value: rStr }].sort(
                (a, b) => Number(a.value) - Number(b.value)
              );
        });
        if (!vatAmountEdited && amount) {
          setVatAmount(computeVat(amount, rStr));
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dismissOcrCheckboxTip = async () => {
    setShowOcrCheckboxTip(false);
    const user = auth.currentUser;
    if (!user) return;

    try {
      const userRef = doc(db, "users", user.uid);
      await setDoc(userRef, { hasSeenOcrCheckboxTip: true }, { merge: true });
    } catch (error) {
      console.log("Error updating OCR checkbox tooltip status:", error);
    }
  };

  useEffect(() => {
    if (!ocrModalVisible || ocrLoading) return;

    let isActive = true;

    const checkOcrCheckboxTipStatus = async () => {
      const user = auth.currentUser;
      if (!user) {
        if (isActive) setShowOcrCheckboxTip(true);
        return;
      }

      try {
        const userRef = doc(db, "users", user.uid);
        const userSnap = await getDoc(userRef);
        if (isActive) {
          setShowOcrCheckboxTip(!userSnap.data()?.hasSeenOcrCheckboxTip);
        }
      } catch (error) {
        console.log("Error fetching OCR checkbox tooltip status:", error);
        if (isActive) setShowOcrCheckboxTip(true);
      }
    };

    checkOcrCheckboxTipStatus();

    return () => {
      isActive = false;
    };
  }, [ocrModalVisible, ocrLoading]);

  useEffect(() => {
    const shrinkHero = () => {
      setDebugKeyboardState("visible");
      markDebugEvent("keyboard show");
      Animated.timing(heroHeightAnim, {
        toValue: heroCollapsedHeight,
        duration: 220,
        useNativeDriver: false,
      }).start();
    };

    const expandHero = () => {
      setDebugKeyboardState("hidden");
      markDebugEvent("keyboard hide");
      Animated.timing(heroHeightAnim, {
        toValue: heroExpandedHeight,
        duration: 220,
        useNativeDriver: false,
      }).start();
    };

    const showSub = Keyboard.addListener("keyboardDidShow", shrinkHero);
    const hideSub = Keyboard.addListener("keyboardDidHide", expandHero);
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [heroCollapsedHeight, heroExpandedHeight, heroHeightAnim]);

  useEffect(() => {
    setImageContainerHeight(heroExpandedHeight);
    Animated.timing(heroHeightAnim, {
      toValue: heroExpandedHeight,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [heroExpandedHeight, heroHeightAnim]);

  // ✅ Safe navigate back
  const safeNavigateToExpenses = () => {
    Keyboard.dismiss();
    setCategoryModalVisible(false);
    setDatePickerVisibility(false);
    requestAnimationFrame(() => {
      InteractionManager.runAfterInteractions(() => {
        navigation.reset({
          index: 0,
          routes: [
            {
              name: "MainTabs",
              state: {
                routes: [{ name: "Expenses" }],
              },
            },
          ],
        });
      });
    });
  };

  // OCR utilities are provided by the hook; no local helper needed here.

  // handleCancelModal provided by hook
  const pickImageOption = () => {
    beginPickerHold("Opening image options…");
    requestAnimationFrame(() => {
      Alert.alert(
        "Add Image",
        "Choose an option",
        [
          {
            text: "Camera",
            onPress: async () => {
              try {
                beginPickerHold("Opening camera…");

                if (Platform.OS === "android") {
                  const granted = await PermissionsAndroid.request(
                    PermissionsAndroid.PERMISSIONS.CAMERA,
                    {
                      title: "Camera Permission",
                      message:
                        "Express Accounts needs camera access to scan receipts.",
                      buttonPositive: "OK",
                    }
                  );

                  if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
                    endPickerHold();
                    Alert.alert(
                      "Permission Denied",
                      "Camera access is required."
                    );
                    return;
                  }
                }

                requestAnimationFrame(() => {
                  ImagePicker.launchCamera(
                    { mediaType: "photo", includeBase64: false, quality: 0.9 },
                    (res) => handleImagePickedWrapper(res)
                  );
                });
              } catch (err) {
                endPickerHold();
                console.warn(err);
              }
            },
          },
          {
            text: "Gallery",
            onPress: () => {
              beginPickerHold("Opening gallery…");
              requestAnimationFrame(() => {
                ImagePicker.launchImageLibrary(
                  {
                    mediaType: "photo",
                    includeBase64: false,
                    selectionLimit: 1,
                    quality: 0.9,
                  },
                  (res) => handleImagePickedWrapper(res)
                );
              });
            },
          },
          { text: "Cancel", style: "cancel" },
        ],
        { cancelable: true }
      );
      setTimeout(() => endPickerHold(), 140);
    });
  };

  // wrapper that delegates to hook version
  const handleImagePickedWrapper = async (response) => {
    if (response?.didCancel || !response?.assets?.length) {
      endPickerHold();
      return;
    }
    beginPickerHold("Processing receipt…");
    try {
      const { assets: adjusted, anyAdjusted, message } = await autoAdjustImages(response.assets, { kind: "receipt" });
      if (anyAdjusted) showToast(message);
      await handleImagePicked({ ...response, assets: adjusted }, setImages);
    } finally {
      endPickerHold();
    }
  };

  // ===== SAVE CHANGES =====
  const saveChanges = async () => {
    try {
      if (!amount || parseFloat(amount) <= 0 || !selectedCategory) {
        Alert.alert("Invalid Input", "Please fill in all fields correctly.");
        return;
      }

      triggerHaptic("selection").catch(() => {});

      setIsUploading(true);

      const storage = getStorage();

      const currentUrls = new Set(
        images.filter((i) => i.uri.startsWith("http")).map((i) => i.uri)
      );

      const removedUrls = [...originalUrls].filter((u) => !currentUrls.has(u));

      for (const url of removedUrls) {
        try {
          const fileRef = ref(storage, url);
          await deleteObject(fileRef);
        } catch (err) {
          console.warn("Could not delete from storage:", url, err?.message);
        }
      }

      const uploadedImageUrls = [];
      const nextImageAnnotations = {};

      for (let img of images) {
        if (img.uri.startsWith("http")) {
          uploadedImageUrls.push(img.uri);
          if (imageAnnotationsByUrl?.[img.uri]) {
            nextImageAnnotations[img.uri] = imageAnnotationsByUrl[img.uri];
          }
        } else {
          const storageRef = ref(
            storage,
            `receipts/${currentReceipt.userId}/${Date.now()}-${Math.random()
              .toString(36)
              .substring(7)}.jpg`
          );
          const response = await fetch(img.uri);
          const blob = await response.blob();
          await uploadBytes(storageRef, blob);
          const downloadURL = await getDownloadURL(storageRef);
          uploadedImageUrls.push(downloadURL);
        }
      }

      const hasAnnotations = Object.keys(nextImageAnnotations).length > 0;

      await updateDoc(doc(db, "receipts", currentReceipt.id), {
        amount: parseFloat(amount),
        date: selectedDate.toISOString(),
        category: selectedCategory,
        label: label.trim(),
        vatAmount: vatEnabled ? (vatAmount ? parseFloat(vatAmount) : null) : null,
        vatRate: vatEnabled ? (vatRate ? parseFloat(vatRate) : null) : null,
        images: uploadedImageUrls,
        imageAnnotations: hasAnnotations ? nextImageAnnotations : null,
      });

      triggerHaptic("success").catch(() => {});

      setIsUploading(false);
      safeNavigateToExpenses();
    } catch (err) {
      console.error("Update failed:", err);
      setIsUploading(false);
      Alert.alert("Error", "Could not update receipt");
    }
  };

    // ------- date & image picking -------
    const showDatePicker = () => setDatePickerVisibility(true);
    const hideDatePicker = () => {
      setDatePickerVisibility(false);
    };
  
    const handleConfirmDate = (date) => {
      // 1. Hide the picker first
      hideDatePicker();
  
      // 2. Wrap the value setting in a tiny delay to let
      // the Android native bridge finish dismissing the modal
      setTimeout(() => {
        setSelectedDate(date);

        const previousFinancialYearThreshold = getCurrentYearAprilSix(new Date());
        if (date < previousFinancialYearThreshold) {
          Alert.alert(
            "Check date",
            "This date appears to be in a previous financial year. Please verify your selection."
          );
        }
      }, 100);
    };

  const deleteReceipt = async () => {
    if (isRecurringEntry && recurringSeries) {
      Alert.alert(
        "Delete Recurring Expense",
        "This entry is part of a recurring expense. Would you like to delete only this entry, or end the recurring schedule?",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "This entry only",
            style: "destructive",
            onPress: async () => {
              await deleteDoc(doc(db, "receipts", liveCurrentReceipt.id));
              safeNavigateToExpenses();
            },
          },
          {
            text: "End / Delete recurring…",
            onPress: () => setDeleteRecurringModalVisible(true),
          },
        ],
      );
      return;
    }

    Alert.alert("Confirm", "Are you sure you want to delete this receipt?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          await deleteDoc(doc(db, "receipts", receipt.id));
          safeNavigateToExpenses();
        },
      },
    ]);
  };

  const confirmRemoveImage = (onConfirm) => {
    Alert.alert("Remove Image", "Are you sure you want to remove this image?", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: onConfirm },
    ]);
  };

  const isReceiptFormValid =
    selectedCategory &&
    amount.trim().length > 0 &&
    (!vatEnabled || (
      vatAmount.trim().length > 0 &&
      vatRate.trim().length > 0 &&
      !Number.isNaN(parseFloat(vatAmount)) &&
      !Number.isNaN(parseFloat(vatRate))
    )) &&
    !Number.isNaN(parseFloat(amount));
  const isCategoryValid = Boolean(selectedCategory);
  const isReceiptDirty = useMemo(() => {
    if (!currentReceipt) return false;
    const currentImageUris = images.map((image) => image.uri).join("|");
    const originalImageUris = (currentReceipt.images || []).join("|");
    return (
      amount !== formatMoneyInput(currentReceipt.amount) ||
      vatAmount !== formatMoneyInput(currentReceipt.vatAmount) ||
      vatRate !== (currentReceipt.vatRate != null ? String(currentReceipt.vatRate) : "") ||
      selectedDate.toISOString() !== (currentReceipt.date || "") ||
      selectedCategory !== (currentReceipt.category || "") ||
      label !== (currentReceipt.label || "") ||
      currentImageUris !== originalImageUris
    );
  }, [amount, currentReceipt, images, label, selectedCategory, selectedDate, vatAmount, vatRate]);

  const buildPercentOverlay = (frame, containerW = imageContainerWidth, containerH = imageContainerHeight || heroExpandedHeight) => {
    const naturalW = frame?.imageW;
    const naturalH = frame?.imageH;
    if (!frame || !naturalW || !naturalH || !containerW || !containerH) return null;

    const scale = Math.min(containerW / naturalW, containerH / naturalH);
    const renderedW = naturalW * scale;
    const renderedH = naturalH * scale;
    const offsetX = (containerW - renderedW) / 2;
    const offsetY = (containerH - renderedH) / 2;
    const PAD = 8;

    const left = frame.left * scale + offsetX - PAD;
    const top = frame.top * scale + offsetY - PAD;
    const rawWidth = frame.width * scale + PAD * 2;
    const width = Math.max(rawWidth, ANNOTATION_MIN_BOX_WIDTH);
    const height = Math.max(frame.height * scale + PAD * 2, ANNOTATION_MIN_BOX_HEIGHT);

    const clampedLeft = Math.max(0, Math.min(left, containerW - width));
    const clampedTop = Math.max(0, Math.min(top, containerH - height));
    const toPct = (value, total) => `${Math.max(0, (value / total) * 100).toFixed(4)}%`;

    return {
      left: toPct(clampedLeft, containerW),
      top: toPct(clampedTop, containerH),
      width: toPct(width, containerW),
      height: toPct(height, containerH),
    };
  };

  const getImageCanvasHeight = (annotationData, item) => {
    const containerH = imageContainerHeight || heroExpandedHeight;
    const naturalW = annotationData?.imageW || item?.width;
    const naturalH = annotationData?.imageH || item?.height;
    if (!imageContainerWidth || !naturalW || !naturalH) return containerH;
    return Math.max(containerH, imageContainerWidth * (naturalH / naturalW));
  };

  const imagePageScrollRefs = useRef({});

  const focusScrollOnAnnotations = React.useCallback(
    (index, annotationData, item, animated = true) => {
      const scroller = imagePageScrollRefs.current?.[index];
      if (!scroller || !annotationData || !imageContainerWidth) return;
      const containerH = imageContainerHeight || heroExpandedHeight;
      const naturalW = annotationData.imageW || item?.width;
      const naturalH = annotationData.imageH || item?.height;
      if (!naturalW || !naturalH || !containerH) return;

      const activeFrames = ANNOTATIONS.filter(
        ({ key }) => (key !== "vat" || vatAnnotationsEnabled) && annotationData[key],
      ).map(({ key }) => annotationData[key]);
      if (!activeFrames.length) return;

      const canvasH = Math.max(containerH, imageContainerWidth * (naturalH / naturalW));
      if (canvasH <= containerH + 2) return;

      const scale = Math.min(imageContainerWidth / naturalW, canvasH / naturalH);
      const renderedH = naturalH * scale;
      const offsetY = (canvasH - renderedH) / 2;

      const minTop = Math.min(...activeFrames.map((f) => f.top * scale + offsetY - 28));
      const maxBottom = Math.max(
        ...activeFrames.map((f) => (f.top + f.height) * scale + offsetY + 16),
      );

      let idealY;
      if (maxBottom - minTop <= containerH) {
        idealY = (minTop + maxBottom) / 2 - containerH / 2;
      } else if (annotationData.amount) {
        const amt = annotationData.amount;
        const amtCenter = (amt.top + amt.height / 2) * scale + offsetY;
        idealY = amtCenter - containerH / 2;
      } else {
        idealY = minTop - 16;
      }

      const maxScrollY = Math.max(0, canvasH - containerH);
      const targetY = Math.max(0, Math.min(idealY, maxScrollY));
      scroller.scrollTo?.({ y: targetY, animated });
    },
    [heroExpandedHeight, imageContainerHeight, imageContainerWidth, vatAnnotationsEnabled],
  );

  useEffect(() => {
    if (!images.length || !imageContainerWidth) return;
    images.forEach((img, idx) => {
      const ann = imageAnnotationsByUrl?.[img.uri];
      if (ann) {
        setTimeout(() => focusScrollOnAnnotations(idx, ann, img, true), 80);
      }
    });
  }, [images, imageAnnotationsByUrl, imageContainerWidth, focusScrollOnAnnotations]);

  const openFullScreenImage = (item, annotationData = null, index = 0) => {
    setFullScreenImage({ uri: item.uri, item, index, annotationData });
  };

  const toggleAnnotateImages = async () => {
    const nextValue = !annotateImages;
    setAnnotateImages(nextValue);
    await saveAnnotateImages(nextValue);
  };

  const showMainAnnotationToggle = images.some((image) => {
    const annotationData = imageAnnotationsByUrl?.[image.uri];
    return annotationData && ANNOTATIONS.some(
      ({ key }) => (key !== "vat" || vatAnnotationsEnabled) && annotationData[key],
    );
  });

  const renderAnnotatedZoomImage = (props) => {
    const annotationData = annotateImages ? fullScreenImage?.annotationData : null;
    const imageStyle = props?.style || {};
    const width = Number(imageStyle.width) || Dimensions.get("window").width;
    const height = Number(imageStyle.height) || Dimensions.get("window").height;

    return (
      <View style={[imageStyle, { position: "relative" }]}> 
        <Image {...props} style={imageStyle} resizeMode="contain" />
        {annotationData ? (
          <View style={localStyles.annotationOverlay} pointerEvents="none">
            {ANNOTATIONS.filter(({ key }) => (key !== "vat" || vatAnnotationsEnabled) && annotationData[key]).map(({ key, label, color }) => {
              const frame = annotationData[key];
              const overlayBox = buildPercentOverlay(
                { ...frame, imageW: annotationData.imageW, imageH: annotationData.imageH },
                width,
                height,
              );
              if (!overlayBox) return null;
              return (
                <View key={`zoom-${key}`} style={[localStyles.annBox, { ...overlayBox, borderColor: color }]}> 
                  <View style={[localStyles.annChip, { backgroundColor: color }]}> 
                    <Text style={localStyles.annChipText} numberOfLines={1}>{label}</Text>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView
      style={[ReceiptStyles.safeArea, localStyles.safeAreaLight]}
      edges={["left", "right"]}
    >
      <View style={[localStyles.header, { paddingTop: Math.max(insets.top + 10, 24) }]}>
        <TouchableOpacity
          onPress={safeNavigateToExpenses}
          style={localStyles.headerBtn}
          activeOpacity={0.8}
        >
          <Text style={localStyles.headerBtnText}>‹ Back</Text>
        </TouchableOpacity>
        <Text style={localStyles.headerTitle}>Edit Receipt</Text>
        {editableReceiptList.length > 1 ? (
          <Text style={localStyles.indexPill}>{`${currentIndex + 1}/${editableReceiptList.length}`}</Text>
        ) : null}
        <View style={localStyles.headerBtn} />
      </View>

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
      <TouchableWithoutFeedback
        onPress={Keyboard.dismiss}
        accessible={false}
        disabled={DEBUG_DISABLE_KEYBOARD_DISMISS_WRAPPER}
      >
      <View style={{ flex: 1 }}>
      {/* Fixed image panel */}
      <Animated.View
        style={[localStyles.imageSection, { height: heroHeightAnim }]}
        onLayout={(e) => {
          setImageContainerWidth(e.nativeEvent.layout.width);
          setImageContainerHeight(e.nativeEvent.layout.height);
        }}
        {...(editableReceiptList.length > 1 ? detailSwipeResponder.panHandlers : {})}
      >
        {imageContainerWidth > 0 ? (
          <ScrollView
            ref={flatListRef}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            style={{ width: imageContainerWidth }}
          >
            {images.map((item, index) => {
              const annotationData = annotateImages ? imageAnnotationsByUrl?.[item.uri] : null;
              const canvasHeight = getImageCanvasHeight(annotationData, item);
              return (
              <View key={String(index)} style={{ position: "relative" }}>
                <View style={[localStyles.carouselPage, { width: imageContainerWidth }]}> 
                  <ScrollView
                    ref={(el) => {
                      imagePageScrollRefs.current[index] = el;
                    }}
                    nestedScrollEnabled
                    showsVerticalScrollIndicator={false}
                    style={localStyles.imagePageScroller}
                    contentContainerStyle={{ minHeight: imageContainerHeight || heroExpandedHeight }}
                  >
                    <TouchableOpacity
                      activeOpacity={0.9}
                      onPress={() => openFullScreenImage(item, annotationData, index)}
                      style={{ width: imageContainerWidth, height: canvasHeight, position: "relative" }}
                    >
                      <Image
                        source={{ uri: item.uri }}
                        style={{ width: imageContainerWidth, height: canvasHeight }}
                        resizeMode="contain"
                        onLoad={() => {
                          if (annotationData) {
                            focusScrollOnAnnotations(index, annotationData, item, false);
                          }
                        }}
                      />
                      {annotationData ? (
                        <View style={localStyles.annotationOverlay} pointerEvents="none">
                          {ANNOTATIONS.filter(({ key }) => (key !== "vat" || vatAnnotationsEnabled) && annotationData[key]).map(({ key, label, color }) => {
                            const frame = annotationData[key];
                            const overlayBox = buildPercentOverlay(
                              { ...frame, imageW: annotationData.imageW, imageH: annotationData.imageH },
                              imageContainerWidth,
                              canvasHeight,
                            );
                            if (!overlayBox) return null;
                            return (
                              <View key={`${item.uri}-${key}`} style={[localStyles.annBox, { ...overlayBox, borderColor: color }]}> 
                                <View style={[localStyles.annChip, { backgroundColor: color }]}> 
                                  <Text style={localStyles.annChipText} numberOfLines={1}>{label}</Text>
                                </View>
                              </View>
                            );
                          })}
                        </View>
                      ) : null}
                    </TouchableOpacity>
                  </ScrollView>
                </View>
                <TouchableOpacity
                  style={[localStyles.carouselRemoveBtn, { right: 44 }]}
                  accessibilityRole="button"
                  accessibilityLabel="Rotate or crop photo"
                  onPress={() =>
                    navigation.navigate("ReceiptCrop", {
                      image: item,
                      imageIndex: index,
                      targetScreen: route.name,
                      onApply: applyEditedReceiptImage,
                    })
                  }
                >
                  <Ionicons name="crop-outline" size={17} color="#fff" />
                </TouchableOpacity>
                <TouchableOpacity
                  style={localStyles.carouselRemoveBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Delete image"
                  onPress={() =>
                    confirmRemoveImage(() => {
                      setImages((prev) => prev.filter((_, imageIndex) => imageIndex !== index));
                    })
                  }
                >
                  <Ionicons name="trash-outline" size={17} color="#fff" />
                </TouchableOpacity>
              </View>
              );
            })}
            <View style={[localStyles.carouselPage, { width: imageContainerWidth }]}>
              <TouchableOpacity style={localStyles.carouselAddBtn} onPress={pickImageOption}>
                <Text style={ReceiptStyles.plus}>+</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        ) : null}
        {showMainAnnotationToggle ? (
          <TouchableOpacity
            style={[
              localStyles.mainAnnotationToggleButton,
              !annotateImages ? localStyles.mainAnnotationToggleButtonOff : null,
            ]}
            onPress={toggleAnnotateImages}
            accessibilityRole="switch"
            accessibilityState={{ checked: annotateImages }}
            accessibilityLabel="Toggle annotations"
          >
            <Ionicons name={annotateImages ? "scan" : "scan-outline"} size={18} color="#fff" />
          </TouchableOpacity>
        ) : null}
      </Animated.View>

      <KeyboardAwareScrollView
        ref={scrollRef}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: 160 }}
        enableOnAndroid={true}
        enableAutomaticScroll={false}
        keyboardShouldPersistTaps="always"
        extraScrollHeight={0}
        style={{ marginTop: 8 }}
        onScrollBeginDrag={() => {
          isFormScrollActiveRef.current = true;
          setDebugScrollState("dragging");
          markDebugEvent("scroll begin drag");
        }}
        onScrollEndDrag={() => {
          isFormScrollActiveRef.current = false;
          setDebugScrollState("idle");
          markDebugEvent("scroll end drag");
        }}
        onMomentumScrollBegin={() => {
          isFormScrollActiveRef.current = true;
          setDebugScrollState("momentum");
          markDebugEvent("scroll momentum begin");
        }}
        onMomentumScrollEnd={() => {
          isFormScrollActiveRef.current = false;
          setDebugScrollState("idle");
          markDebugEvent("scroll momentum end");
        }}
      >
        <View
          style={[
            ReceiptStyles.container,
            {
              justifyContent: "flex-start",
              paddingTop: 10,
              paddingBottom: 200,
              paddingHorizontal: 12,
            },
          ]}
        >
          <View
            style={[
              ReceiptStyles.borderContainer,
              {
                paddingVertical: 12,
                paddingHorizontal: 12,
                borderRadius: 16,
                borderWidth: 3,
              },
            ]}
          >
            <View style={localStyles.amountDateRow}>
              <View style={localStyles.amountDateField}>
                <Text style={[ReceiptStyles.label, localStyles.labelAligned]}>
                  Amount:
                </Text>
                <View
                  style={[
                    ReceiptStyles.inputRow,
                    localStyles.currencyField,
                  ]}
                >
                  <View style={localStyles.currencyWrapper}>
                    <Text style={localStyles.currencyInside}>£</Text>
                  </View>
                  <TextInput
                    style={[
                      ReceiptStyles.input,
                      localStyles.inputAligned,
                      localStyles.inputWithCurrency,
                      { height: 42 },
                    ]}
                    keyboardType="decimal-pad"
                    value={amount}
                    onChangeText={(v) => {
                      setAmount(v);
                      if (!vatAmountEdited && v && vatRate) {
                        setVatAmount(computeVat(v, vatRate));
                      }
                    }}
                    onFocus={() => {
                      Animated.timing(heroHeightAnim, {
                        toValue: heroCollapsedHeight,
                        duration: 220,
                        useNativeDriver: false,
                      }).start();
                    }}
                  />
                </View>
              </View>

              <View
                style={localStyles.amountDateField}
                pointerEvents={vatRateOpen ? "none" : "auto"}
              >
                <Text style={[ReceiptStyles.label, localStyles.labelAligned]}>
                  Date:
                </Text>
                <TouchableOpacity
                  style={[ReceiptStyles.dateButton, { height: 42, marginHorizontal: 0 }]}
                  onPress={showDatePicker}
                >
                  <Text style={ReceiptStyles.dateText}>
                    {formatDate(selectedDate)}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>

            <View
              ref={categoryWrapperRef}
              collapsable={false} // CRITICAL for Android measurement
              style={[localStyles.fieldGroup, { zIndex: 1000 }]}
            >
              {/* Category */}
              <Text
                style={[ReceiptStyles.label, localStyles.labelAligned]}
                onLayout={(event) => setCategoryY(event.nativeEvent.layout.y)}
              >
                Category:
              </Text>
              <TouchableOpacity
                style={[
                  ReceiptStyles.dateButton,
                  { height: 42, marginHorizontal: 0 },
                  isCategoryValid
                    ? localStyles.validFieldInput
                    : localStyles.invalidFieldInput,
                ]}
                onPress={() => setCategoryModalVisible(true)}
              >
                <Text
                  style={[
                    ReceiptStyles.dateText,
                    !selectedCategory && { color: Colors.textSecondary },
                  ]}
                >
                  {selectedCategory || "Select a category..."}
                </Text>
              </TouchableOpacity>
            </View>

            {vatEnabled ? (
              <View style={localStyles.fieldGroup}>
              <View
                style={[
                  ReceiptStyles.vatRow,
                  localStyles.vatRowAligned,
                  { zIndex: 2000, elevation: 5 },
                ]}
              >
                {/* VAT Amount Column */}
                <View style={ReceiptStyles.vatColLeft}>
                  <Text style={[ReceiptStyles.label, localStyles.labelAligned, { fontSize: 13 }]}>VAT Amount:</Text>
                  <View
                    style={[ReceiptStyles.inputRow, localStyles.currencyField]}
                  >
                    <View style={localStyles.currencyWrapper}>
                      <Text style={localStyles.currencyInside}>£</Text>
                    </View>
                    <TextInput
                      style={[
                        ReceiptStyles.vatInput,
                        localStyles.vatInputWithCurrency,
                        { height: 42 },
                      ]}
                      keyboardType="decimal-pad"
                      placeholder="0.00"
                      placeholderTextColor={Colors.textSecondary}
                      value={vatAmount}
                      onChangeText={(v) => {
                        setVatAmount(v);
                        const edited = v.trim().length > 0;
                        setVatAmountEdited(edited);
                        if (!edited && amount && vatRate) {
                          setVatAmount(computeVat(amount, vatRate));
                        }
                      }}
                      onBlur={() => {
                        if (!vatAmount.trim()) setVatAmountEdited(false);
                      }}
                      onFocus={() => {
                        Animated.timing(heroHeightAnim, {
                          toValue: heroCollapsedHeight,
                          duration: 220,
                          useNativeDriver: false,
                        }).start();
                      }}
                    />
                  </View>
                </View>

                {/* Rate Column */}
                <View style={ReceiptStyles.vatColRight}>
                  <Text style={[ReceiptStyles.label, localStyles.labelAligned, { fontSize: 13 }]}>Rate (%):</Text>
                  <DropDownPicker
                    open={vatRateOpen}
                    value={vatRate}
                    items={vatRateItems}
                    setOpen={setVatRateOpen}
                    setValue={(set) => setVatRate(set(vatRate))}
                    setItems={setVatRateItems}
                    placeholder="Select"
                    style={{
                      backgroundColor: Colors.surface,
                      borderColor: "#2E9F46",
                      borderWidth: 1,
                      borderRadius: 5,
                      height: 42,
                      minHeight: 42,
                      paddingHorizontal: 8,
                    }}
                    dropDownContainerStyle={ReceiptStyles.vatRateDropdown}
                    containerStyle={{ marginTop: 0, height: 42 }}
                    zIndex={3000}
                    zIndexInverse={1000}
                    dropDownDirection="TOP"
                    listMode="SCROLLVIEW"
                    scrollViewProps={{ keyboardShouldPersistTaps: "always" }}
                    onChangeValue={(val) => {
                      const next = val ?? "";
                      setVatRate(next);
                      setVatAmountEdited(false);
                      if (next && amount) {
                        setVatAmount(computeVat(amount, next));
                      }
                    }}
                  />
                </View>
              </View>
              </View>
            ) : null}

            <DateTimePickerModal
              isVisible={isDatePickerVisible}
              mode="date"
              date={selectedDate}
              maximumDate={new Date()}
              onConfirm={handleConfirmDate}
              onCancel={hideDatePicker}
            />

            <View style={[localStyles.fieldGroup, localStyles.fieldTopSpacing]}>
              <Text style={[ReceiptStyles.label, localStyles.labelAligned]}>
                Label (optional):
              </Text>
              <TextInput
                style={[ReceiptStyles.input, localStyles.labelInputAligned, { height: 42 }]}
                value={label}
                onChangeText={setLabel}
                placeholder="An optional label"
                placeholderTextColor={Colors.textSecondary}
                onFocus={() => {
                  Animated.timing(heroHeightAnim, {
                    toValue: heroCollapsedHeight,
                    duration: 220,
                    useNativeDriver: false,
                  }).start();
                }}
              />
            </View>

            {isRecurringEntry && recurringSeries ? (
              <View style={localStyles.recurringBanner}>
                <View style={localStyles.recurringBannerHeader}>
                  <Ionicons name="repeat-outline" size={18} color={Colors.accent} />
                  <View style={{ flex: 1 }}>
                    <Text style={localStyles.recurringBannerTitle}>
                      Recurring Expense
                    </Text>
                    <Text style={localStyles.recurringBannerSub}>
                      {formatRecurrenceSummary(recurringSeries)}
                      {recurringSeries.isLegacy && !recurringSeries.hasRule
                        ? " (schedule already ended)"
                        : recurringSeries.active
                          ? " · Active schedule"
                          : " · Ended"}
                    </Text>
                  </View>
                </View>
                <TouchableOpacity
                  style={localStyles.recurringBannerBtn}
                  onPress={() => setDeleteRecurringModalVisible(true)}
                >
                  <Ionicons name="trash-outline" size={15} color="#b42318" />
                  <Text style={localStyles.recurringBannerBtnText}>
                    End / Delete Recurring Schedule…
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}

          </View>
        </View>
      </KeyboardAwareScrollView>
      </View>
      </TouchableWithoutFeedback>
      </KeyboardAvoidingView>

      <CategorySelector
        visible={categoryModalVisible}
        onClose={() => setCategoryModalVisible(false)}
        onSelect={(categoryName) => {
          setSelectedCategory(categoryName);
          setCategoryModalVisible(false);

          const cat = categories_meta.find((c) => c.name === categoryName);
          const r = cat?.vatRate;
          if (r !== undefined && r !== null && !Number.isNaN(r)) {
            const rStr = String(r);
            if (rStr !== vatRate) {
              setVatRate(rStr);
            }
            setVatRateItems((prev) => {
              const has = prev.some((it) => it.value === rStr);
              return has
                ? prev
                : [...prev, { label: `${r}%`, value: rStr }].sort(
                    (a, b) => Number(a.value) - Number(b.value),
                  );
            });
            if (!vatAmountEdited && amount) {
              setVatAmount(computeVat(amount, rStr));
            }
          }
        }}
        selectedCategory={selectedCategory}
      />

      <View
        style={[
          localStyles.bottomBar,
          {
            paddingBottom:
              Platform.OS === "android"
                ? Math.max(insets.bottom, 24)
                : Math.max(insets.bottom, 16),
          },
        ]}
      >
        <Button
          mode="outlined"
          onPress={deleteReceipt}
          textColor={Colors.accent}
          style={localStyles.bottomActionBtn}
        >
          Delete
        </Button>
        <Button
          mode="contained"
          onPress={isReceiptDirty ? saveChanges : safeNavigateToExpenses}
          buttonColor={Colors.accent}
          style={localStyles.bottomActionBtn}
          disabled={isReceiptDirty && !isReceiptFormValid}
        >
          {isReceiptDirty ? "Save" : "Close"}
        </Button>
      </View>

      {/* OCR Preview + Accept Modal */}
      <Modal
        visible={ocrModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => handleCancelModal(setImages)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={[ReceiptStyles.modalContent, { maxHeight: "90%" }]}>
            <Text style={ReceiptStyles.modalTitle}>Receipt Preview</Text>

            <ScrollView
              showsVerticalScrollIndicator
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingBottom: 12 }}
            >

            {preview?.uri ? (
              <View style={{ alignItems: "center" }}>
                <TouchableOpacity
                  style={{
                    alignSelf: "stretch",
                    opacity: ocrLoading ? 0.6 : 1,
                  }}
                  activeOpacity={0.7}
                  disabled={ocrLoading}
                  onPress={() => setFullScreenImage(preview)}
                >
                  <Image
                    source={{ uri: preview.uri }}
                    style={ReceiptStyles.modalImage}
                  />
                </TouchableOpacity>
                {ocrLoading && (
                  <Text style={ReceiptStyles.scanningText}>Scanning…</Text>
                )}
              </View>
            ) : null}

            {!ocrLoading && (
              <Text style={ReceiptStyles.fullscreenHint}>
                Tap image to view full screen
              </Text>
            )}

            {!ocrLoading && showOcrCheckboxTip && (
              <View style={localStyles.ocrTipWrapper}>
                <View style={localStyles.ocrTipBox}>
                  <Text style={localStyles.ocrTipText}>
                    You can edit these values in the next screen. Uncheck
                    any you immediately disagree with.
                  </Text>
                  <TouchableOpacity onPress={dismissOcrCheckboxTip}>
                    <Text style={localStyles.ocrTipDismiss}>Got it</Text>
                  </TouchableOpacity>
                </View>
                <View style={localStyles.ocrTipArrow} />
              </View>
            )}

            {!ocrLoading && (
              <>
                <View style={ReceiptStyles.ocrRow}>
                  <Checkbox
                    status={acceptFlags.amount ? "checked" : "unchecked"}
                    onPress={() => toggleAccept("amount")}
                    color={Colors.accent}
                    disabled={ocrResult?.amount == null}
                  />
                  <Text
                    style={[
                      ReceiptStyles.ocrLabel,
                      !acceptFlags.amount && ReceiptStyles.strike,
                    ]}
                  >
                    Amount:
                  </Text>
                  <Text
                    style={[
                      ReceiptStyles.ocrValue,
                      !acceptFlags.amount && ReceiptStyles.strike,
                    ]}
                  >
                    {ocrResult?.amount != null
                      ? formatCurrency(ocrResult.amount)
                      : "Not detected"}
                  </Text>
                </View>

                <View style={ReceiptStyles.ocrRow}>
                  <Checkbox
                    status={acceptFlags.date ? "checked" : "unchecked"}
                    onPress={() => toggleAccept("date")}
                    color={Colors.accent}
                    disabled={!ocrResult?.date}
                  />
                  <Text
                    style={[
                      ReceiptStyles.ocrLabel,
                      !acceptFlags.date && ReceiptStyles.strike,
                    ]}
                  >
                    Date:
                  </Text>
                  <Text
                    style={[
                      ReceiptStyles.ocrValue,
                      !acceptFlags.date && ReceiptStyles.strike,
                    ]}
                  >
                    {ocrResult?.date
                      ? formatDate(new Date(ocrResult.date))
                      : "Not detected"}
                  </Text>
                </View>

                <View style={ReceiptStyles.ocrRow}>
                  <Checkbox
                    status={acceptFlags.category ? "checked" : "unchecked"}
                    onPress={() => toggleAccept("category")}
                    color={Colors.accent}
                    disabled={!ocrResult?.categoryName}
                  />
                  <Text
                    style={[
                      ReceiptStyles.ocrLabel,
                      !acceptFlags.category && ReceiptStyles.strike,
                    ]}
                  >
                    Category:
                  </Text>
                  <Text
                    style={[
                      ReceiptStyles.ocrValue,
                      !acceptFlags.category && ReceiptStyles.strike,
                    ]}
                  >
                    {ocrResult?.categoryName ?? "Not detected"}
                  </Text>
                </View>

                {/* (Optional) Show OCR VAT if your extractor returns it */}
                {ocrResult?.vat ? (
                  <View style={ReceiptStyles.ocrRow}>
                    <Checkbox
                      status={acceptFlags.vat ? "checked" : "unchecked"}
                      onPress={() => toggleAccept("vat")}
                      color={Colors.accent}
                      disabled={
                        ocrResult?.vat?.value == null &&
                        ocrResult?.vat?.rate == null
                      }
                    />
                    <Text
                      style={[
                        ReceiptStyles.ocrLabel,
                        !acceptFlags.vat && ReceiptStyles.strike,
                      ]}
                    >
                      VAT:
                    </Text>
                    <Text
                      style={[
                        ReceiptStyles.ocrValue,
                        !acceptFlags.vat && ReceiptStyles.strike,
                      ]}
                    >
                      {ocrResult?.vat?.value != null
                        ? formatCurrency(ocrResult.vat.value)
                        : "—"}{" "}
                      (Rate {ocrResult?.vat?.rate ?? "Not detected"}%)
                    </Text>
                  </View>
                ) : null}

                <View style={ReceiptStyles.modalButtons}>
                  {!isNewImageSession && (
                    <Button
                      mode="outlined"
                      onPress={() =>
                        confirmRemoveImage(() => {
                          deleteCurrentImage(setImages);
                        })
                      }
                      textColor="#a60d49"
                    >
                      Delete Image
                    </Button>
                  )}
                  <Button
                    buttonColor={Colors.accent}
                    mode="contained"
                    onPress={() => handleCancelModal(setImages)}
                  >
                    Cancel
                  </Button>
                  <Button
                    buttonColor={Colors.accent}
                    mode="contained"
                    onPress={() =>
                      applyAcceptedValues({
                        setAmount,
                        setVatAmount,
                        setVatRate,
                        setSelectedDate,
                        setSelectedCategory,
                        vatAmountEdited,
                        amount,
                        vatRate,
                        setVatRateItems,
                      })
                    }
                  >
                    Accept
                  </Button>
                </View>
              </>
            )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Uploading overlay */}
      <Modal
        visible={isUploading || isPickerBusy}
        transparent
        animationType="fade"
        onRequestClose={() => {}}
      >
        <View style={ReceiptStyles.uploadOverlay}>
          <View style={ReceiptStyles.uploadCard}>
            <ActivityIndicator size="large" color="#a60d49" />
            <Text style={{ marginTop: 12, fontWeight: "600" }}>
              {isUploading ? "Uploading…" : pickerBusyText}
            </Text>
          </View>
        </View>
      </Modal>

      {/* Full-screen Image Modal */}
      <Modal
        visible={!!fullScreenImage}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setFullScreenImage(null)}
      >
        <ImageViewer
          imageUrls={[{ url: fullScreenImage?.uri }]}
          enableSwipeDown
          onSwipeDown={() => setFullScreenImage(null)}
          renderImage={renderAnnotatedZoomImage}
          backgroundColor="black"
        />

        <View style={ReceiptStyles.fullScreenCloseButtonWrapper}>
          <TouchableOpacity
            style={ReceiptStyles.fullScreenCloseButton}
            onPress={() => setFullScreenImage(null)}
          >
            <Text style={ReceiptStyles.fullScreenCloseText}>✕</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[
              ReceiptStyles.fullScreenEditButton,
              !fullScreenImage?.annotationData ? { right: 16 } : null,
            ]}
            accessibilityRole="button"
            accessibilityLabel="Rotate or crop photo"
            onPress={() => {
              const idx = fullScreenImage?.index ?? 0;
              const targetImg = images[idx] || fullScreenImage?.item || { uri: fullScreenImage?.uri };
              setFullScreenImage(null);
              navigation.navigate("ReceiptCrop", {
                image: targetImg,
                imageIndex: idx,
                targetScreen: route.name,
                onApply: applyEditedReceiptImage,
              });
            }}
          >
            <Ionicons name="crop-outline" size={20} color="#fff" />
          </TouchableOpacity>
          {fullScreenImage?.annotationData ? (
            <TouchableOpacity
              style={[
                ReceiptStyles.fullScreenAnnotationToggleButton,
                !annotateImages ? ReceiptStyles.fullScreenAnnotationToggleButtonOff : null,
              ]}
              onPress={toggleAnnotateImages}
              accessibilityRole="switch"
              accessibilityState={{ checked: annotateImages }}
              accessibilityLabel="Toggle annotations"
            >
              <Ionicons name={annotateImages ? "scan" : "scan-outline"} size={20} color="#fff" />
            </TouchableOpacity>
          ) : null}
        </View>
      </Modal>
      {toastVisible ? (
        <Animated.View style={[localStyles.toastContainer, { opacity: toastOpacity }]}>
          <Text style={localStyles.toastText}>{toastMessage}</Text>
        </Animated.View>
      ) : null}

      <DeleteRecurringModal
        visible={deleteRecurringModalVisible}
        onClose={() => setDeleteRecurringModalVisible(false)}
        series={recurringSeries}
        allReceipts={allReceipts}
        onCompleted={({ deletedEntries, deletedCount, deletedIds = [] }) => {
          if (deletedIds.includes(liveCurrentReceipt?.id)) {
            safeNavigateToExpenses();
            return;
          }
          const msg = deletedEntries
            ? `Recurring expense ended and ${deletedCount} ${deletedCount === 1 ? "entry" : "entries"} deleted.`
            : "Recurring expense schedule ended. This entry was kept.";
          Alert.alert("Updated", msg);
        }}
      />
    </SafeAreaView>
  );
}

const localStyles = StyleSheet.create({
  safeAreaLight: {
    backgroundColor: "#fff",
  },
  header: {
    backgroundColor: "#1C1C4E",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 14,
  },
  headerTitle: { color: "#fff", fontSize: 17, fontWeight: "700" },
  headerBtn: { width: 82, alignItems: "flex-start" },
  headerBtnText: { color: "#fff", fontWeight: "600", fontSize: 18 },
  indexPill: {
    position: "absolute",
    right: 54,
    top: 12,
    color: "#fff",
    fontSize: 12,
    fontWeight: "700",
    backgroundColor: "rgba(255,255,255,0.18)",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  imageSection: {
    height: HERO_EXPANDED_HEIGHT,
    overflow: "hidden",
    backgroundColor: "#000",
    borderBottomWidth: 1,
    borderBottomColor: "#333",
  },
  annotationOverlay: {
    ...StyleSheet.absoluteFillObject,
  },
  annBox: {
    position: "absolute",
    borderWidth: 2,
    borderRadius: 4,
    overflow: "visible",
    minWidth: ANNOTATION_MIN_BOX_WIDTH,
    minHeight: ANNOTATION_MIN_BOX_HEIGHT,
  },
  annChip: {
    position: "absolute",
    top: -18,
    left: 0,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 3,
    minWidth: 52,
  },
  annChipText: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 0,
  },
  carouselPage: {
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
  },
  carouselImage: {
    height: "100%",
  },
  imagePageScroller: {
    alignSelf: "stretch",
    flex: 1,
  },
  mainAnnotationToggleButton: {
    position: "absolute",
    top: 10,
    left: 10,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(166, 13, 73, 0.88)",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 50,
    elevation: 50,
  },
  mainAnnotationToggleButtonOff: {
    backgroundColor: "rgba(15,15,20,0.72)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.45)",
  },
  carouselAddBtn: {
    flex: 1,
    alignSelf: "stretch",
    justifyContent: "center",
    alignItems: "center",
  },
  carouselRemoveBtn: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "center",
    alignItems: "center",
  },
  carouselRemoveText: {
    color: "#fff",
    fontSize: 20,
    lineHeight: 20,
    fontWeight: "bold",
  },
  validFieldInput: {
    backgroundColor: "#fff",
    borderColor: "#2E9F46",
    borderWidth: 1,
  },
  invalidFieldInput: {
    backgroundColor: "#fff",
    borderColor: "#E06B6B",
    borderWidth: 1,
  },
  bottomBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: "#fff",
    borderTopWidth: 1,
    borderTopColor: "#e8e8e8",
  },
  bottomActionBtn: {
    flex: 1,
  },
  amountDateRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 8,
  },
  amountDateField: {
    flex: 1,
  },
  labelAligned: {
    marginLeft: 10,
    fontSize: 13,
    marginBottom: 1,
  },
  fieldRow: {
    marginHorizontal: 10,
  },
  inputAligned: {
    margin: 0,
  },
  labelInputAligned: {
    marginHorizontal: 0,
  },
  dropdownAligned: {
    marginHorizontal: 0,
  },
  vatRowAligned: {
    marginHorizontal: 0,
  },
  fieldGroup: {
    marginBottom: 6,
  },
  fieldTopSpacing: {
    marginTop: 4,
  },
  fieldTopSpacingTight: {
    marginTop: 0,
  },
  currencyField: {
    position: "relative",
  },
  currencyWrapper: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 40,
    zIndex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  currencyInside: {
    fontSize: 16,
    fontWeight: "600",
    color: Colors.textSecondary,
  },
  inputWithCurrency: {
    paddingLeft: 28,
  },
  vatInputWithCurrency: {
    paddingLeft: 28,
  },
  ocrTipWrapper: {
    marginTop: 10,
    marginBottom: 4,
    alignItems: "stretch",
  },
  ocrTipBox: {
    backgroundColor: "#F0D1FF",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    width: "100%",
  },
  ocrTipText: {
    color: "#4A148C",
    fontSize: 13,
    lineHeight: 18,
    textAlign: "left",
  },
  ocrTipDismiss: {
    marginTop: 6,
    textAlign: "right",
    color: "#4A148C",
    fontWeight: "700",
    fontSize: 12,
  },
  ocrTipArrow: {
    alignSelf: "flex-start",
    marginLeft: 28,
    width: 0,
    height: 0,
    borderLeftWidth: 9,
    borderRightWidth: 9,
    borderTopWidth: 11,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderTopColor: "#F0D1FF",
  },
  debugOverlayWrap: {
    position: "absolute",
    top: 110,
    right: 10,
    zIndex: 9000,
    elevation: 9000,
  },
  debugOverlayCard: {
    minWidth: 210,
    maxWidth: 260,
    backgroundColor: "rgba(15,15,20,0.9)",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.2)",
  },
  debugOverlayHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 4,
  },
  debugOverlayTitle: {
    color: "#fff",
    fontSize: 12,
    fontWeight: "700",
  },
  debugOverlayHide: {
    color: "#b8d5ff",
    fontSize: 12,
    fontWeight: "600",
  },
  debugOverlayText: {
    color: "#fff",
    fontSize: 11,
    marginTop: 2,
  },
  debugOverlayLast: {
    color: "#d0d0d0",
    fontSize: 10,
    marginTop: 6,
  },
  debugOverlayToggle: {
    position: "absolute",
    right: 10,
    top: 110,
    zIndex: 9000,
    elevation: 9000,
    backgroundColor: "rgba(15,15,20,0.9)",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.2)",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  debugOverlayToggleText: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
  },
  fullScreenOverlayRoot: {
    flex: 1,
    backgroundColor: "#000",
  },
  toastContainer: {
    position: "absolute",
    bottom: 100,
    left: 30,
    right: 30,
    backgroundColor: "rgba(28,28,78,0.9)",
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 20,
    alignItems: "center",
    zIndex: 9999,
    elevation: 10,
  },
  toastText: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "600",
  },
  recurringBanner: {
    marginTop: 14,
    padding: 12,
    borderRadius: 12,
    backgroundColor: "#fdf2f6",
    borderWidth: 1,
    borderColor: "#f3c6d7",
    gap: 10,
  },
  recurringBannerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  recurringBannerTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#1C1C4E",
  },
  recurringBannerSub: {
    fontSize: 12,
    color: "#52606d",
    marginTop: 2,
  },
  recurringBannerBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  recurringBannerBtnText: {
    color: "#b42318",
    fontSize: 13,
    fontWeight: "700",
  },
});
