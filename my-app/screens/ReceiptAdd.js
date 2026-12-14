import React, { useRef, useState, useEffect } from "react";
import {
  Animated,
  PanResponder,
  PermissionsAndroid,
  KeyboardAvoidingView,
  TouchableWithoutFeedback,
  Keyboard,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Image,
  StyleSheet,
  findNodeHandle,
  Platform,
  Modal,
  Button as RNButton,
  BackHandler,
  Alert,
  ScrollView,
  ActivityIndicator,
  Dimensions,
} from "react-native";
import { Button, Checkbox, ProgressBar } from "react-native-paper";
import DateTimePickerModal from "react-native-modal-datetime-picker";
import * as ImagePicker from "react-native-image-picker";
import ImageViewer from "react-native-image-zoom-viewer";
import { Ionicons } from "@expo/vector-icons";
import { KeyboardAwareScrollView } from "react-native-keyboard-aware-scroll-view";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import DropDownPicker from "react-native-dropdown-picker";
import CategorySelector from "../components/CategorySelector";
import AddReceiptSheet from "../components/AddReceiptSheet";
import { db, auth } from "../firebaseConfig";
import {
  doc,
  getDoc,
  setDoc,
  addDoc,
  collection,
  serverTimestamp,
  query,
  where,
  getDocs,
} from "firebase/firestore";
import { getStorage, ref, uploadBytes, getDownloadURL } from "firebase/storage";
import { categories_meta } from "../constants/arrays";
import { formatDate, formatCurrency } from "../utils/format_style";
import {
  runOcrOnAssets,
  detectReceiptGroupsFromAssets,
} from "../utils/ocrHelpers";
import { autoAdjustImages } from "../utils/receiptImageProcessing";

import { Colors, ReceiptStyles } from "../utils/sharedStyles";
import {
  getCurrentYearAprilSix,
  getCurrentFinancialQuarter,
  getFinancialYearStartYear,
  startOfDayLocal,
} from "../utils/financialPeriods";
import {
  buildDueDatesUpToToday,
  formatRecurrenceSummary,
  formatYmdLocal,
} from "../utils/recurringExpenses";
import { triggerHaptic } from "../utils/haptics";
import {
  getReceiptFilterKey,
  getAnnotateImages,
  setAnnotateImages as saveAnnotateImages,
  setReceiptFilterKey,
} from "../utils/appSettings";
import { useData } from "../contexts/DataContext";
import { isVatRegistered } from "../utils/taxCalculations";

function navigateBackToReceipts(navigation, params = {}) {
  navigation.reset({
    index: 0,
    routes: [
      {
        name: "MainTabs",
        state: { routes: [{ name: "Receipts", params }] },
      },
    ],
  });
}

const DEBUG_DISABLE_KEYBOARD_DISMISS_WRAPPER = true;
const ANNOTATION_MIN_BOX_WIDTH = 64;
const ANNOTATION_MIN_BOX_HEIGHT = 26;

const ReceiptAdd = ({ navigation, route }) => {
  const insets = useSafeAreaInsets();
  const { refreshReceipts, userProfile } = useData();
  const vatEnabled = userProfile === undefined || userProfile === null ? true : isVatRegistered(userProfile);
  const vatAnnotationsEnabled = isVatRegistered(userProfile);
  const heroHeightAnim = useRef(new Animated.Value(HERO_EXPANDED_HEIGHT)).current;
  const [heroHeight, setHeroHeight] = useState(HERO_EXPANDED_HEIGHT);
  const [amount, setAmount] = useState("");
  const [vatAmount, setVatAmount] = useState("");
  const [vatRate, setVatRate] = useState(""); // string
  const [selectedDate, setSelectedDate] = useState(new Date());
  const [isDatePickerVisible, setDatePickerVisibility] = useState(false);
  const [images, setImages] = useState([]); // [{ uri }]
  const [selectedCategory, setSelectedCategory] = useState(null);
  const [categoryModalVisible, setCategoryModalVisible] = useState(false);
  const [label, setLabel] = useState("");
  const [vatAmountEdited, setVatAmountEdited] = useState(false);
  const [showTip, setShowTip] = useState(false);
  const [tipPosition, setTipPosition] = useState({ x: 0, y: 0 });

  // success + confirm modals
  const [showSuccess, setShowSuccess] = useState(false);
  const [showConfirmReset, setConfirmReset] = useState(false);
  const [showConfirmLeaveModal, setShowConfirmLeaveModal] = useState(false);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [showAllProcessedModal, setShowAllProcessedModal] = useState(false);
  const [duplicateReceiptDate, setDuplicateReceiptDate] = useState(null);
  const [recurringEnabled, setRecurringEnabled] = useState(false);
  const [recurrenceModalVisible, setRecurrenceModalVisible] = useState(false);
  const [recurrenceFrequency, setRecurrenceFrequency] = useState(null);
  const [customEvery, setCustomEvery] = useState("1");
  const [customUnit, setCustomUnit] = useState("months");
  const [recurrenceDurationType, setRecurrenceDurationType] = useState("ongoing");
  const [recurrenceCount, setRecurrenceCount] = useState("12");
  const [recurrenceEndDate, setRecurrenceEndDate] = useState(
    () => new Date(getFinancialYearStartYear(new Date()) + 1, 3, 5),
  );
  const [showRecurrenceEndDatePicker, setShowRecurrenceEndDatePicker] = useState(false);

  const [isUploading, setIsUploading] = useState(false);
  const [isPickerBusy, setIsPickerBusy] = useState(false);
  const [pickerBusyText, setPickerBusyText] = useState(
    "Opening image options…",
  );
  const [ocrProcessing, setOcrProcessing] = useState(false);
  const [isDetecting, setIsDetecting] = useState(
    Boolean(route?.params?.initialImages?.length),
  );
  const [receiptDrafts, setReceiptDrafts] = useState([]);
  const [currentReceiptIndex, setCurrentReceiptIndex] = useState(0);
  const [receiptReviewStates, setReceiptReviewStates] = useState([]);
  const [toastVisible, setToastVisible] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const toastOpacity = useRef(new Animated.Value(0)).current;
  const [imageContainerWidth, setImageContainerWidth] = useState(0);
  const [showBatchSummaryModal, setShowBatchSummaryModal] = useState(false);
  const [batchSaveSummary, setBatchSaveSummary] = useState({
    saved: [],
    skippedCount: 0,
  });
  const [successMode, setSuccessMode] = useState("single");
  const [imageContainerHeight, setImageContainerHeight] = useState(HERO_EXPANDED_HEIGHT);
  const [fullScreenImage, setFullScreenImage] = useState(null);
  const [annotateImages, setAnnotateImages] = useState(true);
  const [showAddMoreSheet, setShowAddMoreSheet] = useState(false);

  // isMultiReceiptMode is true when we have multiple detected receipt drafts
  const isMultiReceiptMode = receiptDrafts.length > 1;
  const allReceiptsReviewed =
    isMultiReceiptMode &&
    receiptReviewStates.length === receiptDrafts.length &&
    receiptReviewStates.length > 0 &&
    receiptReviewStates.every((state) => state !== "pending");

  // Field flash animations — briefly highlight when OCR auto-populates a value
  const flashAmount = useRef(new Animated.Value(0)).current;
  const flashVat = useRef(new Animated.Value(0)).current;
  const flashDate = useRef(new Animated.Value(0)).current;
  const flashCategory = useRef(new Animated.Value(0)).current;

  const flashField = (animValue) => {
    animValue.setValue(1);
    Animated.timing(animValue, {
      toValue: 0,
      duration: 1800,
      useNativeDriver: false,
    }).start();
  };

  // Fullscreen viewer (separate, top-level modal)
  const [ocrFrames, setOcrFrames] = useState(null);
  const [detectProgress, setDetectProgress] = useState(0);
  const [detectMode, setDetectMode] = useState("auto");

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

  const buildImageAnnotations = ({ localImages = [], uploadedImageUrls = [], frameData = null }) => {
    if (!frameData || !frameData.imageUri) {
      return null;
    }

    const frameIndex = localImages.findIndex((img) => img?.uri === frameData.imageUri);
    if (frameIndex < 0 || !uploadedImageUrls[frameIndex]) {
      return null;
    }

    const imageUrl = uploadedImageUrls[frameIndex];
    return {
      [imageUrl]: {
        imageW: frameData.imageW,
        imageH: frameData.imageH,
        amount: frameData.amount || null,
        date: frameData.date || null,
        vat: frameData.vat || null,
      },
    };
  };

  const openFullScreenImage = (item, annotationData = null, index = 0) => {
    setFullScreenImage({ uri: item.uri, item, index, annotationData });
  };

  const toggleAnnotateImages = async () => {
    const nextValue = !annotateImages;
    setAnnotateImages(nextValue);
    await saveAnnotateImages(nextValue);
  };

  const showMainAnnotationToggle = Boolean(
    ocrFrames?.imageUri &&
      images.some((image) => image.uri === ocrFrames.imageUri) &&
      ANNOTATIONS.some(({ key }) => (key !== "vat" || vatAnnotationsEnabled) && ocrFrames[key]),
  );

  const getCanonicalCategoryName = (value) => {
    const normalized = String(value || "").trim().toLowerCase();
    if (!normalized) return null;

    const match = categories_meta.find(
      (cat) => String(cat?.name || "").trim().toLowerCase() === normalized,
    );

    return match?.name || null;
  };

  // VAT rate options from categories_meta unique vatRate values
  const deriveVatRateItems = () => {
    const unique = Array.from(
      new Set(
        (categories_meta || [])
          .map((c) => c?.vatRate)
          .filter((r) => r !== undefined && r !== null && !Number.isNaN(r)),
      ),
    ).sort((a, b) => Number(a) - Number(b));
    return unique.map((r) => ({ label: `${r}%`, value: String(r) }));
  };
  const [vatRateOpen, setVatRateOpen] = useState(false);
  const [vatRateItems, setVatRateItems] = useState(deriveVatRateItems());
  const [debugScrollState, setDebugScrollState] = useState("idle");
  const [debugPanState, setDebugPanState] = useState("idle");
  const [debugKeyboardState, setDebugKeyboardState] = useState("hidden");
  const [debugLastEvent, setDebugLastEvent] = useState("init");

  const flatListRef = useRef(null);
  const imagePageScrollRefs = useRef({});

  const scrollRef = useRef(null);
  const isFormScrollActiveRef = useRef(false);
  const processedInitialImagesKeyRef = useRef(null);
  const pendingDetectionAssetsRef = useRef([]);
  const detectRequestIdRef = useRef(0);
  const draftSlideX = useRef(new Animated.Value(0)).current;
  const draftFade = useRef(new Animated.Value(1)).current;

  // Refs always pointing at latest values — prevents stale closures in PanResponder
  const formStateRef = useRef(null);
  const receiptDraftsRef = useRef(receiptDrafts);
  const currentReceiptIndexRef = useRef(currentReceiptIndex);

  // Keep refs in sync on every render
  formStateRef.current = { amount, vatAmount, vatRate, selectedDate, images, selectedCategory, label, vatAmountEdited };
  receiptDraftsRef.current = receiptDrafts;
  currentReceiptIndexRef.current = currentReceiptIndex;

  const indicatorScrollRef = useRef(null);
  const indicatorLayoutsRef = useRef({});
  const indicatorViewportWidthRef = useRef(0);

  const scrollIndicatorIntoView = (index) => {
    const attempt = () => {
      const layout = indicatorLayoutsRef.current[index];
      const viewportWidth = indicatorViewportWidthRef.current;
      if (!layout || !viewportWidth || !indicatorScrollRef.current) return;
      const targetX = Math.max(
        0,
        layout.x + layout.width / 2 - viewportWidth / 2,
      );
      indicatorScrollRef.current.scrollTo({ x: targetX, animated: true });
    };
    attempt();
    requestAnimationFrame(attempt);
  };

  useEffect(() => {
    if (!isMultiReceiptMode) return;
    scrollIndicatorIntoView(currentReceiptIndex);
  }, [currentReceiptIndex, receiptDrafts.length, isMultiReceiptMode]);

  const scrollToTop = () => {
    requestAnimationFrame(() => {
      scrollRef.current?.scrollToPosition?.(0, 0, true);
    });
  };

  const categoryWrapperRef = useRef(null);

  const [categoryY, setCategoryY] = useState(0);

  const markDebugEvent = (label) => {
    setDebugLastEvent(`${new Date().toLocaleTimeString()} ${label}`);
  };

  const beginPickerHold = (text = "Opening image options…") => {
    setPickerBusyText(text);
    setIsPickerBusy(true);
  };

  const endPickerHold = () => {
    setIsPickerBusy(false);
  };

  // ------- helpers -------
  // ensureFileFromAsset is now provided by the OCR hook; no local copy needed.

  const computeVat = (grossStr, rateStr) => {
    const gross = parseFloat(grossStr);
    const rate = parseFloat(rateStr);
    if (!isFinite(gross) || !isFinite(rate)) return "";
    const net = gross / (1 + rate / 100);
    const vat = gross - net;
    return vat.toFixed(2);
  };

  const isDraftValid = (draft) => {
    if (!draft) return false;
    const a = String(draft.amount || "").trim();
    const v = String(draft.vatAmount || "").trim();
    const r = String(draft.vatRate || "").trim();
    return (
      Boolean(getCanonicalCategoryName(draft.selectedCategory)) &&
      a.length > 0 &&
      v.length > 0 &&
      r.length > 0 &&
      !Number.isNaN(parseFloat(a)) &&
      !Number.isNaN(parseFloat(v)) &&
      !Number.isNaN(parseFloat(r))
    );
  };

  const showToast = (message) => {
    setToastMessage(message);
    setToastVisible(true);
    toastOpacity.setValue(0);
    Animated.sequence([
      Animated.timing(toastOpacity, { toValue: 1, duration: 300, useNativeDriver: true }),
      Animated.delay(1800),
      Animated.timing(toastOpacity, { toValue: 0, duration: 400, useNativeDriver: true }),
    ]).start(() => setToastVisible(false));
  };

  const ensureVatRateOption = (rateValue) => {
    const rStr = String(rateValue || "");
    if (!rStr) return;
    setVatRateItems((prev) => {
      const has = prev.some((it) => it.value === rStr);
      return has
        ? prev
        : [...prev, { label: `${rStr}%`, value: rStr }].sort(
            (a, b) => Number(a.value) - Number(b.value),
          );
    });
  };

  const createDraftFromAnalysis = ({ analysis, assets, ocrFrames: groupOcrFrames }) => {
    const categoryRate =
      typeof analysis?.categoryIndex === "number" && analysis.categoryIndex >= 0
        ? categories_meta[analysis.categoryIndex]?.vatRate
        : null;
    const draftVatRate =
      analysis?.vat?.rate != null
        ? String(analysis.vat.rate)
        : Number.isFinite(categoryRate)
          ? String(categoryRate)
          : "";
    const draftAmount = analysis?.amount != null ? Number(analysis.amount).toFixed(2) : "";
    const draftVatAmount =
      analysis?.vat?.value != null
        ? Number(analysis.vat.value).toFixed(2)
        : draftAmount && draftVatRate
          ? computeVat(draftAmount, draftVatRate)
          : "";
    const parsedDate = analysis?.date ? new Date(analysis.date) : null;

    return {
      amount: draftAmount,
      vatAmount: draftVatAmount,
      vatRate: draftVatRate,
      selectedDate:
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate
          : new Date(),
      images: (assets || []).map((asset) => ({
        uri: asset.uri,
        originalUri: asset.originalUri || asset.uri,
        width: asset.width,
        height: asset.height,
        appliedRotation: asset.appliedRotation ?? asset.autoRotation ?? 0,
        appliedRect: asset.appliedRect || asset.autoRect || null,
      })),
      selectedCategory: getCanonicalCategoryName(analysis?.categoryName),
      label: "",
      vatAmountEdited: false,
      ocrFrames: groupOcrFrames || null,
    };
  };

  const buildCurrentDraft = () => {
    // Always read from ref to avoid stale closure values in PanResponder callbacks
    const f = formStateRef.current || { amount, vatAmount, vatRate, selectedDate, images, selectedCategory, label, vatAmountEdited };
    return {
      amount: f.amount,
      vatAmount: f.vatAmount,
      vatRate: f.vatRate,
      selectedDate: new Date(f.selectedDate),
      images: (f.images || []).map((img) => ({ ...img })),
      selectedCategory: f.selectedCategory,
      label: f.label,
      vatAmountEdited: f.vatAmountEdited,
    };
  };

  const applyDraftToForm = (draft) => {
    setAmount(draft?.amount || "");
    setVatAmount(draft?.vatAmount || "");
    setVatRate(draft?.vatRate || "");
    setSelectedDate(
      draft?.selectedDate ? new Date(draft.selectedDate) : new Date(),
    );
    setImages(
      Array.isArray(draft?.images)
        ? draft.images.map((img) => ({ ...img }))
        : [],
    );
    setSelectedCategory(draft?.selectedCategory || null);
    setLabel(draft?.label || "");
    setVatAmountEdited(Boolean(draft?.vatAmountEdited));
    ensureVatRateOption(draft?.vatRate || "");
    setOcrFrames(draft?.ocrFrames || null);
  };

  const syncCurrentDrafts = () => {
    // Read from refs so we always get the true current state, not a stale closure
    const drafts = receiptDraftsRef.current;
    const index = currentReceiptIndexRef.current;
    if (drafts.length <= 1) return drafts;

    const snapshot = buildCurrentDraft();
    const nextDrafts = drafts.map((draft, i) =>
      i === index ? { ...draft, ...snapshot } : draft,
    );
    setReceiptDrafts(nextDrafts);
    return nextDrafts;
  };

  const animateDraftTransition = (direction = "next") => {
    const slideOffset = Dimensions.get("window").width * 0.55;
    draftSlideX.setValue(direction === "next" ? slideOffset : -slideOffset);
    draftFade.setValue(0.75);

    Animated.parallel([
      Animated.timing(draftSlideX, {
        toValue: 0,
        duration: 180,
        useNativeDriver: true,
      }),
      Animated.timing(draftFade, {
        toValue: 1,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start();
  };

  const loadDraftAtIndex = (
    index,
    drafts = receiptDrafts,
    { animateDirection = null } = {},
  ) => {
    const nextDraft = drafts[index];
    if (!nextDraft) return;
    setCurrentReceiptIndex(index);
    applyDraftToForm(nextDraft);
    if (animateDirection) {
      animateDraftTransition(animateDirection);
    }
    scrollToTop();
  };

  const navigateToDraftIndex = (index) => {
    const drafts = receiptDraftsRef.current;
    const currentIndex = currentReceiptIndexRef.current;
    if (index < 0 || index >= drafts.length) return;
    const synced = syncCurrentDrafts();
    const direction = index > currentIndex ? "next" : "previous";
    loadDraftAtIndex(index, synced, { animateDirection: direction });
  };

  const goToPreviousReceipt = () => {
    if (!isMultiReceiptMode) return;
    navigateToDraftIndex(currentReceiptIndex - 1);
  };

  const goToNextReceipt = () => {
    if (!isMultiReceiptMode) return;
    navigateToDraftIndex(currentReceiptIndex + 1);
  };

  const draftSwipeResponder = React.useMemo(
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
          if (isFormScrollActiveRef.current) return false;
          if (vatRateOpen || categoryModalVisible) return false;
          const { dx, dy } = gestureState;
          const shouldSet = (
            isMultiReceiptMode &&
            Math.abs(dx) > 30 &&
            Math.abs(dx) > Math.abs(dy) * 1.8
          );
          if (shouldSet) {
            setDebugPanState("captured");
            markDebugEvent(`pan capture dx=${Math.round(dx)} dy=${Math.round(dy)}`);
          }
          return shouldSet;
        },
        onPanResponderRelease: (_, gestureState) => {
          if (!isMultiReceiptMode) return;
          const { dx, dy } = gestureState;
          setDebugPanState("released");
          markDebugEvent(`pan release dx=${Math.round(dx)} dy=${Math.round(dy)}`);
          if (Math.abs(dx) < 72 || Math.abs(dx) < Math.abs(dy) * 1.2) {
            return;
          }

          if (dx < 0) {
            goToNextReceipt();
          } else {
            goToPreviousReceipt();
          }
        },
      }),
    [isMultiReceiptMode, currentReceiptIndex, receiptDrafts, vatRateOpen, categoryModalVisible],
  );

  const clearBatchState = () => {
    setReceiptDrafts([]);
    setReceiptReviewStates([]);
    setCurrentReceiptIndex(0);
    setShowBatchSummaryModal(false);
    setBatchSaveSummary({ saved: [], skippedCount: 0 });
    processedInitialImagesKeyRef.current = null;
  };

  const processInitialImages = React.useCallback(
    async (initialImages, { preferLocal = false } = {}) => {
      const requestId = detectRequestIdRef.current + 1;
      detectRequestIdRef.current = requestId;
      setDetectMode("auto");
      setIsDetecting(true);
      setDetectProgress(0);

      if (preferLocal) {
        setDetectMode("local");
      } else {
        try {
          const user = auth.currentUser;
          if (!user) {
            setDetectMode("local");
          } else {
            const userSnap = await getDoc(doc(db, "users", user.uid));
            const isVerified = userSnap.exists() && userSnap.data()?.verificationStatus === "verified";
            setDetectMode(isVerified ? "cloud" : "local");
          }
        } catch {
          setDetectMode("local");
        }
      }

      try {
        const groups = await detectReceiptGroupsFromAssets(
          initialImages,
          (p) => {
            if (detectRequestIdRef.current === requestId) {
              setDetectProgress(p);
            }
          },
          { preferLocal },
        );

        if (detectRequestIdRef.current !== requestId) return;

        const effectiveGroups =
          groups.length > 0
            ? groups
            : [{ assets: initialImages, analysis: {} }];

        if (effectiveGroups.length === 1) {
          const draft = createDraftFromAnalysis(effectiveGroups[0]);
          applyDraftToForm(draft);
          setReceiptDrafts([]);
          setReceiptReviewStates([]);
          scrollToTop();
        } else {
          const nextDrafts = effectiveGroups.map((group) =>
            createDraftFromAnalysis(group),
          );
          setReceiptDrafts(nextDrafts);
          setReceiptReviewStates(Array(nextDrafts.length).fill("pending"));
          setCurrentReceiptIndex(0);
          applyDraftToForm(nextDrafts[0]);
          scrollToTop();
          showToast(`${nextDrafts.length} receipts detected`);
        }
      } catch (error) {
        if (detectRequestIdRef.current !== requestId) return;
        console.error("❌ OCR error:", error);
        const fallbackDraft = createDraftFromAnalysis({
          analysis: {},
          assets: initialImages,
        });
        applyDraftToForm(fallbackDraft);
        setReceiptDrafts([]);
        setReceiptReviewStates([]);
        scrollToTop();
      } finally {
        if (detectRequestIdRef.current === requestId) {
          setIsDetecting(false);
          setDetectProgress(0);
        }
      }
    },
    [],
  );

  const cancelDetectionAndExit = () => {
    detectRequestIdRef.current += 1;
    setIsDetecting(false);
    setDetectProgress(0);
    navigateBackToReceipts(navigation, { refreshReceiptFilterAt: Date.now() });
  };

  const processDetectionLocally = () => {
    const assets = pendingDetectionAssetsRef.current;
    if (!assets?.length) return;
    processInitialImages(assets, { preferLocal: true });
  };

  // ------- effects -------

  // Process images passed in from AddReceiptSheet (camera/gallery flow)
  useEffect(() => {
    const initialImages = route?.params?.initialImages;
    if (!initialImages?.length) return;

    const modeKey = initialImages.map((asset) => asset.uri).join("|");
    if (processedInitialImagesKeyRef.current === modeKey) {
      return;
    }
    processedInitialImagesKeyRef.current = modeKey;

    setIsDetecting(true);
    setDetectProgress(0);
    setDetectMode("auto");
    pendingDetectionAssetsRef.current = initialImages;

    (async () => {
      const { assets: adjusted, anyAdjusted, message } = await autoAdjustImages(initialImages, { kind: "receipt" });
      pendingDetectionAssetsRef.current = adjusted;
      await processInitialImages(adjusted, { preferLocal: false });
      if (anyAdjusted) showToast(message);
    })();
  }, [route?.params?.initialImages]);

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
    runOcrOnAssets([editedImage])
      .then((result) => {
        if (result?.ocrFrames) {
          setOcrFrames(result.ocrFrames);
        }
      })
      .catch(() => {});
  }, []);

  // Handle edited image returned from ReceiptCropScreen
  useEffect(() => {
    const editedImage = route?.params?.editedImage;
    if (!editedImage) return;
    const editedImageIndex = route?.params?.editedImageIndex ?? 0;
    applyEditedReceiptImage(editedImage, editedImageIndex);
    navigation.setParams({ editedImage: undefined, editedImageIndex: undefined });
  }, [route?.params?.editedImage, applyEditedReceiptImage]);

  useEffect(() => {
    if (flatListRef.current && imageContainerWidth > 0 && images.length > 0) {
      flatListRef.current.scrollTo?.({
        x: (images.length - 1) * imageContainerWidth,
        animated: false,
      });
    }
  }, [images]);

  useEffect(() => {
    const id = heroHeightAnim.addListener(({ value }) => {
      setHeroHeight(value);
      setImageContainerHeight(value);
    });
    return () => heroHeightAnim.removeListener(id);
  }, [heroHeightAnim]);

  useEffect(() => {
    const shrinkHero = () => {
      setDebugKeyboardState("visible");
      markDebugEvent("keyboard show");
      Animated.timing(heroHeightAnim, {
        toValue: HERO_COLLAPSED_HEIGHT,
        duration: 220,
        useNativeDriver: false,
      }).start();
    };

    const expandHero = () => {
      setDebugKeyboardState("hidden");
      markDebugEvent("keyboard hide");
      Animated.timing(heroHeightAnim, {
        toValue: HERO_EXPANDED_HEIGHT,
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
  }, [heroHeightAnim]);

  useEffect(() => {
    const sub = navigation.addListener("blur", () => {
      setShowSuccess(false);
      setConfirmReset(false);
      setShowConfirmLeaveModal(false);
      setShowBatchSummaryModal(false);
      setShowAllProcessedModal(false);
    });
    return sub;
  }, [navigation]);

  useEffect(() => {
    if (allReceiptsReviewed) {
      setShowAllProcessedModal(true);
    }
  }, [allReceiptsReviewed]);

  useEffect(() => {
    const backHandler = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        if (showSuccess) {
          setShowSuccess(false);
          return true;
        }
        if (showConfirmReset) {
          setConfirmReset(false);
          return true;
        }
        if (showConfirmLeaveModal) {
          setShowConfirmLeaveModal(false);
          return true;
        }
        if (showAllProcessedModal) {
          setShowAllProcessedModal(false);
          return true;
        }
        if (showBatchSummaryModal) {
          setShowBatchSummaryModal(false);
          return true;
        }
        if (!amount && !selectedCategory && images.length === 0) {
          navigation.goBack();
          return true;
        }
        setShowConfirmLeaveModal(true);
        return true;
      },
    );
    return () => backHandler.remove();
  }, [
    amount,
    selectedCategory,
    images,
    showSuccess,
    showConfirmReset,
    showConfirmLeaveModal,
    showAllProcessedModal,
    showBatchSummaryModal,
    navigation,
  ]);

  // Auto-calc VAT when amount/rate present but vatAmount blank (and not manually overridden)
  useEffect(() => {
    if (!vatAmountEdited && amount && vatRate) {
      setVatAmount(computeVat(amount, vatRate));
    }
  }, [amount, vatRate, vatAmountEdited]);

  // Check Firebase for "seen" status on mount
  useEffect(() => {
    const checkTooltipStatus = async () => {
      const user = auth.currentUser;
      if (user) {
        try {
          const userRef = doc(db, "users", user.uid);
          const userSnap = await getDoc(userRef);

          // Only show the tip if they haven't seen it and no images are added yet
          if (!userSnap.data()?.hasSeenScannerTip && images.length === 0) {
            setShowTip(true);
          }
        } catch (error) {
          console.log("Error fetching tooltip status:", error);
        }
      }
    };
    checkTooltipStatus();
  }, []);

  const dismissTip = async () => {
    setShowTip(false);
    const user = auth.currentUser;
    if (user) {
      try {
        const userRef = doc(db, "users", user.uid);
        // setDoc with merge: true is safer than updateDoc for new profiles
        await setDoc(userRef, { hasSeenScannerTip: true }, { merge: true });
      } catch (error) {
        console.log("Error updating tooltip status:", error);
      }
    }
  };

  // ------- save helpers -------
  const calculateVatFromRate = () => {
    if (!amount || !vatRate) return "";
    const gross = parseFloat(amount);
    const rate = parseFloat(vatRate);
    if (!isFinite(gross) || !isFinite(rate)) return "";
    const net = gross / (1 + rate / 100);
    const vat = gross - net;
    return vat.toFixed(2);
  };

  const isSavedDateOutsideCurrentQuarter = (savedDates = []) => {
    const quarter = getCurrentFinancialQuarter(new Date());
    const start = startOfDayLocal(quarter.startDate).getTime();
    const end = startOfDayLocal(quarter.endDate).getTime();

    return (savedDates || []).some((value) => {
      const d = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(d.getTime())) return false;
      const t = startOfDayLocal(d).getTime();
      return t < start || t > end;
    });
  };

  const maybeSwitchReceiptFilterToAllTime = async (savedDates) => {
    try {
      const activeKey = await getReceiptFilterKey();
      if (activeKey !== "current-quarter") return false;

      const shouldSwitch = isSavedDateOutsideCurrentQuarter(savedDates);
      if (shouldSwitch) {
        await setReceiptFilterKey("all-time");
      }
      return shouldSwitch;
    } catch {
      // Non-blocking filter adjustment
      return false;
    }
  };

  const maybeRefreshReceiptsAfterSave = async () => {
    try {
      await refreshReceipts();
    } catch {
      // Non-blocking refresh adjustment
    }
  };

  const toMoneyKey = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "0.00";
    return numeric.toFixed(2);
  };

  const toDateKey = (value) => {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    const local = startOfDayLocal(d);
    const yyyy = local.getFullYear();
    const mm = String(local.getMonth() + 1).padStart(2, "0");
    const dd = String(local.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  };

  const getRecurrenceConfig = () => {
    if (!recurrenceFrequency) return null;
    const base =
      recurrenceFrequency === "custom"
        ? {
            frequency: "custom",
            interval: Math.max(1, parseInt(customEvery, 10) || 1),
            unit: customUnit,
          }
        : {
            daily: { frequency: "daily", interval: 1, unit: "days" },
            weekly: { frequency: "weekly", interval: 1, unit: "weeks" },
            monthly: { frequency: "monthly", interval: 1, unit: "months" },
            annually: { frequency: "annually", interval: 1, unit: "years" },
          }[recurrenceFrequency];

    if (!base) return null;

    if (recurrenceDurationType === "count") {
      return {
        ...base,
        durationType: "count",
        maxOccurrences: Math.max(1, parseInt(recurrenceCount, 10) || 1),
        endDate: null,
      };
    }

    if (recurrenceDurationType === "untilDate") {
      return {
        ...base,
        durationType: "untilDate",
        maxOccurrences: null,
        endDate: formatYmdLocal(recurrenceEndDate),
      };
    }

    return {
      ...base,
      durationType: "ongoing",
      maxOccurrences: null,
      endDate: null,
    };
  };

  const getActiveRecurrenceConfig = () => {
    if (!recurringEnabled) return null;
    return getRecurrenceConfig();
  };

  const findDuplicateReceipt = async () => {
    const user = auth.currentUser;
    if (!user) return null;

    const expectedVat = vatAmount ? vatAmount : calculateVatFromRate();
    const current = {
      amount: toMoneyKey(amount),
      vatAmount: toMoneyKey(expectedVat),
      category: String(selectedCategory || "")
        .trim()
        .toLowerCase(),
      date: toDateKey(selectedDate),
    };

    const q = query(
      collection(db, "receipts"),
      where("userId", "==", user.uid),
    );
    const snapshot = await getDocs(q);

    for (const receiptDoc of snapshot.docs) {
      const data = receiptDoc.data() || {};
      const candidate = {
        amount: toMoneyKey(data.amount),
        vatAmount: toMoneyKey(data.vatAmount),
        category: String(data.category || "")
          .trim()
          .toLowerCase(),
        date: toDateKey(data.date),
      };

      if (
        current.amount === candidate.amount &&
        current.vatAmount === candidate.vatAmount &&
        current.category === candidate.category &&
        current.date === candidate.date
      ) {
        return data;
      }
    }

    return null;
  };

  const handleSavePress = async () => {
    if (isMultiReceiptMode) {
      handleAcceptCurrentReceipt();
      return;
    }

    if (
      !amount ||
      isNaN(parseFloat(amount)) ||
      parseFloat(amount) <= 0 ||
      !isCategoryValid ||
      !vatRate ||
      !vatAmount
    ) {
      Alert.alert("Invalid Input", "Please fill in all fields correctly.");
      return;
    }

    triggerHaptic("selection").catch(() => {});

    try {
      const duplicate = await findDuplicateReceipt();
      if (duplicate) {
        setDuplicateReceiptDate(
          duplicate.date ? new Date(duplicate.date) : null,
        );
        setShowDuplicateModal(true);
        return;
      }
    } catch (error) {
      console.error("Duplicate check failed", error);
    }

    handleUploadSingleReceipt();
  };

  const handleLeavePress = () => setShowConfirmLeaveModal(true);

  const confirmRemoveImage = (onConfirm) => {
    Alert.alert("Remove Image", "Are you sure you want to remove this image?", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: onConfirm },
    ]);
  };

  const handleRejectCurrentReceipt = () => {
    if (!isMultiReceiptMode || receiptDrafts.length === 0) return;

    const syncedDrafts = syncCurrentDrafts();
    setReceiptReviewStates((prev) => {
      const next = [...prev];
      next[currentReceiptIndex] = "rejected";
      return next;
    });

    triggerHaptic("selection").catch(() => {});

    const nextIndex = currentReceiptIndex + 1;
    if (nextIndex < syncedDrafts.length) {
      loadDraftAtIndex(nextIndex, syncedDrafts);
    }
  };

  const handleAcceptCurrentReceipt = () => {
    if (!isMultiReceiptMode || receiptDrafts.length === 0) {
      return;
    }

    if (
      !amount ||
      isNaN(parseFloat(amount)) ||
      parseFloat(amount) <= 0 ||
      !isCategoryValid ||
      !vatRate ||
      !vatAmount
    ) {
      Alert.alert("Invalid Input", "Please fill in all fields correctly.");
      return;
    }

    const syncedDrafts = syncCurrentDrafts();
    setReceiptReviewStates((prev) => {
      const next = [...prev];
      next[currentReceiptIndex] = "accepted";
      return next;
    });

    triggerHaptic("success").catch(() => {});

    const nextIndex = currentReceiptIndex + 1;
    if (nextIndex < syncedDrafts.length) {
      loadDraftAtIndex(nextIndex, syncedDrafts);
    }
  };

  const handleSaveReviewedReceipts = async () => {
    if (!isMultiReceiptMode || !allReceiptsReviewed) {
      return;
    }

    try {
      setIsUploading(true);
      const syncedDrafts = syncCurrentDrafts();
      const savedRows = [];

      for (let i = 0; i < syncedDrafts.length; i += 1) {
        if (receiptReviewStates[i] !== "accepted") continue;
        const draft = syncedDrafts[i];

        await uploadReceipt({
          amount: draft.amount,
          date: draft.selectedDate,
          category: draft.selectedCategory,
          label: draft.label,
          vatAmount: vatEnabled
            ? (draft.vatAmount && String(draft.vatAmount).trim().length > 0
              ? draft.vatAmount
              : computeVat(draft.amount, draft.vatRate))
            : null,
          vatRate: vatEnabled ? draft.vatRate : null,
          images: draft.images,
          recurrenceConfig: null,
          ocrFrames: draft.ocrFrames,
        });

        savedRows.push({
          amount: draft.amount,
          vatAmount: draft.vatAmount,
          date: formatDate(new Date(draft.selectedDate)),
          category: draft.selectedCategory,
        });
      }

      setBatchSaveSummary({
        saved: savedRows,
        skippedCount: receiptReviewStates.filter((state) => state === "rejected")
          .length,
      });
      const acceptedDates = syncedDrafts
        .filter((_, i) => receiptReviewStates[i] === "accepted")
        .map((draft) => draft.selectedDate);
      await maybeSwitchReceiptFilterToAllTime(acceptedDates);
      await maybeRefreshReceiptsAfterSave();
      setShowBatchSummaryModal(true);
      setIsUploading(false);
      triggerHaptic("success").catch(() => {});
    } catch (err) {
      console.error("Batch upload failed:", err);
      setIsUploading(false);
      Alert.alert("Upload failed", "Please try again.");
    }
  };

  const handleUploadSingleReceipt = async () => {
    try {
      // Show the uploading overlay
      setIsUploading(true);

      await uploadReceipt({
        amount,
        date: selectedDate,
        category: selectedCategory,
        label,
        vatAmount: vatEnabled ? (vatAmount ? vatAmount : calculateVatFromRate()) : null,
        vatRate: vatEnabled ? vatRate : null,
        images,
        recurrenceConfig: getActiveRecurrenceConfig(),
        ocrFrames,
      });

      await maybeSwitchReceiptFilterToAllTime([selectedDate]);
      await maybeRefreshReceiptsAfterSave();

      setIsUploading(false);

      resetForm();

      triggerHaptic("success").catch(() => {});
      setSuccessMode("single");
      setShowSuccess(true);
    } catch (err) {
      console.error("Upload failed:", err);
      setIsUploading(false);
      Alert.alert("Upload failed", "Please try again.");
    }
  };

  const resetForm = ({ clearBatch = false } = {}) => {
    setAmount("");
    setVatAmount("");
    setVatRate("");
    setSelectedDate(new Date());
    setSelectedCategory(null);
    setLabel("");
    setImages([]);
    setConfirmReset(false);
    setVatAmountEdited(false);
    setRecurringEnabled(false);
    setRecurrenceFrequency(null);
    setCustomEvery("1");
    setCustomUnit("months");
    setRecurrenceDurationType("ongoing");
    setRecurrenceCount("12");
    setRecurrenceEndDate(new Date(getFinancialYearStartYear(new Date()) + 1, 3, 5));
    if (clearBatch) {
      clearBatchState();
    }
  };

  const openAddMoreSheet = () => {
    resetForm({ clearBatch: true });
    setShowSuccess(false);
    setShowAddMoreSheet(true);
  };

  const uploadReceipt = async ({
    amount,
    date,
    category,
    label,
    vatAmount,
    vatRate,
    images,
    recurrenceConfig,
    ocrFrames: frameData,
  }) => {
    const user = auth.currentUser;
    const storage = getStorage();
    const imageUrls = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const filename = `${Date.now()}-${i}-${Math.random()
        .toString(36)
        .slice(2, 8)}.jpg`;
      const storageRef = ref(storage, `receipts/${user.uid}/${filename}`);
      const response = await fetch(img.uri);
      const blob = await response.blob();
      await uploadBytes(storageRef, blob);
      const downloadURL = await getDownloadURL(storageRef);
      imageUrls.push(downloadURL);
    }

    const basePayload = {
      amount: parseFloat(amount),
      date: date.toISOString(),
      category,
      label: String(label || "").trim(),
      vatAmount: vatEnabled ? (vatAmount ? parseFloat(vatAmount) : null) : null,
      vatRate: vatEnabled ? (vatRate ? parseFloat(vatRate) : null) : null,
      images: imageUrls,
      recurrence: recurrenceConfig,
      userId: user.uid,
      createdAt: serverTimestamp(),
    };

    const imageAnnotations = buildImageAnnotations({
      localImages: images,
      uploadedImageUrls: imageUrls,
      frameData,
    });

    if (imageAnnotations) {
      basePayload.imageAnnotations = imageAnnotations;
    }

    if (!recurrenceConfig) {
      const baseDoc = await addDoc(collection(db, "receipts"), basePayload);
      console.log("Receipt saved", {
        id: baseDoc.id,
        userId: user.uid,
        date: basePayload.date,
        category: basePayload.category,
        imageCount: imageUrls.length,
      });
      return;
    }

    const startYmd = formatYmdLocal(date);
    const todayYmd = formatYmdLocal(new Date());
    const { dueDates, nextDueDate, completed } = buildDueDatesUpToToday(
      startYmd,
      recurrenceConfig,
      todayYmd,
    );
    const datesToWrite = dueDates.length ? dueDates : [startYmd];
    const ruleRef = doc(collection(db, "recurringExpenses"));

    for (let i = 0; i < datesToWrite.length; i += 1) {
      const occurrenceYmd = datesToWrite[i];
      const occurrenceIso = i === 0 ? date.toISOString() : `${occurrenceYmd}T12:00:00.000Z`;
      const occurrencePayload = {
        ...basePayload,
        date: occurrenceIso,
        images: i === 0 ? imageUrls : [],
        isRecurring: true,
        recurringRuleId: ruleRef.id,
        recurringOccurrenceDate: occurrenceYmd,
        recurrence: recurrenceConfig,
        createdAt: serverTimestamp(),
      };
      if (i === 0 && imageAnnotations) {
        occurrencePayload.imageAnnotations = imageAnnotations;
      } else {
        delete occurrencePayload.imageAnnotations;
      }
      await setDoc(doc(db, "receipts", `rec_${ruleRef.id}_${occurrenceYmd}`), occurrencePayload);
    }

    await setDoc(ruleRef, {
      userId: user.uid,
      amount: basePayload.amount,
      category: basePayload.category,
      label: basePayload.label,
      vatAmount: basePayload.vatAmount,
      vatRate: basePayload.vatRate,
      frequency: recurrenceConfig.frequency,
      interval: recurrenceConfig.interval,
      unit: recurrenceConfig.unit,
      durationType: recurrenceConfig.durationType || "ongoing",
      maxOccurrences: recurrenceConfig.maxOccurrences || null,
      endDate: recurrenceConfig.endDate || null,
      anchorDay: date.getDate(),
      startDate: startYmd,
      nextDueDate,
      generatedCount: datesToWrite.length,
      active: !completed && Boolean(nextDueDate),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    console.log("Recurring expense rule + due occurrence(s) saved", {
      ruleId: ruleRef.id,
      userId: user.uid,
      startYmd,
      writtenCount: datesToWrite.length,
      nextDueDate,
    });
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
          "This date appears to be in a previous financial year. Please verify your selection.",
        );
      }
    }, 100);
  };

  const pickImageOption = () => {
    if (showTip) dismissTip();
    Alert.alert(
      "Add Image",
      "Choose an option",
      [
        {
          text: "Camera",
          onPress: async () => {
            if (Platform.OS === "android") {
              const granted = await PermissionsAndroid.request(
                PermissionsAndroid.PERMISSIONS.CAMERA,
              );
              if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
                Alert.alert("Permission Denied", "Camera access is required.");
                return;
              }
            }

            const newAssets = [];
            const shootLoop = async () => {
              const result = await ImagePicker.launchCamera({
                mediaType: "photo",
                includeBase64: false,
                quality: 0.9,
              });
              if (!result.didCancel && result.assets?.length) {
                newAssets.push(...result.assets);
                await new Promise((resolve) => {
                  Alert.alert(
                    "Photo added",
                    "Add another page?",
                    [
                      { text: "Add another", onPress: () => resolve("again") },
                      {
                        text: "Done",
                        onPress: () => resolve("done"),
                        style: "default",
                      },
                    ],
                    { cancelable: false },
                  );
                }).then(async (choice) => {
                  if (choice === "again") await shootLoop();
                });
              }
            };
            await shootLoop();

            if (newAssets.length > 0) {
              setOcrProcessing(true);
              const { assets: adjusted, anyAdjusted, message } = await autoAdjustImages(newAssets, { kind: "receipt" });
              if (anyAdjusted) showToast(message);
              const uris = adjusted.map((a) => ({
                uri: a.uri,
                originalUri: a.originalUri || a.uri,
                width: a.width,
                height: a.height,
                appliedRotation: a.appliedRotation ?? a.autoRotation ?? 0,
                appliedRect: a.appliedRect || a.autoRect || null,
              }));
              setImages((prev) => [...prev, ...uris]);
              runOcrOnAssets(adjusted)
                .then((result) => applyOcrResult(result))
                .catch((e) => console.error("❌ OCR error:", e))
                .finally(() => setOcrProcessing(false));
            }
          },
        },
        {
          text: "Gallery",
          onPress: async () => {
            const result = await ImagePicker.launchImageLibrary({
              mediaType: "photo",
              includeBase64: false,
              selectionLimit: 0,
              quality: 0.9,
            });
            if (!result.didCancel && result.assets?.length) {
              setOcrProcessing(true);
              const { assets: adjusted, anyAdjusted, message } = await autoAdjustImages(result.assets, { kind: "receipt" });
              if (anyAdjusted) showToast(message);
              const uris = adjusted.map((a) => ({
                uri: a.uri,
                originalUri: a.originalUri || a.uri,
                width: a.width,
                height: a.height,
                appliedRotation: a.appliedRotation ?? a.autoRotation ?? 0,
                appliedRect: a.appliedRect || a.autoRect || null,
              }));
              setImages((prev) => [...prev, ...uris]);
              runOcrOnAssets(adjusted)
                .then((r) => applyOcrResult(r))
                .catch((e) => console.error("❌ OCR error:", e))
                .finally(() => setOcrProcessing(false));
            }
          },
        },
        { text: "Cancel", style: "cancel" },
      ],
      { cancelable: true },
    );
  };

  const applyOcrResult = (result) => {
    if (result.amount != null) {
      setAmount(Number(result.amount).toFixed(2));
      flashField(flashAmount);
    }
    if (result.date) {
      const d = new Date(result.date);
      if (!isNaN(d.getTime())) {
        setSelectedDate(d);
        flashField(flashDate);
      }
    }

    const resolvedCategory = getCanonicalCategoryName(result.categoryName);
    if (resolvedCategory) {
      setSelectedCategory(resolvedCategory);
      flashField(flashCategory);
      if (typeof result.categoryIndex === "number") {
        const catRate = categories_meta[result.categoryIndex]?.vatRate ?? "";
        if (catRate !== "") {
          const rStr = String(catRate);
          setVatRate(rStr);
          setVatRateItems((prev) => {
            const has = prev.some((it) => it.value === rStr);
            return has
              ? prev
              : [...prev, { label: `${catRate}%`, value: rStr }].sort(
                  (a, b) => Number(a.value) - Number(b.value),
                );
          });
        }
      }
    }

    if (result.vat?.value != null) {
      setVatAmount(String(result.vat.value));
      flashField(flashVat);
    }
  };

  const amountNumber = parseFloat(amount);
  const vatAmountNumber = parseFloat(vatAmount);
  const vatRateNumber = parseFloat(vatRate);
  const isAmountValid = Number.isFinite(amountNumber) && amountNumber > 0;
  const isVatAmountValid = Number.isFinite(vatAmountNumber) && vatAmountNumber >= 0;
  const isVatRateValid = Number.isFinite(vatRateNumber) && vatRateNumber >= 0;
  const isDateValid = selectedDate instanceof Date && !Number.isNaN(selectedDate.getTime());
  const isCategoryValid = Boolean(getCanonicalCategoryName(selectedCategory));

  const isReceiptFormValid =
    isCategoryValid &&
    amount.trim().length > 0 &&
    (!vatEnabled || (
      vatAmount.trim().length > 0 &&
      vatRate.trim().length > 0 &&
      !Number.isNaN(parseFloat(vatAmount)) &&
      !Number.isNaN(parseFloat(vatRate))
    )) &&
    !Number.isNaN(parseFloat(amount));
  const acceptedCount = receiptReviewStates.filter(
    (state) => state === "accepted",
  ).length;
  const rejectedCount = receiptReviewStates.filter(
    (state) => state === "rejected",
  ).length;
  const currentReviewState = isMultiReceiptMode
    ? receiptReviewStates[currentReceiptIndex] || "pending"
    : "pending";
  const isCurrentRejected = currentReviewState === "rejected";
  const isCurrentAccepted = currentReviewState === "accepted";

  const buildPercentOverlayForContainer = (frame, containerW, containerH, annotationData = ocrFrames) => {
    const naturalW = annotationData?.imageW;
    const naturalH = annotationData?.imageH;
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

  const buildPercentOverlay = (frame) => {
    return buildPercentOverlayForContainer(
      frame,
      imageContainerWidth,
      imageContainerHeight || heroHeight,
    );
  };

  const getImageCanvasHeight = (annotationData, item) => {
    const containerH = imageContainerHeight || heroHeight;
    const naturalW = annotationData?.imageW || item?.width;
    const naturalH = annotationData?.imageH || item?.height;
    if (!imageContainerWidth || !naturalW || !naturalH) return containerH;
    return Math.max(containerH, imageContainerWidth * (naturalH / naturalW));
  };

  const focusScrollOnAnnotations = React.useCallback(
    (index, annotationData, item, animated = true) => {
      const scroller = imagePageScrollRefs.current?.[index];
      if (!scroller || !annotationData || !imageContainerWidth) return;
      const containerH = imageContainerHeight || heroHeight;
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
    [heroHeight, imageContainerHeight, imageContainerWidth, vatAnnotationsEnabled],
  );

  useEffect(() => {
    if (!ocrFrames || !images.length || !imageContainerWidth) return;
    const idx = images.findIndex((img) => img.uri === ocrFrames.imageUri);
    if (idx < 0) return;
    const timer = setTimeout(() => {
      focusScrollOnAnnotations(idx, ocrFrames, images[idx], true);
    }, 80);
    return () => clearTimeout(timer);
  }, [ocrFrames, images, imageContainerWidth, focusScrollOnAnnotations]);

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
              const overlayBox = buildPercentOverlayForContainer(frame, width, height, annotationData);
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

  // ------- render -------
  return (
    <SafeAreaView
      style={[ReceiptStyles.safeArea, localStyles.safeAreaLight]}
      edges={["left", "right"]}
    >
      <View style={[localStyles.header, { paddingTop: Math.max(insets.top, 0) }]}> 
        <TouchableOpacity
          onPress={handleLeavePress}
          style={localStyles.headerBtn}
          activeOpacity={0.8}
        >
          <Text style={localStyles.headerBtnText}>‹</Text>
        </TouchableOpacity>
        <Text style={localStyles.headerTitle}>
          {isMultiReceiptMode ? "Review Receipts" : "Record Receipt"}
        </Text>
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
      {/* IMAGE SECTION — large fixed panel at top with inline annotation boxes */}
      <Animated.View
        style={[localStyles.imageSection, { height: heroHeightAnim }]}
        onLayout={(e) => {
          setImageContainerWidth(e.nativeEvent.layout.width);
          setImageContainerHeight(e.nativeEvent.layout.height);
        }}
        {...(isMultiReceiptMode ? draftSwipeResponder.panHandlers : {})}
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
              const annotationData = ocrFrames?.imageUri === item.uri ? ocrFrames : null;
              const isAnnotated = annotateImages && annotationData;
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
                      contentContainerStyle={{ minHeight: imageContainerHeight || heroHeight }}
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
                        {isAnnotated ? (
                          <View style={localStyles.annotationOverlay} pointerEvents="none">
                            {ANNOTATIONS.filter(({ key }) => (key !== "vat" || vatAnnotationsEnabled) && ocrFrames[key]).map(({ key, label, color }) => {
                              const frame = ocrFrames[key];
                              const overlayBox = buildPercentOverlayForContainer(frame, imageContainerWidth, canvasHeight, ocrFrames);
                              if (!overlayBox) return null;
                              return (
                                <View key={key} style={[localStyles.annBox, { ...overlayBox, borderColor: color }]}> 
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
                        image: images[index],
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
            {ocrProcessing ? (
              <View style={[localStyles.carouselPage, { width: imageContainerWidth }]}>
                <View style={localStyles.carouselAddBtn}>
                  <ActivityIndicator color={Colors.accent} size="small" />
                  <Text style={localStyles.scanningText}>Scanning…</Text>
                </View>
              </View>
            ) : null}
            <View style={[localStyles.carouselPage, { width: imageContainerWidth }]}>
              <TouchableOpacity style={localStyles.carouselAddBtn} onPress={pickImageOption}>
                <Text style={ReceiptStyles.plus}>+</Text>
              </TouchableOpacity>
              {showTip && !isMultiReceiptMode && <ScannerTooltip onDismiss={dismissTip} />}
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
        {ocrProcessing && (
          <View style={localStyles.scanningBanner}>
            <View style={localStyles.scanningBannerRow}>
              <ActivityIndicator color="#fff" size="small" />
              <Text style={localStyles.scanningBannerText}>Scanning…</Text>
            </View>
            <ProgressBar
              indeterminate
              color="#fff"
              style={{ alignSelf: "stretch", marginTop: 6, borderRadius: 4 }}
            />
          </View>
        )}
      </Animated.View>
      <KeyboardAwareScrollView
        ref={scrollRef}
        contentContainerStyle={{
          flexGrow: 1,
          paddingBottom: isMultiReceiptMode ? 170 : 12,
        }}
        enableOnAndroid={true}
        enableAutomaticScroll={false} // Disable auto-scroll so our manual scroll doesn't fight it
        keyboardShouldPersistTaps="always"
        extraScrollHeight={0}
        style={{ flex: 1, marginTop: 8 }}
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
          <Animated.View
            style={[
              ReceiptStyles.borderContainer,
              {
                transform: [{ translateX: draftSlideX }],
                opacity: draftFade,
                paddingVertical: 12,
                paddingHorizontal: 12,
                borderRadius: 16,
                borderWidth: 3,
              },
            ]}
          >
            {/* Amount + Date row */}
            <View style={localStyles.amountDateRow}>
              <Animated.View
                style={[
                  localStyles.amountDateField,
                  {
                    backgroundColor: flashAmount.interpolate({
                      inputRange: [0, 1],
                      outputRange: ["transparent", "rgba(253,224,71,0.45)"],
                    }),
                  },
                ]}
              >
                <Text style={[ReceiptStyles.label, localStyles.labelAligned]}>
                  Amount:
                </Text>
                <View style={[ReceiptStyles.inputRow, localStyles.currencyField]}>
                  <View style={localStyles.currencyWrapper}>
                    <Text style={localStyles.currencyInside}>£</Text>
                  </View>
                  <TextInput
                    style={[
                      ReceiptStyles.input,
                      localStyles.inputAligned,
                      localStyles.inputWithCurrency,
                      { height: 42 },
                      isAmountValid
                        ? localStyles.validFieldInput
                        : localStyles.invalidFieldInput,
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
                        toValue: HERO_COLLAPSED_HEIGHT,
                        duration: 220,
                        useNativeDriver: false,
                      }).start();
                    }}
                  />
                </View>
              </Animated.View>

              <Animated.View
                style={[
                  localStyles.amountDateField,
                  {
                    backgroundColor: flashDate.interpolate({
                      inputRange: [0, 1],
                      outputRange: ["transparent", "rgba(253,224,71,0.45)"],
                    }),
                  },
                ]}
                pointerEvents={vatRateOpen ? "none" : "auto"}
              >
                <Text style={[ReceiptStyles.label, localStyles.labelAligned]}>
                  Date:
                </Text>
                <TouchableOpacity
                  style={[
                    ReceiptStyles.dateButton,
                    { height: 42 },
                    isDateValid
                      ? localStyles.validFieldInput
                      : localStyles.invalidFieldInput,
                  ]}
                  onPress={showDatePicker}
                >
                  <Text style={ReceiptStyles.dateText}>
                    {formatDate(selectedDate)}
                  </Text>
                </TouchableOpacity>
              </Animated.View>
            </View>

            <Animated.View
              ref={categoryWrapperRef}
              collapsable={false}
              style={[
                localStyles.fieldGroup,
                {
                  zIndex: 1000,
                  backgroundColor: flashCategory.interpolate({
                    inputRange: [0, 1],
                    outputRange: ["transparent", "rgba(253,224,71,0.45)"],
                  }),
                },
              ]}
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
            </Animated.View>

            {vatEnabled ? (
              <Animated.View
                style={[
                  localStyles.fieldGroup,
                  {
                    backgroundColor: flashVat.interpolate({
                      inputRange: [0, 1],
                      outputRange: ["transparent", "rgba(253,224,71,0.45)"],
                    }),
                  },
                ]}
              >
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
                        ReceiptStyles.vatInput,
                        localStyles.vatInputWithCurrency,
                        { height: 42 },
                        isVatAmountValid
                          ? localStyles.validFieldInput
                          : localStyles.invalidFieldInput,
                      ]}
                      keyboardType="decimal-pad"
                      placeholder="0.00"
                      placeholderTextColor={Colors.textSecondary}
                      value={vatAmount}
                      onChangeText={(v) => {
                        setVatAmount(v);
                        const edited = v.trim().length > 0;
                        setVatAmountEdited(edited);
                        // if cleared, return to auto mode immediately
                        if (!edited && amount && vatRate) {
                          setVatAmount(computeVat(amount, vatRate));
                        }
                      }}
                      onBlur={() => {
                        if (!vatAmount.trim()) setVatAmountEdited(false);
                      }}
                      onFocus={() => {
                        Animated.timing(heroHeightAnim, {
                          toValue: HERO_COLLAPSED_HEIGHT,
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
                      borderColor: isVatRateValid ? "#2E9F46" : "#E06B6B",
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
                      // changing rate => return to auto mode & recalc if possible
                      setVatAmountEdited(false);
                      if (next && amount) {
                        setVatAmount(computeVat(amount, next));
                      }
                    }}
                  />
                </View>
              </View>
            </Animated.View>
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
                    toValue: HERO_COLLAPSED_HEIGHT,
                    duration: 220,
                    useNativeDriver: false,
                  }).start();
                }}
              />
            </View>

            {!isMultiReceiptMode ? (
              <View style={localStyles.fieldGroup}>
                <TouchableOpacity
                  activeOpacity={0.75}
                  onPress={() => {
                    if (!recurringEnabled && !recurrenceFrequency) {
                      setRecurrenceFrequency("monthly");
                    }
                    setRecurrenceModalVisible(true);
                  }}
                  style={ReceiptStyles.ocrRow}
                >
                  <Checkbox
                    status={recurringEnabled ? "checked" : "unchecked"}
                    onPress={() => {
                      if (recurringEnabled) {
                        setRecurringEnabled(false);
                        setRecurrenceFrequency(null);
                        return;
                      }
                      if (!recurrenceFrequency) {
                        setRecurrenceFrequency("monthly");
                      }
                      setRecurrenceModalVisible(true);
                    }}
                    color={Colors.accent}
                  />
                  <Text style={ReceiptStyles.ocrLabel}>Recurring expense</Text>
                  <Text style={[ReceiptStyles.ocrValue, { flexShrink: 1, textAlign: "right" }]} numberOfLines={1}>
                    {recurringEnabled ? formatRecurrenceSummary(getActiveRecurrenceConfig()) : "Off"}
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}



          </Animated.View>
        </View>
      </KeyboardAwareScrollView>
      </View>
      </TouchableWithoutFeedback>
      </KeyboardAvoidingView>

      <View style={isMultiReceiptMode ? localStyles.multiReceiptActionDock : null}>
      {/* Dark red divider line — top of fixed area */}
      {isMultiReceiptMode ? <View style={localStyles.buttonBarDivider} /> : null}

      {/* Receipt indicator dots */}
      {isMultiReceiptMode && receiptDrafts.length > 0 ? (
        <ScrollView
          ref={indicatorScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          style={localStyles.receiptIndicatorRow}
          contentContainerStyle={localStyles.receiptIndicatorRowContent}
          onLayout={(e) => {
            indicatorViewportWidthRef.current = e.nativeEvent.layout.width;
          }}
        >
          {receiptDrafts.map((draft, index) => {
            const isActive = index === currentReceiptIndex;
            const state = receiptReviewStates[index];
            let dotColor;
            if (state === "accepted") dotColor = "#2E9F46";
            else if (state === "rejected") dotColor = "#555";
            else {
              const valid =
                index === currentReceiptIndex
                  ? isReceiptFormValid
                  : isDraftValid(draft);
              dotColor = valid ? "#4A90D9" : "#E06B6B";
            }
            return (
              <TouchableOpacity
                key={String(index)}
                style={localStyles.indicatorDotWrapper}
                onPress={() => navigateToDraftIndex(index)}
                onLayout={(e) => {
                  indicatorLayoutsRef.current[index] = e.nativeEvent.layout;
                }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <View
                  style={
                    isActive
                      ? localStyles.indicatorTriangle
                      : localStyles.indicatorTriangleHidden
                  }
                />
                <View
                  style={[localStyles.indicatorDot, { backgroundColor: dotColor }]}
                />
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Submit & Save — shown after all receipts reviewed */}
      {isMultiReceiptMode && allReceiptsReviewed ? (
        <View
          style={[
            localStyles.submitButtonContainer,
            {
              paddingBottom:
                Platform.OS === "android"
                  ? Math.max(insets.bottom, 24)
                  : 10,
            },
          ]}
        >
          <Button
            mode="contained"
            buttonColor={Colors.accent}
            onPress={() => setShowAllProcessedModal(true)}
            style={localStyles.submitButtonInner}
          >
            Submit and Save
          </Button>
        </View>
      ) : null}

      {/* Sticky action bar — always visible above keyboard */}
      <View
        style={[
          localStyles.stickyButtonBar,
          {
            paddingBottom:
              Platform.OS === "android"
                ? Math.max(insets.bottom, 24)
                : 10,
          },
          isMultiReceiptMode && { borderTopWidth: 0 },
        ]}
      >
        {isMultiReceiptMode ? (
          <>
            <Button
              mode={isCurrentRejected ? "contained" : "outlined"}
              buttonColor={isCurrentRejected ? "#555" : undefined}
              textColor={isCurrentRejected ? "#fff" : Colors.accent}
              style={[
                localStyles.stickyActionButton,
                !isCurrentRejected && !isCurrentAccepted
                  ? localStyles.multiActionDefaultButton
                  : null,
                isCurrentAccepted ? localStyles.multiActionFadedButton : null,
              ]}
              onPress={handleRejectCurrentReceipt}
            >
              {isCurrentRejected ? "Rejected" : "Reject"}
            </Button>

            <Button
              mode={isCurrentAccepted ? "contained" : "outlined"}
              onPress={handleSavePress}
              buttonColor={isCurrentAccepted ? Colors.accent : undefined}
              textColor={isCurrentAccepted ? "#fff" : Colors.accent}
              disabled={!isReceiptFormValid && !isCurrentAccepted}
              style={[
                localStyles.stickyActionButton,
                !isCurrentRejected && !isCurrentAccepted
                  ? localStyles.multiActionDefaultButton
                  : null,
                isCurrentRejected ? localStyles.multiActionFadedButton : null,
              ]}
            >
              {isCurrentAccepted ? "Accepted" : "Accept"}
            </Button>
          </>
        ) : (
          <>
            <Button
              mode="contained"
              buttonColor={Colors.accent}
              style={localStyles.stickyActionButton}
              onPress={handleLeavePress}
            >
              Cancel
            </Button>

            <Button
              mode="contained"
              onPress={handleSavePress}
              buttonColor={Colors.accent}
              style={localStyles.stickyActionButton}
              disabled={!isReceiptFormValid}
            >
              Save
            </Button>
          </>
        )}
      </View>
      </View>

      <Modal
        visible={showAllProcessedModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowAllProcessedModal(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={ReceiptStyles.modalTitle}>All receipts processed</Text>

            <Text style={[ReceiptStyles.modalDetailText, localStyles.summaryHeading]}>
              Accepted ({acceptedCount}):
            </Text>
            {receiptDrafts.filter((_, i) => receiptReviewStates[i] === "accepted").length > 0 ? (
              <View style={localStyles.summaryListWrap}>
                {receiptDrafts
                  .filter((_, i) => receiptReviewStates[i] === "accepted")
                  .map((draft, idx) => (
                    <Text key={idx} style={ReceiptStyles.modalDetailText}>
                      {formatCurrency(draft.amount)} · {formatDate(new Date(draft.selectedDate))} · {draft.selectedCategory || "—"}
                    </Text>
                  ))}
              </View>
            ) : (
              <Text style={ReceiptStyles.modalDetailText}>None</Text>
            )}

            <Text style={[ReceiptStyles.modalDetailText, localStyles.summaryHeading]}>
              Rejected: {rejectedCount}
            </Text>

            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Back"
                color="#555"
                onPress={() => setShowAllProcessedModal(false)}
              />
              <RNButton
                title="Confirm"
                color="#a60d49"
                onPress={() => {
                  setShowAllProcessedModal(false);
                  handleSaveReviewedReceipts();
                }}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={showDuplicateModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowDuplicateModal(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={ReceiptStyles.modalTitle}>Possible Duplicate</Text>
            <Text style={ReceiptStyles.modalDetailText}>
              Are you sure? A similar receipt was already submitted on{" "}
              {duplicateReceiptDate
                ? formatDate(duplicateReceiptDate)
                : "this date"}
              .
            </Text>
            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Cancel"
                onPress={() => setShowDuplicateModal(false)}
                color="black"
              />
              <RNButton
                title="Continue"
                onPress={() => {
                  setShowDuplicateModal(false);
                  handleUploadSingleReceipt();
                }}
                color="#a60d49"
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={showBatchSummaryModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowBatchSummaryModal(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={ReceiptStyles.modalTitle}>Receipts saved</Text>

            <Text style={[ReceiptStyles.modalDetailText, localStyles.summaryHeading]}>
              Saved -
            </Text>
            {batchSaveSummary.saved.length > 0 ? (
              <View style={localStyles.summaryListWrap}>
                {batchSaveSummary.saved.map((entry, index) => (

                  // Display each saved receipt entry with amount, VAT amount, date, and category
                  // display VAT amount only if vatEnabled is true
                  // Currency is currently hardcoded as £
                  <Text key={`${entry.date}-${entry.amount}-${index}`} style={ReceiptStyles.modalDetailText}>
                    £{entry.amount} {vatEnabled ? `- ${entry.vatAmount || "0.00"}` : ""} - {entry.date} - {entry.category}
                  </Text>
                ))}
              </View>
            ) : (
              <Text style={ReceiptStyles.modalDetailText}>None</Text>
            )}

            <Text style={[ReceiptStyles.modalDetailText, localStyles.summaryHeading]}>
              Rejected - {batchSaveSummary.skippedCount}
            </Text>

            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Go to Expenses"
                onPress={() => {
                  setShowBatchSummaryModal(false);
                  resetForm({ clearBatch: true });
                  navigation.reset({
                    index: 0,
                    routes: [
                      {
                        name: "MainTabs",
                        state: {
                          routes: [
                            { name: "Receipts", params: { refreshReceiptFilterAt: Date.now() } },
                          ],
                        },
                      },
                    ],
                  });
                }}
                color="#555"
              />
              <RNButton
                title="Add more"
                onPress={() => {
                  openAddMoreSheet();
                }}
                color="#a60d49"
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={showSuccess}
        transparent
        animationType="fade"
        onRequestClose={() => setShowSuccess(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={[ReceiptStyles.modalTitle, { textAlign: "center" }]}>
              {successMode === "multi"
                ? "Receipts reviewed 🎉"
                : "Receipt saved 🎉"}
            </Text>
            <Text style={{ textAlign: "center", marginTop: 4, color: "#555" }}>
              {successMode === "multi"
                ? "All detected receipts have been handled. Do you want to add another batch?"
                : "Do you want to add another?"}
            </Text>
            <View style={[ReceiptStyles.modalButtons, { marginTop: 16 }]}>
              <RNButton
                title="Go to Expenses"
                onPress={() => {
                  setShowSuccess(false);
                  navigation.reset({
                    index: 0,
                    routes: [
                      {
                        name: "MainTabs",
                        state: {
                          routes: [
                            { name: "Receipts", params: { refreshReceiptFilterAt: Date.now() } },
                          ],
                        },
                      },
                    ],
                  });
                }}
                color="#555"
              />
              <RNButton
                title="Add more"
                onPress={() => {
                  openAddMoreSheet();
                }}
                color="#a60d49"
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* Reset Modal */}
      <Modal
        visible={showConfirmReset}
        transparent
        animationType="slide"
        onRequestClose={() => setConfirmReset(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={ReceiptStyles.modalTitle}>Confirm Reset</Text>
            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Cancel"
                onPress={() => setConfirmReset(false)}
                color="#aaa"
              />
              <RNButton title="Confirm" onPress={resetForm} color="#a60d49" />
            </View>
          </View>
        </View>
      </Modal>

      {/* Leave Modal */}
      <Modal
        visible={showConfirmLeaveModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowConfirmLeaveModal(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={ReceiptStyles.modalContent}>
            <Text style={ReceiptStyles.modalTitle}>
              Are you sure you want to go back?
            </Text>
            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Cancel"
                onPress={() => setShowConfirmLeaveModal(false)}
                color="#aaa"
              />
              <RNButton
                title="Confirm"
                onPress={() => {
                  setShowConfirmLeaveModal(false);
                  navigation.reset({
                    index: 0,
                    routes: [
                      {
                        name: "MainTabs",
                        state: {
                          routes: [
                            { name: "Receipts", params: { refreshReceiptFilterAt: Date.now() } },
                          ],
                        },
                      },
                    ],
                  });
                }}
                color="#a60d49"
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* Recurring Expense Modal */}
      <Modal
        visible={recurrenceModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setRecurrenceModalVisible(false)}
      >
        <View style={ReceiptStyles.modalOverlay}>
          <View style={[ReceiptStyles.modalContent, { maxHeight: "84%" }]}>
            <ScrollView showsVerticalScrollIndicator={false}>
              <Text style={ReceiptStyles.modalTitle}>Recurring expense</Text>
              {[
                { key: "daily", label: "Daily" },
                { key: "weekly", label: "Weekly" },
                { key: "monthly", label: "Monthly" },
                { key: "annually", label: "Annually" },
                { key: "custom", label: "Custom" },
              ].map((item) => (
                <TouchableOpacity
                  key={item.key}
                  style={localStyles.recurrenceOption}
                  onPress={() => setRecurrenceFrequency(item.key)}
                >
                  <Text style={localStyles.recurrenceOptionText}>
                    {item.label}
                  </Text>
                  <Text>{recurrenceFrequency === item.key ? "✓" : ""}</Text>
                </TouchableOpacity>
              ))}

              {recurrenceFrequency === "custom" ? (
                <View style={localStyles.customRecurrenceWrap}>
                  <Text style={localStyles.customRecurrenceTitle}>
                    Repeat every
                  </Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={localStyles.everyChipRow}
                  >
                    {Array.from({ length: 24 }, (_, i) => String(i + 1)).map(
                      (value) => {
                        const selected = customEvery === value;
                        return (
                          <TouchableOpacity
                            key={value}
                            onPress={() => setCustomEvery(value)}
                            style={[
                              localStyles.everyChip,
                              selected ? localStyles.everyChipSelected : null,
                            ]}
                          >
                            <Text
                              style={[
                                localStyles.everyChipText,
                                selected
                                  ? localStyles.everyChipTextSelected
                                  : null,
                              ]}
                            >
                              {value}
                            </Text>
                          </TouchableOpacity>
                        );
                      },
                    )}
                  </ScrollView>

                  <View style={localStyles.customUnitRow}>
                    {["days", "weeks", "months", "years"].map((unit) => {
                      const selected = customUnit === unit;
                      return (
                        <TouchableOpacity
                          key={unit}
                          onPress={() => setCustomUnit(unit)}
                          style={[
                            localStyles.customUnitChip,
                            selected ? localStyles.customUnitChipSelected : null,
                          ]}
                        >
                          <Text
                            style={[
                              localStyles.customUnitChipText,
                              selected
                                ? localStyles.customUnitChipTextSelected
                                : null,
                            ]}
                          >
                            {unit}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={localStyles.customRecurrenceWrap}>
                <Text style={localStyles.customRecurrenceTitle}>Duration</Text>
                <View style={localStyles.customUnitRow}>
                  {[
                    { key: "ongoing", label: "Ongoing" },
                    { key: "count", label: "No. of payments" },
                    { key: "untilDate", label: "Until date" },
                  ].map((opt) => {
                    const selected = recurrenceDurationType === opt.key;
                    return (
                      <TouchableOpacity
                        key={opt.key}
                        onPress={() => setRecurrenceDurationType(opt.key)}
                        style={[
                          localStyles.customUnitChip,
                          selected ? localStyles.customUnitChipSelected : null,
                        ]}
                      >
                        <Text
                          style={[
                            localStyles.customUnitChipText,
                            selected ? localStyles.customUnitChipTextSelected : null,
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                {recurrenceDurationType === "count" ? (
                  <View style={{ marginTop: 10 }}>
                    <View style={[localStyles.customUnitRow, { marginTop: 0, alignItems: "center" }]}>
                      {["3", "6", "12", "24"].map((preset) => {
                        const selected = recurrenceCount === preset;
                        return (
                          <TouchableOpacity
                            key={preset}
                            onPress={() => setRecurrenceCount(preset)}
                            style={[
                              localStyles.customUnitChip,
                              selected ? localStyles.customUnitChipSelected : null,
                            ]}
                          >
                            <Text
                              style={[
                                localStyles.customUnitChipText,
                                selected ? localStyles.customUnitChipTextSelected : null,
                              ]}
                            >
                              {preset}x
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                      <TextInput
                        value={recurrenceCount}
                        onChangeText={(val) => setRecurrenceCount(val.replace(/[^0-9]/g, ""))}
                        keyboardType="number-pad"
                        placeholder="12"
                        placeholderTextColor={Colors.textSecondary}
                        style={localStyles.recurrenceCountInput}
                      />
                    </View>
                  </View>
                ) : null}

                {recurrenceDurationType === "untilDate" ? (
                  <View style={{ marginTop: 10, gap: 8 }}>
                    <TouchableOpacity
                      onPress={() => {
                        setRecurrenceModalVisible(false);
                        setTimeout(() => setShowRecurrenceEndDatePicker(true), 200);
                      }}
                      style={localStyles.recurrenceDateBtn}
                    >
                      <Text style={localStyles.recurrenceDateBtnText}>
                        End Date: {recurrenceEndDate.toLocaleDateString("en-GB")}
                      </Text>
                      <Ionicons name="calendar-outline" size={18} color={Colors.accent} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() =>
                        setRecurrenceEndDate(
                          new Date(getFinancialYearStartYear(selectedDate || new Date()) + 1, 3, 5),
                        )
                      }
                      style={[localStyles.customUnitChip, { alignSelf: "flex-start" }]}
                    >
                      <Text style={localStyles.customUnitChipText}>
                        End of Tax Year (5 Apr)
                      </Text>
                    </TouchableOpacity>
                  </View>
                ) : null}
              </View>
            </ScrollView>

            <View style={ReceiptStyles.modalButtons}>
              <RNButton
                title="Cancel"
                color="#555"
                onPress={() => setRecurrenceModalVisible(false)}
              />
              <RNButton
                title="Confirm"
                color="#a60d49"
                onPress={() => {
                  if (!recurrenceFrequency) return;
                  setRecurringEnabled(true);
                  setRecurrenceModalVisible(false);
                }}
              />
            </View>
          </View>
        </View>
      </Modal>

      <DateTimePickerModal
        isVisible={showRecurrenceEndDatePicker}
        mode="date"
        date={recurrenceEndDate}
        minimumDate={selectedDate}
        onConfirm={(pickedDate) => {
          setShowRecurrenceEndDatePicker(false);
          setRecurrenceEndDate(pickedDate);
          setTimeout(() => setRecurrenceModalVisible(true), 200);
        }}
        onCancel={() => {
          setShowRecurrenceEndDatePicker(false);
          setTimeout(() => setRecurrenceModalVisible(true), 200);
        }}
      />

      {/* Full-screen Image Modal */}
      <Modal
        visible={!!fullScreenImage}
        animationType="fade"
        presentationStyle="overFullScreen"
        transparent
        statusBarTranslucent
        onRequestClose={() => setFullScreenImage(null)}
      >
        <ImageViewer
          imageUrls={fullScreenImage ? [{ url: fullScreenImage.uri }] : []}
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



      {/* Uploading overlay — plain View avoids iOS modal-stacking conflicts with the native image picker */}
      {(isUploading || isPickerBusy) && (
        <View style={localStyles.uploadOverlay}>
          <View style={ReceiptStyles.uploadCard}>
            <ActivityIndicator size="large" color="#a60d49" />
            <Text style={{ marginTop: 12, fontWeight: "600" }}>
              {isUploading ? "Uploading…" : pickerBusyText}
            </Text>
          </View>
        </View>
      )}

      {/* Detecting receipts overlay — shown while OCR/grouping runs on new images */}
      {isDetecting && (
        <View style={localStyles.detectingOverlay}>
          <View style={ReceiptStyles.uploadCard}>
            <ActivityIndicator size="large" color="#a60d49" />
            <Text style={{ marginTop: 12, fontWeight: "700", fontSize: 15 }}>
              {detectMode === "local"
                ? "Processing receipts locally…"
                : detectMode === "cloud"
                ? "Processing receipts in the cloud…"
                : "Processing receipts…"}
            </Text>
            <Text style={{ marginTop: 4, color: "#666", fontSize: 12, textAlign: "center" }}>
              {detectMode === "local"
                ? "This may be faster, but results can be less accurate."
                : detectMode === "cloud"
                ? "Please wait while we process your images in the cloud."
                : "Selecting the best processing mode for your account."}
            </Text>
            <View style={{ alignSelf: "stretch", marginTop: 16 }}>
              <ProgressBar progress={detectProgress} color="#a60d49" style={{ borderRadius: 4 }} />
            </View>
            <View style={localStyles.detectingActions}>
              <Button mode="outlined" onPress={cancelDetectionAndExit}>
                Cancel
              </Button>
              <Button
                mode="contained"
                buttonColor={Colors.accent}
                onPress={processDetectionLocally}
                disabled={detectMode === "local"}
              >
                Process locally
              </Button>
            </View>
            {detectMode === "cloud" ? (
              <Text style={localStyles.detectingHint}>
                Local processing can be quicker, but is usually less accurate.
              </Text>
            ) : null}
          </View>
        </View>
      )}

      {/* Category Selector Modal */}
      <CategorySelector
        visible={categoryModalVisible}
        onClose={() => setCategoryModalVisible(false)}
        onSelect={(categoryName) => {
          setSelectedCategory(categoryName);
          setCategoryModalVisible(false);

          // Trigger VAT logic when category is selected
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

      {/* Toast notification */}
      {toastVisible ? (
        <Animated.View style={[localStyles.toastContainer, { opacity: toastOpacity }]}>
          <Text style={localStyles.toastText}>{toastMessage}</Text>
        </Animated.View>
      ) : null}

      <AddReceiptSheet
        visible={showAddMoreSheet}
        onClose={() => setShowAddMoreSheet(false)}
        navigation={navigation}
        targetScreen="Receipt"
        itemLabel="receipt"
        replaceCurrent={true}
      />
    </SafeAreaView>
  );
};

const IMAGE_HEIGHT = Math.round(Dimensions.get("window").height * 0.55);
const HERO_SECTION_SCALE = 0.9;
const HERO_EXPANDED_HEIGHT = Math.round(
  Dimensions.get("window").height * 0.52 * HERO_SECTION_SCALE,
);
const HERO_COLLAPSED_HEIGHT = Math.round(
  Dimensions.get("window").height * 0.37 * HERO_SECTION_SCALE,
);

const ANNOTATIONS = [
  { key: "amount", label: "Amount", color: "#2E9F46" },
  { key: "date",   label: "Date",   color: "#1A73E8" },
  { key: "vat",    label: "VAT",    color: "#E06B6B" },
];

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
    paddingBottom: 10,
  },
  headerTitle: { color: "#fff", fontSize: 17, fontWeight: "700" },
  headerBtn: { width: 40, alignItems: "center" },
  headerBtnText: { color: "#fff", fontWeight: "600", fontSize: 22 },
  imageSection: {
    height: IMAGE_HEIGHT,
    overflow: "hidden",
    backgroundColor: "#000",
    borderBottomWidth: 1,
    borderBottomColor: "#333",
  },
  scanningBanner: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: "rgba(0,0,0,0.65)",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  scanningBannerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  scanningBannerText: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "600",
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
  annotationOverlay: {
    ...StyleSheet.absoluteFillObject,
  },
  annChipText: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 0,
  },
  stickyButtonBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: "#e8e8e8",
    backgroundColor: "#fff",
    gap: 12,
  },
  stickyActionButton: {
    flex: 1,
  },
  multiReceiptActionDock: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "#fff",
    zIndex: 100,
    elevation: 100,
  },
  uploadOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.35)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 999,
  },
  detectingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(255,255,255,1)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 1200,
  },
  detectingActions: {
    marginTop: 16,
    width: "100%",
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 10,
  },
  detectingHint: {
    marginTop: 8,
    color: "#666",
    fontSize: 11,
    textAlign: "center",
  },
  labelAligned: {
    marginLeft: 10,
    fontSize: 13,
    marginBottom: 1,
  },
  fieldRow: {
    marginHorizontal: 10,
  },
  currencyAligned: {
    marginLeft: 0,
    marginRight: 8,
  },
  inputAligned: {
    margin: 0,
  },
  labelInputAligned: {
    marginHorizontal: 0,
  },
  dropdownAligned: {
    marginHorizontal: 10,
  },
  vatRowAligned: {
    marginHorizontal: 0,
  },
  fieldGroup: {
    marginBottom: 6,
  },
  multiReceiptHeader: {
    marginTop: 6,
    marginBottom: 14,
    alignItems: "center",
  },
  multiReceiptCounter: {
    fontSize: 15,
    fontWeight: "700",
    color: Colors.accent,
  },
  multiReceiptSubtext: {
    marginTop: 4,
    fontSize: 12,
    lineHeight: 17,
    color: Colors.textMuted,
    textAlign: "center",
  },
  multiReceiptProgress: {
    marginTop: 4,
    fontSize: 12,
    color: "#666",
  },
  multiSwipeHintTop: {
    marginTop: 4,
    fontSize: 12,
    color: Colors.textMuted,
    textAlign: "center",
  },
  fieldTopSpacing: {
    marginTop: 6,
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
  tipWrapper: {
    position: "absolute",
    // Position it roughly 110 pixels above the button's Y coordinate
    left: 10,
    right: 20,
    zIndex: 5000,
    alignItems: "center", // Centers the bubble and triangle
  },
  tipBox: {
    backgroundColor: "#F0D1FF",
    padding: 15,
    borderRadius: 15,
    width: "100%", // Takes up the width of the container
    elevation: 10,
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 5,
    shadowOffset: { width: 0, height: 4 },
  },
  tipText: {
    color: "#4A148C",
    fontSize: 14,
    lineHeight: 20,
  },
  tipButton: {
    marginTop: 10,
    alignSelf: "flex-end",
    backgroundColor: "#4A148C",
    paddingHorizontal: 15,
    paddingVertical: 8,
    borderRadius: 10,
  },
  tipButtonText: {
    color: "#FFF",
    fontSize: 12,
    fontWeight: "bold",
  },
  triangle: {
    width: 0,
    height: 0,
    backgroundColor: "transparent",
    borderStyle: "solid",
    borderLeftWidth: 12,
    borderRightWidth: 12,
    borderTopWidth: 18,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderTopColor: "#F0D1FF",
    marginTop: -1, // Merges triangle into the box
  },
  sideTipContainer: {
    flexDirection: "row",
    alignItems: "center",
    flex: 10, // Allows it to take up remaining horizontal space
    marginLeft: 5, // Pulls the triangle closer to the box
  },
  leftTriangle: {
    width: 0,
    height: 0,
    backgroundColor: "transparent",
    borderStyle: "solid",
    borderTopWidth: 8,
    borderBottomWidth: 8,
    borderRightWidth: 12,
    borderTopColor: "transparent",
    borderBottomColor: "transparent",
    borderRightColor: "#F0D1FF", // Matches box color
    zIndex: 3001,
  },
  sideTipBox: {
    backgroundColor: "#F0D1FF",
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    maxWidth: 260,
    elevation: 4,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 3,
    shadowOffset: { width: 2, height: 2 },
  },
  sideTipText: {
    color: "#4A148C",
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
  },
  sideGotIt: {
    color: "#4A148C",
    fontWeight: "bold",
    fontSize: 10,
    marginTop: 5,
    textAlign: "right",
  },
  sideTipWrapper: {
    position: "absolute",
    left: 14,
    right: 14,
    bottom: 42,
    flexDirection: "column",
    alignItems: "center",
    zIndex: 5000,
    elevation: 5000,
  },
  sideTopTriangle: {
    width: 0,
    height: 0,
    borderLeftWidth: 8,
    borderRightWidth: 8,
    borderBottomWidth: 10,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderBottomColor: "#F0D1FF",
    marginBottom: -1,
  },
  skipButton: {
    marginTop: 2,
  },
  multiActionDefaultButton: {
    borderColor: "#b5b5b5",
    borderWidth: 1,
  },
  multiActionFadedButton: {
    opacity: 0.45,
  },
  saveAllButton: {
    marginTop: 12,
  },
  summaryHeading: {
    marginTop: 8,
    fontWeight: "700",
    color: Colors.textPrimary,
  },
  summaryListWrap: {
    marginTop: 4,
    marginBottom: 6,
    gap: 4,
  },
  leftTriangle: {
    width: 0,
    height: 0,
    borderTopWidth: 7,
    borderBottomWidth: 7,
    borderRightWidth: 10,
    borderTopColor: "transparent",
    borderBottomColor: "transparent",
    borderRightColor: "#F0D1FF",
  },
  recurrenceOption: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#ececf0",
  },
  recurrenceOptionText: {
    color: Colors.textPrimary,
    fontSize: 16,
  },
  customRecurrenceWrap: {
    marginTop: 10,
  },
  customRecurrenceTitle: {
    color: Colors.textPrimary,
    fontSize: 14,
    fontWeight: "600",
    marginBottom: 8,
  },
  everyChipRow: {
    paddingBottom: 6,
  },
  everyChip: {
    minWidth: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 8,
    backgroundColor: Colors.card,
  },
  everyChipSelected: {
    backgroundColor: Colors.accent,
    borderColor: Colors.accent,
  },
  everyChipText: {
    color: Colors.textPrimary,
    fontSize: 16,
    fontWeight: "600",
  },
  everyChipTextSelected: {
    color: "#fff",
  },
  customUnitRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginTop: 10,
    gap: 8,
  },
  recurrenceCountInput: {
    minWidth: 64,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 8,
    backgroundColor: Colors.card,
    color: Colors.textPrimary,
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
  },
  recurrenceDateBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 8,
    backgroundColor: Colors.card,
  },
  recurrenceDateBtnText: {
    color: Colors.textPrimary,
    fontSize: 14,
    fontWeight: "600",
  },
  customUnitChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
  },
  customUnitChipSelected: {
    backgroundColor: Colors.accent,
    borderColor: Colors.accent,
  },
  customUnitChipText: {
    color: Colors.textPrimary,
    fontWeight: "600",
  },
  customUnitChipTextSelected: {
    color: "#fff",
  },
  amountDateRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 8,
  },
  amountDateField: {
    flex: 1,
  },
  // Receipt indicator dots
  receiptIndicatorRow: {
    flexGrow: 0,
    backgroundColor: "#fff",
  },
  receiptIndicatorRowContent: {
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "center",
    flexGrow: 1,
    paddingVertical: 2,
    paddingHorizontal: 12,
    gap: 14,
  },
  indicatorDotWrapper: {
    alignItems: "center",
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  indicatorDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
  },
  indicatorTriangle: {
    width: 0,
    height: 0,
    borderLeftWidth: 6,
    borderRightWidth: 6,
    borderTopWidth: 8,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderTopColor: "#1C1C4E",
    marginBottom: 3,
  },
  indicatorTriangleHidden: {
    width: 0,
    height: 0,
    borderLeftWidth: 6,
    borderRightWidth: 6,
    borderTopWidth: 8,
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
    borderTopColor: "transparent",
    marginBottom: 3,
  },
  buttonBarDivider: {
    height: 2,
    backgroundColor: "#a60d49",
    width: "100%",
  },
  submitButtonContainer: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    backgroundColor: "#fff",
  },
  submitButtonInner: {
    borderRadius: 25,
  },
  // Image carousel
  imageCarouselOuter: {
    overflow: "hidden",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#bbb",
  },
  carouselPage: {
    height: IMAGE_HEIGHT,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
  },
  carouselImage: {
    height: IMAGE_HEIGHT,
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
    width: "100%",
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    backgroundColor: "#f9f9f9",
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
  scanningText: {
    fontSize: 11,
    color: "#999",
    marginTop: 6,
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
  // Toast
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
  fullScreenOverlayRoot: {
    flex: 1,
    backgroundColor: "#000",
  },
});

export default ReceiptAdd;

const ScannerTooltip = ({ onDismiss }) => (
  <View style={localStyles.sideTipWrapper}>
    <View style={localStyles.sideTopTriangle} />
    <View style={localStyles.sideTipBox}>
      <Text style={localStyles.sideTipText}>
        Tap to scan your receipt. We'll auto-fill the details! ✨
      </Text>
      <TouchableOpacity onPress={onDismiss}>
        <Text style={localStyles.sideGotIt}>Got it</Text>
      </TouchableOpacity>
    </View>
  </View>
);
