import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import BigButton from '../components/BigButton';
import OdoDialog from '../components/OdoDialog';
import FuelDialog from '../components/FuelDialog';
import { useTripManager } from '../../hooks/useTripManager';
import { useComplianceMetrics } from '../../hooks/useComplianceMetrics';
import { useAdminEntryAvailability } from '../../hooks/useAdminEntryAvailability';
import ProgressGauge from '../components/ProgressGauge';
import StoppedView from './HomeScreen/StoppedView';
import ExpresswayEndConfirmDialog from './HomeScreen/ExpresswayEndConfirmDialog';
import RunStatusCard from './HomeScreen/RunStatusCard';
import HomeBottomNav from './HomeScreen/HomeBottomNav';
import HomeAiSummaryCard from './HomeScreen/HomeAiSummaryCard';
import { subscribeHomeEventsChanged } from './HomeScreen/homeEventsRefresh';
import {
  findRecordingBlockingDiagnostic,
  selectPendingExpresswayEndPrompt,
  summarizeDiagnostics,
  summarizeRecordingHealth,
  summarizeExpressway,
  summarizeLocation,
  summarizeRouteTracking,
} from './HomeScreen/homeStatusModel';
import {
  buildActiveOperationStatuses,
  buildRestMilestones,
  formatElapsedHoursMinutes,
  formatStartedClock,
} from './HomeScreen/activeOperationStatus';

import {
  getPendingExpresswayEndPrompt,
  getEventsByTripId,
  clearPendingExpresswayEndDecision,
  clearPendingExpresswayEndPrompt,
  getRouteTrackingMode,
  setRouteTrackingMode,
  DEFAULT_ROUTE_TRACKING_MODE,
  type PendingExpresswayEndPrompt,
} from '../../db/repositories';
import type { RouteTrackingMode } from '../../db/repositories';
import { openNativeSettings } from '../../services/routeTracking';
import {
  getNativeResidentLocationStatus,
  type NativeResidentLocationStatus,
} from '../../services/nativeResidentLocation';
import {
  commitAutomaticExpresswayEnd,
  commitAutomaticExpresswayKeep,
} from '../../services/nativeExpresswayPromptDecision';
import { cancelNativeExpresswayEndPrompt } from '../../services/nativeExpresswayPrompt';
import { runStartupDiagnostics, type StartupDiagnosticItem } from '../../services/startupDiagnostics';
import {
  checkNativeSetupReadiness,
  openAppPermissionSettings,
  openSystemLocationSettings,
  runNativeSetupStep,
} from '../../services/nativeSetup';
import { copyLatestAndroidApkUrl } from '../../services/appDistribution';
import { requestRouteTrackingSync } from '../../app/routeTrackingSignal';
import {
  BREAK_TO_REST_MODAL_STATE_EVENT,
  isBreakToRestModalOpen,
} from '../../app/breakToRestConfirmationSignal';
import {
  checkVoiceRecognitionAvailable,
  findVoiceCommand,
  listenVoiceCommandJa,
} from '../../services/voiceControl';
import {
  EXPRESSWAY_TOGGLE_DEFINITION,
  PERSISTED_BASIC_TOGGLE_DEFINITIONS,
  findOpenToggleSessionId,
  findOpenToggleStart,
} from '../../domain/togglePairing';

function expresswayPromptKey(prompt: PendingExpresswayEndPrompt): string {
  return JSON.stringify([
    prompt.tripId, prompt.promptId, prompt.detectedAt,
    prompt.reason?.nativeDetectionId, prompt.reason?.nativeGeneration,
  ]);
}

function fmtDateTime(ts?: string) {
  if (!ts) return '-';
  return new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));
}

const [
  REST_TOGGLE_DEFINITION,
  BREAK_TOGGLE_DEFINITION,
  LOAD_TOGGLE_DEFINITION,
  UNLOAD_TOGGLE_DEFINITION,
  FERRY_TOGGLE_DEFINITION,
  WORK_TOGGLE_DEFINITION,
] = PERSISTED_BASIC_TOGGLE_DEFINITIONS;

function OperationErrorNotice(props: { message: string; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '10px 12px',
        border: '1px solid rgba(248,113,113,0.55)',
        background: 'rgba(127,29,29,0.3)',
        color: '#fecaca',
        fontSize: 13,
      }}
    >
      <span>{props.message}</span>
      <button
        type="button"
        aria-label="エラーを閉じる"
        title="閉じる"
        onClick={props.onDismiss}
        style={{ border: 0, background: 'transparent', color: 'inherit', fontSize: 22, lineHeight: 1 }}
      >
        ×
      </button>
    </div>
  );
}

export default function HomeScreen() {
  const location = useLocation();
  const {
    tripId,
    events,
    loading,
    geoStatus,
    geoError,
    activeOperation,
    operationInProgress,
    operationError,
    clearOperationError,
    refresh,
    captureGeoOnce,
    handleStartTrip,
    handleEndTrip,
    handleStartRest,
    handleEndRest,
    handleToggleEvent,
    handleStartExpressway,
    requestExpresswayEnd,
    handleAddRefuel,
    handleAddFerry,
    handleAddPointMark,
  } = useTripManager();

  const {
    now,
    liveVm,
    activeDayMetrics,
    liveDrive,
  } = useComplianceMetrics(tripId, events);

  const [odoDialog, setOdoDialog] = useState<null | {
    kind: 'trip_start' | 'rest_start' | 'trip_end';
    initialValue?: number;
    voiceRequestId?: number;
  }>(null);
  const [fuelOpen, setFuelOpen] = useState(false);
  const [routeTrackingMode, setRouteTrackingModeState] = useState<RouteTrackingMode>(DEFAULT_ROUTE_TRACKING_MODE);
  const [routeTrackingError, setRouteTrackingError] = useState<string | null>(null);
  const [nativeLocationStatus, setNativeLocationStatus] = useState<NativeResidentLocationStatus | null>(null);
  const [startupDiagnostics, setStartupDiagnostics] = useState<StartupDiagnosticItem[]>([]);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [quickSetupRunning, setQuickSetupRunning] = useState(false);
  const [quickSetupMessage, setQuickSetupMessage] = useState<string | null>(null);
  const [apkUrlCopied, setApkUrlCopied] = useState(false);
  const [apkUrlCopying, setApkUrlCopying] = useState(false);
  const [nativeSettingsOpen, setNativeSettingsOpen] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceLastText, setVoiceLastText] = useState<string | null>(null);
  const [voiceResult, setVoiceResult] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [breakToRestModalOpen, setBreakToRestModalOpen] = useState(isBreakToRestModalOpen);
  const [expresswayEndConfirmation, setExpresswayEndConfirmation] = useState<null | { source: 'automatic' }>(null);
  const [pendingExpresswayEndPrompt, setPendingExpresswayEndPromptState] = useState<PendingExpresswayEndPrompt | null>(null);
  const [expresswayEndBusy, setExpresswayEndBusy] = useState(false);
  const [expresswayEndError, setExpresswayEndError] = useState<string | null>(null);
  const [expresswayActionMessage, setExpresswayActionMessage] = useState<string | null>(null);
  // Suppress only the failed prompt for this mounted screen; never persist a decision.
  const dismissedExpresswayPrompt = useRef<string | null>(null);
  const latestExpresswayPrompt = useRef<string | null>(null);
  const failedExpresswayPrompt = useRef<string | null>(null);
  const canOpenAdmin = useAdminEntryAvailability();

  const apkUrlCopyTimer = useRef<number | null>(null);
  const setupAwaitingResume = useRef(false);
  const setupResumeCheckRunning = useRef(false);
  const isNative = Capacitor.isNativePlatform();
  const isAndroidNative = isNative && Capacitor.getPlatform() === 'android';

  // Native recognition can resolve after navigation or a manual operation.
  // Only the unchanged, committed screen context may dispatch its result.
  const voiceRequestState = useRef({ mounted: false, pending: false, sequence: 0, contextRevision: 0 });
  const voiceEndConfirmationRef = useRef<null | { requestId: number; contextKey: string }>(null);
  const voiceEventsKey = useMemo(() => JSON.stringify(events), [events]);
  const voiceOperationContextKey = JSON.stringify([
    location.key, location.pathname, location.search, location.hash,
    tripId, voiceEventsKey, loading, operationInProgress, activeOperation,
    breakToRestModalOpen, expresswayEndConfirmation, expresswayEndBusy,
    fuelOpen, nativeSettingsOpen,
  ]);
  const voiceCommittedContextKey = useRef(voiceOperationContextKey);

  useLayoutEffect(() => {
    const state = voiceRequestState.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      state.sequence += 1;
      state.pending = false;
      voiceEndConfirmationRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    voiceRequestState.current.contextRevision += 1;
    voiceCommittedContextKey.current = voiceOperationContextKey;
    const confirmation = voiceEndConfirmationRef.current;
    if (confirmation && (confirmation.contextKey !== voiceOperationContextKey
      || odoDialog?.voiceRequestId !== confirmation.requestId)) {
      voiceEndConfirmationRef.current = null;
      setOdoDialog(current => current?.voiceRequestId != null ? null : current);
    }
  }, [voiceOperationContextKey, odoDialog]);

  useEffect(() => subscribeHomeEventsChanged(refresh), [refresh]);

  useEffect(() => {
    const syncModalState = () => setBreakToRestModalOpen(isBreakToRestModalOpen());
    window.addEventListener(BREAK_TO_REST_MODAL_STATE_EVENT, syncModalState);
    return () => window.removeEventListener(BREAK_TO_REST_MODAL_STATE_EVENT, syncModalState);
  }, []);

  useEffect(() => {
    if (!breakToRestModalOpen) return;
    // The due confirmation is modal and takes priority over optional Home
    // dialogs so a hidden dialog cannot reappear after the decision.
    setOdoDialog(null);
    setFuelOpen(false);
    setNativeSettingsOpen(false);
    setExpresswayEndConfirmation(null);
    setExpresswayEndError(null);
  }, [breakToRestModalOpen]);

  const openToggleStarts = useMemo(() => ({
    rest: findOpenToggleStart(events, REST_TOGGLE_DEFINITION),
    break: findOpenToggleStart(events, BREAK_TOGGLE_DEFINITION),
    load: findOpenToggleStart(events, LOAD_TOGGLE_DEFINITION),
    unload: findOpenToggleStart(events, UNLOAD_TOGGLE_DEFINITION),
    ferry: findOpenToggleStart(events, FERRY_TOGGLE_DEFINITION),
    work: findOpenToggleStart(events, WORK_TOGGLE_DEFINITION),
    expressway: findOpenToggleStart(events, EXPRESSWAY_TOGGLE_DEFINITION),
  }), [events]);
  const openRestSessionId = useMemo(
    () => findOpenToggleSessionId(events, REST_TOGGLE_DEFINITION),
    [events],
  );

  const loadActive = openToggleStarts.load !== null;
  const unloadActive = openToggleStarts.unload !== null;
  const breakActive = openToggleStarts.break !== null;
  const restActive = openToggleStarts.rest !== null;
  const expresswayActive = openToggleStarts.expressway !== null;
  const ferryActive = openToggleStarts.ferry !== null;
  const workActive = openToggleStarts.work !== null;
  const operationsDisabled = loading
    || operationInProgress
    || expresswayEndBusy
    || breakToRestModalOpen
    || expresswayEndConfirmation != null;
  const expresswayPending = activeOperation === 'expressway-start'
    ? 'start'
    : activeOperation === 'expressway-end'
      ? 'end'
      : null;

  useEffect(() => {
    if (!tripId || !expresswayActive) {
      setPendingExpresswayEndPromptState(null);
      setExpresswayEndConfirmation(current => current?.source === 'automatic' ? null : current);
      return;
    }
    let active = true;
    const syncPendingPrompt = async () => {
      try {
        const prompt = await getPendingExpresswayEndPrompt();
        if (!active) return;
        const currentPrompt = selectPendingExpresswayEndPrompt({
          activeTripId: tripId,
          expresswayActive,
          prompt,
          events,
        });
        setPendingExpresswayEndPromptState(currentPrompt);
        const promptKey = currentPrompt ? expresswayPromptKey(currentPrompt) : null;
        latestExpresswayPrompt.current = promptKey;
        if (failedExpresswayPrompt.current && failedExpresswayPrompt.current !== promptKey) {
          failedExpresswayPrompt.current = null;
          setExpresswayEndError(null);
        }
        if (currentPrompt && !breakToRestModalOpen && promptKey !== dismissedExpresswayPrompt.current) {
          setExpresswayEndConfirmation(current => promptKey === dismissedExpresswayPrompt.current
            ? current : current ?? { source: 'automatic' });
        } else if (!currentPrompt || promptKey === dismissedExpresswayPrompt.current) {
          setExpresswayEndConfirmation(current => current?.source === 'automatic' ? null : current);
        }
      } catch {
        // A persisted prompt is checked again on the next visibility/poll cycle.
      }
    };
    void syncPendingPrompt();
    const intervalId = window.setInterval(() => void syncPendingPrompt(), 3000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void syncPendingPrompt();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [breakToRestModalOpen, events, expresswayActive, tripId]);

  const activeStatuses = useMemo(
    () => buildActiveOperationStatuses(events, liveDrive),
    [events, liveDrive],
  );
  const activeRestStatus = activeStatuses.find(status => status.kind === 'rest');
  const restMilestones = useMemo(
    () => activeRestStatus ? buildRestMilestones(activeRestStatus.startedAt) : [],
    [activeRestStatus],
  );

  const canStartBasicOperation = !ferryActive && !loadActive && !breakActive && !restActive && !unloadActive && !workActive;
  const canStartRest = canStartBasicOperation;
  const canStartLoad = canStartBasicOperation;
  const canStartUnload = canStartBasicOperation;
  const canStartBreak = canStartBasicOperation;
  const canStartWork = canStartBasicOperation;
  const canStartFerry = !ferryActive && !loadActive && !breakActive && !unloadActive && !workActive;

  const runExpresswayStart = async () => {
    if (operationInProgress) return;
    return handleStartExpressway();
  };

  const invalidateAutomaticExpresswayPrompt = async () => {
    if (!tripId) return;
    setPendingExpresswayEndPromptState(null);
    setExpresswayEndConfirmation(null);
    await Promise.allSettled([
      cancelNativeExpresswayEndPrompt(tripId),
      clearPendingExpresswayEndDecision(tripId),
      clearPendingExpresswayEndPrompt(tripId),
    ]);
  };

  const runImmediateExpresswayEnd = async (source: 'manual_button' | 'voice') => {
    if (!tripId || operationInProgress || expresswayEndBusy) return false;
    setExpresswayEndBusy(true);
    setExpresswayEndError(null);
    setExpresswayActionMessage(null);
    const completed = (await requestExpresswayEnd(source))?.status === 'completed';
    if (completed) {
      await invalidateAutomaticExpresswayPrompt();
      setExpresswayActionMessage('高速道路を終了しました。出口ICを確認しています。');
      if (source === 'voice') setVoiceResult('実行しました: 高速道路終了');
      setExpresswayEndBusy(false);
      return true;
    }

    // The local event is authoritative. Native fast-apply can fail after the
    // event was committed, so re-read before offering a dangerous duplicate.
    try {
      const latestEvents = await getEventsByTripId(tripId);
      const stillOpen = findOpenToggleStart(latestEvents, EXPRESSWAY_TOGGLE_DEFINITION) !== null;
      await refresh();
      if (!stillOpen) {
        await invalidateAutomaticExpresswayPrompt();
        clearOperationError();
        requestRouteTrackingSync();
        setExpresswayActionMessage('高速道路の終了は保存済みです。端末同期を再試行します。');
        if (source === 'voice') setVoiceResult('高速道路の終了は保存済みです。端末同期を再試行します。');
        setExpresswayEndBusy(false);
        return true;
      }
    } catch {
      // Keep the open-state error below when authoritative state cannot be read.
    }
    const message = '高速道路の終了を記録できませんでした。通信と位置情報を確認して、もう一度お試しください。';
    setExpresswayEndError(message);
    if (source === 'voice') setVoiceError(message);
    setExpresswayEndBusy(false);
    return false;
  };

  const requestExpresswayToggle = (action: 'start' | 'end') => {
    if (operationInProgress || breakToRestModalOpen) return;
    if (action === 'end') {
      if (!expresswayActive) return;
      void runImmediateExpresswayEnd('manual_button');
      return;
    }
    setExpresswayActionMessage(null);
    void runExpresswayStart();
  };

  const continueExpressway = async () => {
    if (expresswayEndBusy) return;
    const source = expresswayEndConfirmation?.source;
    const pendingPrompt = source === 'automatic' ? pendingExpresswayEndPrompt : null;
    setExpresswayEndBusy(true);
    if (pendingPrompt) {
      try {
        await commitAutomaticExpresswayKeep({
          isAndroidNative,
          prompt: pendingPrompt,
          decidedAt: new Date().toISOString(),
        });
        requestRouteTrackingSync();
        setPendingExpresswayEndPromptState(null);
      } catch {
        const failedKey = expresswayPromptKey(pendingPrompt);
        if (latestExpresswayPrompt.current === failedKey) {
          failedExpresswayPrompt.current = failedKey;
          setExpresswayEndError('高速道路の継続状態を保存できませんでした。もう一度お試しください。');
        }
        setExpresswayEndBusy(false);
        return;
      }
    }
    setExpresswayEndConfirmation(null);
    setExpresswayEndError(null);
    setExpresswayEndBusy(false);
  };

  const dismissFailedExpresswayPrompt = () => {
    if (expresswayEndBusy || operationInProgress || !expresswayEndError || !failedExpresswayPrompt.current) return;
    dismissedExpresswayPrompt.current = failedExpresswayPrompt.current;
    failedExpresswayPrompt.current = null;
    setExpresswayEndConfirmation(null);
    setExpresswayEndError(null);
    setExpresswayActionMessage('自動確認を閉じました。状態を確認し、必要なら「高速道路終了」を押してください。');
  };

  const confirmExpresswayEnd = async () => {
    if (!expresswayEndConfirmation || expresswayEndBusy || operationInProgress) return;
    const source = expresswayEndConfirmation.source;
    const attemptPrompt = pendingExpresswayEndPrompt;
    setExpresswayEndBusy(true);
    setExpresswayEndError(null);
    let completed = false;
    if (source === 'automatic' && pendingExpresswayEndPrompt?.tripId === tripId) {
      try {
        await commitAutomaticExpresswayEnd({
          isAndroidNative,
          prompt: pendingExpresswayEndPrompt,
        });
        setPendingExpresswayEndPromptState(null);
        requestRouteTrackingSync();
        await refresh();
        completed = true;
      } catch {
        completed = false;
      }
    }
    if (completed) {
      setExpresswayEndConfirmation(null);
    } else {
      const message = '高速道路の終了を記録できませんでした。通信と位置情報を確認して、もう一度お試しください。';
      if (attemptPrompt && latestExpresswayPrompt.current === expresswayPromptKey(attemptPrompt)) {
        failedExpresswayPrompt.current = expresswayPromptKey(attemptPrompt);
        setExpresswayEndError(message);
      }
    }
    setExpresswayEndBusy(false);
  };

  const runVoiceCommand = async () => {
    const requestState = voiceRequestState.current;
    if (!requestState.mounted || requestState.pending) return;
    if (breakToRestModalOpen) {
      setVoiceError('休息への変更確認を完了してください。');
      return;
    }
    if (loading || operationInProgress || expresswayEndBusy || expresswayEndConfirmation
      || odoDialog || fuelOpen || nativeSettingsOpen) {
      setVoiceError('別の操作を完了してから、もう一度お試しください。');
      return;
    }
    if (!isNative) {
      setVoiceError('音声コマンドはネイティブ版で利用できます。');
      return;
    }
    if (!voiceAvailable) {
      setVoiceError('この端末では音声入力を利用できません。');
      return;
    }
    requestState.pending = true;
    const requestId = ++requestState.sequence;
    const contextRevision = requestState.contextRevision;
    setVoiceListening(true);
    setVoiceError(null);
    setVoiceResult(null);
    setVoiceLastText(null);
    let commandAccepted = false;
    try {
      const matches = await listenVoiceCommandJa();
      if (!requestState.mounted || requestState.sequence !== requestId
        || requestState.contextRevision !== contextRevision) return;
      if (matches.length === 0) throw new Error('音声を認識できませんでした。');
      setVoiceLastText(matches[0]);
      const parsed = findVoiceCommand(matches);
      if (!parsed) throw new Error('音声候補の意味や数値を確定できませんでした。画面から操作するか、一つの操作を言い直してください。');
      setVoiceLastText(parsed.raw);
      commandAccepted = true;

      let operationAttempted = false;
      let operationSucceeded = false;
      let unavailableReason: string | null = null;
      let followUpMessage: string | null = null;
      switch (parsed.kind) {
        case 'trip_start':
          if (!tripId) {
            if (parsed.odoKm != null) {
              operationAttempted = true;
              operationSucceeded = (await handleStartTrip(parsed.odoKm)) != null;
            } else {
              setOdoDialog({ kind: 'trip_start' });
              followUpMessage = '開始ODOを入力してください。';
            }
          } else unavailableReason = 'すでに運行中です。';
          break;
        case 'trip_end':
          if (tripId) {
            voiceEndConfirmationRef.current = { requestId, contextKey: voiceOperationContextKey };
            setOdoDialog({ kind: 'trip_end', initialValue: parsed.odoKm, voiceRequestId: requestId });
            followUpMessage = parsed.odoKm != null
              ? '終了ODOを確認して、運行終了を押してください。'
              : '終了ODOを入力してください。';
          } else unavailableReason = '開始中の運行がありません。';
          break;
        case 'rest_start':
          if (tripId && canStartRest) {
            if (parsed.odoKm != null) {
              operationAttempted = true;
              operationSucceeded = (await handleStartRest(parsed.odoKm)) != null;
            } else {
              setOdoDialog({ kind: 'rest_start' });
              followUpMessage = '休息開始ODOを入力してください。';
            }
          } else unavailableReason = tripId ? '別の作業中のため休息を開始できません。' : '開始中の運行がありません。';
          break;
        case 'rest_end':
          if (tripId && restActive && openRestSessionId) {
            operationAttempted = true;
            operationSucceeded = (await handleEndRest(openRestSessionId)) != null;
          } else unavailableReason = '終了できる休息がありません。';
          break;
        case 'break_start':
          if (tripId && canStartBreak) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('break', 'start')) === true;
          } else unavailableReason = tripId ? '別の作業中のため休憩を開始できません。' : '開始中の運行がありません。';
          break;
        case 'break_end':
          if (tripId && breakActive) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('break', 'end')) === true;
          } else unavailableReason = '終了できる休憩がありません。';
          break;
        case 'load_start':
          if (tripId && canStartLoad) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('load', 'start')) === true;
          } else unavailableReason = tripId ? '別の作業中のため積込を開始できません。' : '開始中の運行がありません。';
          break;
        case 'load_end':
          if (tripId && loadActive) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('load', 'end')) === true;
          } else unavailableReason = '終了できる積込がありません。';
          break;
        case 'unload_start':
          if (tripId && canStartUnload) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('unload', 'start')) === true;
          } else unavailableReason = tripId ? '別の作業中のため荷卸を開始できません。' : '開始中の運行がありません。';
          break;
        case 'unload_end':
          if (tripId && unloadActive) {
            operationAttempted = true;
            operationSucceeded = (await handleToggleEvent('unload', 'end')) === true;
          } else unavailableReason = '終了できる荷卸がありません。';
          break;
        case 'expressway_start':
          if (tripId && !expresswayActive) {
            operationAttempted = true;
            operationSucceeded = (await runExpresswayStart()) === true;
          } else unavailableReason = tripId ? 'すでに高速道路を記録中です。' : '開始中の運行がありません。';
          break;
        case 'expressway_end':
          if (tripId && expresswayActive) {
            operationAttempted = true;
            operationSucceeded = await runImmediateExpresswayEnd('voice');
          } else unavailableReason = '終了できる高速区間がありません。';
          break;
        case 'boarding':
          if (tripId && canStartFerry) {
            operationAttempted = true;
            operationSucceeded = (await handleAddFerry('boarding')) === true;
          } else unavailableReason = tripId ? '現在の作業を終了してから乗船を記録してください。' : '開始中の運行がありません。';
          break;
        case 'disembark':
          if (tripId && ferryActive) {
            operationAttempted = true;
            operationSucceeded = (await handleAddFerry('disembark')) === true;
          } else unavailableReason = '下船できるフェリー記録がありません。';
          break;
        case 'geo_refresh': {
          operationAttempted = true;
          const result = await captureGeoOnce();
          operationSucceeded = !!result.geo;
          if (!operationSucceeded) unavailableReason = '位置情報を取得できませんでした。端末設定を確認してください。';
          break;
        }
        case 'point_mark':
          if (tripId) {
            operationAttempted = true;
            operationSucceeded = (await handleAddPointMark(parsed.raw)) === true;
          } else unavailableReason = '開始中の運行がありません。';
          break;
      }
      if (!requestState.mounted || requestState.sequence !== requestId) return;
      if (followUpMessage) {
        setVoiceResult(followUpMessage);
        return;
      }
      if (unavailableReason) throw new Error(unavailableReason);
      if (!operationAttempted) throw new Error('この操作は現在実行できません。');
      if (!operationSucceeded) throw new Error('操作を完了できませんでした。画面の案内を確認してください。');
      setVoiceResult(`実行しました: ${parsed.raw}`);
    } catch (e: any) {
      if (requestState.mounted && requestState.sequence === requestId
        && (commandAccepted || requestState.contextRevision === contextRevision)) {
        setVoiceError(e?.message ?? '音声操作に失敗しました。');
      }
    } finally {
      if (requestState.sequence === requestId) {
        requestState.pending = false;
        if (requestState.mounted) setVoiceListening(false);
      }
    }
  };

  const copyLatestApkUrl = async () => {
    setApkUrlCopying(true);
    setApkUrlCopied(false);
    setRouteTrackingError(null);
    setQuickSetupMessage('最新APKの公開状況を確認しています…');
    try {
      const result = await copyLatestAndroidApkUrl();
      setApkUrlCopied(true);
      setQuickSetupMessage(`公開版 v${result.release.latestVersion} のダウンロードURLをコピーしました`);
      if (apkUrlCopyTimer.current != null) window.clearTimeout(apkUrlCopyTimer.current);
      apkUrlCopyTimer.current = window.setTimeout(() => setApkUrlCopied(false), 2000);
    } catch (error: any) {
      setQuickSetupMessage(null);
      setRouteTrackingError(error?.message ?? '最新版APKを確認できないためコピーを停止しました。通信状態を確認してください。');
    } finally {
      setApkUrlCopying(false);
    }
  };

  const refreshNativeStatus = useCallback(async () => {
    if (!isAndroidNative) {
      setNativeLocationStatus(null);
      return;
    }
    try {
      const status = await getNativeResidentLocationStatus();
      setNativeLocationStatus(status);
    } catch {
      setRouteTrackingError('バックグラウンド記録の状態を確認できませんでした。再診断してください。');
    }
  }, [isAndroidNative]);

  const refreshDiagnostics = useCallback(async () => {
    setDiagnosticsLoading(true);
    setRouteTrackingError(null);
    const [diagnosticResult, nativeStatusResult] = await Promise.allSettled([
      runStartupDiagnostics(),
      isAndroidNative ? getNativeResidentLocationStatus() : Promise.resolve(null),
    ]);
    if (diagnosticResult.status === 'fulfilled') {
      setStartupDiagnostics(diagnosticResult.value);
    } else {
      setStartupDiagnostics([]);
      setRouteTrackingError('端末状態を診断できませんでした。もう一度お試しください。');
    }
    if (nativeStatusResult.status === 'fulfilled') {
      setNativeLocationStatus(nativeStatusResult.value);
    } else if (isAndroidNative) {
      setRouteTrackingError('バックグラウンド記録の状態を確認できませんでした。再診断してください。');
    }
    setDiagnosticsLoading(false);
  }, [isAndroidNative]);

  const verifySetupAfterReturn = useCallback(async () => {
    if (!isAndroidNative || setupResumeCheckRunning.current) return;
    setupResumeCheckRunning.current = true;
    setupAwaitingResume.current = false;
    try {
      const readiness = await checkNativeSetupReadiness({ fresh: true });
      requestRouteTrackingSync();
      await refreshDiagnostics();
      if (readiness.ready) {
        setQuickSetupMessage('位置記録の設定と常駐サービスを確認しました。');
      } else if (readiness.activeStep) {
        setQuickSetupMessage(`${readiness.activeStep.label}: ${readiness.activeStep.detail}`);
      }
    } catch {
      setRouteTrackingError('端末設定の最新状態を確認できませんでした。もう一度お試しください。');
    } finally {
      setupResumeCheckRunning.current = false;
    }
  }, [isAndroidNative, refreshDiagnostics]);

  const runQuickSetup = async () => {
    if (!isAndroidNative || quickSetupRunning) return;
    setQuickSetupRunning(true);
    setQuickSetupMessage(null);
    setRouteTrackingError(null);
    try {
      const readiness = await checkNativeSetupReadiness({ fresh: true });
      const step = readiness.activeStep;
      if (!step || step.id === 'native-only') {
        await verifySetupAfterReturn();
        return;
      }
      setQuickSetupMessage(`${step.label}: ${step.instruction ?? step.detail}`);
      const result = await runNativeSetupStep(step.id);
      if (result.opened) {
        setupAwaitingResume.current = true;
        setQuickSetupMessage(`${step.label}の設定画面を開きました。設定後にTrackLogへ戻ると自動確認します。`);
        return;
      }
      await verifySetupAfterReturn();
    } catch {
      setQuickSetupMessage('端末設定を開けませんでした。もう一度お試しください。');
      setRouteTrackingError('端末設定を確認してください。');
    } finally {
      setQuickSetupRunning(false);
    }
  };

  useEffect(() => {
    if (!isAndroidNative) return;
    let active = true;
    let resumeListener: { remove(): void } | null = null;
    let stateListener: { remove(): void } | null = null;
    const handleReturn = () => {
      if (!active || !setupAwaitingResume.current) return;
      void verifySetupAfterReturn();
    };
    void CapacitorApp.addListener('resume', handleReturn).then(listener => {
      if (active) resumeListener = listener;
      else void listener.remove();
    });
    void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) handleReturn();
    }).then(listener => {
      if (active) stateListener = listener;
      else void listener.remove();
    });
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') handleReturn();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      void resumeListener?.remove();
      void stateListener?.remove();
    };
  }, [isAndroidNative, verifySetupAfterReturn]);

  const changeRouteTrackingMode = async (mode: RouteTrackingMode) => {
    if (mode === routeTrackingMode) return;
    setRouteTrackingError(null);
    try {
      const saved = await setRouteTrackingMode(mode);
      setRouteTrackingModeState(saved);
      requestRouteTrackingSync();
      await refreshNativeStatus();
    } catch {
      setRouteTrackingError('位置記録モードを変更できませんでした。もう一度お試しください。');
    }
  };

  useEffect(() => {
    const init = async () => {
      try {
        const mode = await getRouteTrackingMode();
        setRouteTrackingModeState(mode);
      } catch {
        setRouteTrackingError('位置記録モードを読み込めませんでした。');
      }
      if (isNative) setVoiceAvailable(await checkVoiceRecognitionAvailable());
      await refreshDiagnostics();
    };
    void init();
    return () => {
      if (apkUrlCopyTimer.current != null) window.clearTimeout(apkUrlCopyTimer.current);
    };
  }, [isNative, refreshDiagnostics]);

  useEffect(() => {
    if (!isAndroidNative) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refreshDiagnostics();
    };
    const intervalId = window.setInterval(() => void refreshNativeStatus(), 15000);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [isAndroidNative, refreshDiagnostics, refreshNativeStatus]);

  const diagnosticSummary = summarizeDiagnostics(startupDiagnostics, diagnosticsLoading);
  const locationSummary = summarizeLocation(geoStatus, geoError);
  const routeSummary = summarizeRouteTracking({
    tripActive: !!tripId,
    isAndroidNative,
    nativeStatus: nativeLocationStatus,
    routeTrackingError,
  });
  const expresswaySummary = useMemo(
    () => summarizeExpressway(events, openToggleStarts.expressway),
    [events, openToggleStarts.expressway],
  );
  const recordingBlockingDiagnostic = findRecordingBlockingDiagnostic(startupDiagnostics);
  const routeRecordingUnhealthy = routeSummary.recordingBlocked
    || recordingBlockingDiagnostic != null;
  const recordingHealth = summarizeRecordingHealth(routeSummary, recordingBlockingDiagnostic);
  const routeRecordingCause = routeSummary.recordingBlocked
    ? routeSummary.detail
    : recordingBlockingDiagnostic?.detail ?? '位置記録の端末設定を確認してください。';
  const statusCard = (
    <RunStatusCard
      route={routeSummary}
      expressway={expresswaySummary}
      location={locationSummary}
      diagnostics={diagnosticSummary}
      diagnosticItems={startupDiagnostics}
      compact={false}
      isAndroidNative={isAndroidNative}
      diagnosticsLoading={diagnosticsLoading}
      quickSetupRunning={quickSetupRunning}
      quickSetupMessage={quickSetupMessage}
      onRefreshDiagnostics={() => void refreshDiagnostics()}
      onQuickSetup={() => void runQuickSetup()}
    />
  );

  if (!tripId) {
    return (
      <div className="start-hero">
        <div className="start-hero__frame">
          <div className="start-hero__nav">
            <div className="start-hero__brand">
              <div className="start-hero__brand-mark" aria-hidden="true" />
              <div>
                <div className="start-hero__brand-name">TrackLog</div>
                <div className="start-hero__brand-sub">運行記録</div>
              </div>
            </div>
          </div>
          <div className="start-hero__content">
            <div className="start-hero__primary">
              <div className="start-hero__panel start-hero__panel--hero">
                <div className="start-hero__eyebrow">出発前チェック</div>
                <div className="start-hero__title">今日の運行を開始</div>
                <div className="start-hero__subtitle">開始ODOを入力して、記録を開始します。</div>
                {operationError && (
                  <OperationErrorNotice message={operationError} onDismiss={clearOperationError} />
                )}
                <div className="start-hero__actions">
                  <BigButton
                    label={operationInProgress ? '処理中…' : loading ? '読み込み中…' : '運行開始'}
                    hint="開始ODOを入力して記録開始"
                    disabled={operationsDisabled}
                    onClick={() => setOdoDialog({ kind: 'trip_start' })}
                  />
                  <Link className="home-record-review" to="/operation-plan">
                    出発前の予定を見る<span>運行開始せずに確認</span>
                  </Link>
                </div>
              </div>
              <HomeAiSummaryCard
                disabled={operationsDisabled || odoDialog != null}
                dialogBlocked={odoDialog != null}
              />
            </div>
            {statusCard}
          </div>
          <details id="home-stopped-more" className="home-detail-drawer home-stopped-more">
            <summary>その他</summary>
            <div className="home-detail-drawer__links">
              <Link to="/settings">同期・端末設定</Link>
              {canOpenAdmin && <Link to="/admin">管理画面</Link>}
            </div>
          </details>
          <OdoDialog
            open={odoDialog?.kind === 'trip_start' && !operationInProgress}
            title="運行開始"
            description="開始時のオドメーター（km）を入力してください"
            confirmText="運行開始"
            onCancel={() => setOdoDialog(null)}
            onConfirm={odoKm => {
              setOdoDialog(null);
              handleStartTrip(odoKm);
            }}
          />
          <HomeBottomNav moreTarget="home-stopped-more" />
        </div>
      </div>
    );
  }

  const tripStart = events.find(e => e.type === 'trip_start') as any;
  const tripElapsed = tripStart?.ts ? now - new Date(tripStart.ts).getTime() : null;
  const effectiveExpresswayActive = expresswayPending ? expresswayPending === 'start' : expresswayActive;
  const expresswayAction = effectiveExpresswayActive ? 'end' : 'start';
  const expresswayButtonClass = `big-button--expressway-hero ${
    effectiveExpresswayActive ? 'big-button--expressway-end' : 'big-button--expressway-start'
  }${expresswayPending ? ' big-button--pending' : ''}`;
  const expresswayButtonLabel = expresswayPending
    ? expresswayPending === 'start'
      ? '高速道路開始中…'
      : '高速道路終了中…'
    : effectiveExpresswayActive
      ? '高速道路終了'
      : '高速道路開始';
  const homeModalOpen = breakToRestModalOpen || expresswayEndConfirmation != null;

  return (
    <div className="home-backdrop">
      <div
        className="home-shell"
        aria-hidden={homeModalOpen ? true : undefined}
        style={homeModalOpen ? { pointerEvents: 'none', userSelect: 'none' } : undefined}
      >
        <header className="home-unified-header">
          <div className="home-unified-header__brand"><span className="home-unified-header__emblem" aria-hidden="true" />TrackLog</div>
          <div className={`home-recording-health home-recording-health--${recordingHealth.tone}`}>
            <span aria-hidden="true" />
            {recordingHealth.value}
          </div>
        </header>

        <section className="home-trip-heading" aria-labelledby="trip-heading-title">
          <div className="home-trip-heading__icon" aria-hidden="true">◉</div>
          <div>
            <h1 id="trip-heading-title">運行中</h1>
            <span>開始 {fmtDateTime(tripStart?.ts)}</span>
          </div>
          <strong>{tripElapsed != null ? formatElapsedHoursMinutes(tripStart.ts, now) : '-'}</strong>
        </section>

        <HomeAiSummaryCard
          activeTripId={tripId}
          activeStartTs={events.find(event => event.type === 'trip_start')?.ts}
          disabled={operationsDisabled || odoDialog != null || fuelOpen || nativeSettingsOpen}
          dialogBlocked={breakToRestModalOpen || expresswayEndConfirmation != null || odoDialog != null || fuelOpen || nativeSettingsOpen}
        />

        {operationError && (
          <OperationErrorNotice message={operationError} onDismiss={clearOperationError} />
        )}

        {routeRecordingUnhealthy && (
          <section className="home-recording-stopped" role="alert" aria-labelledby="recording-stopped-title">
            <div className="home-recording-stopped__icon" aria-hidden="true">!</div>
            <div className="home-recording-stopped__copy">
              <h2 id="recording-stopped-title">位置記録が停止しています</h2>
              <p>{routeRecordingCause}</p>
              {quickSetupMessage && <span>{quickSetupMessage}</span>}
            </div>
            <button
              type="button"
              onClick={() => isAndroidNative ? void runQuickSetup() : void refreshDiagnostics()}
              disabled={quickSetupRunning || diagnosticsLoading}
            >
              {quickSetupRunning || diagnosticsLoading ? '確認中…' : '設定を確認して復旧'}
            </button>
          </section>
        )}

        <section className="home-current-status" aria-labelledby="current-status-title">
          <h2 id="current-status-title" className="home-panel-title">現在の状態</h2>
          <div className="home-active-status-list">
            {activeStatuses.map(status => (
              <div key={status.channel} className={`home-active-status home-active-status--${status.channel}`}>
                <div className="home-active-status__icon" aria-hidden="true">
                  {status.kind === 'rest' ? '▰' : status.channel === 'ferry' ? '⛴' : status.channel === 'expressway' ? '⌁' : '●'}
                </div>
                <div className="home-active-status__copy">
                  <strong>{status.label}</strong>
                  {status.annotation && <span>{status.annotation}</span>}
                </div>
                <div className="home-active-status__time">
                  <strong>{formatElapsedHoursMinutes(status.startedAt, now)}</strong>
                  <span>{formatStartedClock(status.startedAt)}{status.startedLabel}</span>
                </div>
              </div>
            ))}
            {activeStatuses.length === 0 && <div className="home-empty-status">稼働中の作業はありません</div>}
          </div>

          {activeRestStatus && (
            <div className="home-rest-guide" aria-label="休息開始からの目安">
              <span className="home-rest-guide__label">休息開始からの目安</span>
              <div className="home-rest-guide__times">
                {restMilestones.map(item => (
                  <span key={item.hours}><small>{item.hours}時間後</small><strong>{item.clock}</strong></span>
                ))}
              </div>
            </div>
          )}

          <div className={`home-continuous-drive ${liveDrive.continuousDriveExceeded ? 'home-continuous-drive--warning' : ''}`}>
            <div>
              <span>連続運転</span>
              <strong>{liveDrive.driveSinceResetMinutes}分</strong>
            </div>
            <div>
              <span>{liveDrive.continuousDriveExceeded ? '4時間を超過' : '次の休憩まで'}</span>
              <strong>
                {liveDrive.continuousDriveExceeded
                  ? `${liveDrive.driveSinceResetMinutes - 240}分超過`
                  : `残り${liveDrive.remainingUntilLimitMinutes}分`}
              </strong>
            </div>
            <small>4時間30分まで残り {liveDrive.remainingUntilEmergencyLimitMinutes}分</small>
          </div>
        </section>

        <section className="home-expressway-section" aria-label="高速道路操作">
          <BigButton
            label={expresswayButtonLabel}
            hint={expresswayPending ? '位置情報とIC名を記録しています' : effectiveExpresswayActive ? '押すと確認なしで終了します' : undefined}
            variant="neutral"
            className={expresswayButtonClass}
            disabled={operationsDisabled || expresswayEndBusy}
            onClick={() => requestExpresswayToggle(expresswayAction)}
          />
          {expresswayActionMessage && <div className="home-inline-success" role="status">{expresswayActionMessage}</div>}
          {expresswayEndError && !expresswayEndConfirmation && <div className="home-inline-alert" role="alert">{expresswayEndError}</div>}
        </section>

        <StoppedView
          disabled={operationsDisabled}
          loadActive={loadActive}
          unloadActive={unloadActive}
          breakActive={breakActive}
          restActive={restActive}
          ferryActive={ferryActive}
          canStartLoad={canStartLoad}
          canStartUnload={canStartUnload}
          canStartBreak={canStartBreak}
          canStartRest={canStartRest}
          canStartFerry={canStartFerry}
          onOdoDialog={kind => setOdoDialog({ kind })}
          onToggle={handleToggleEvent}
          onRestEnd={() => openRestSessionId && handleEndRest(openRestSessionId)}
          onFerry={handleAddFerry}
          onRefuel={() => setFuelOpen(true)}
          workActive={workActive}
          canStartWork={canStartWork}
          onVoiceCommand={runVoiceCommand}
          voiceAvailable={voiceAvailable}
          voiceListening={voiceListening}
          voiceLastText={voiceLastText}
          voiceResult={voiceResult}
          voiceError={voiceError}
        />

        <Link className="home-record-review" to="/operation-plan">
          運行工程表<span>配車の予定・次の行き先</span>
        </Link>
        <Link className="home-record-review" to={`/trip/${tripId}`}>
          記録を確認・修正<span>IC名・時刻・日報</span>
        </Link>

        <details id="home-more" className="home-detail-drawer">
          <summary>詳細・設定</summary>
          <div className="home-detail-drawer__links">
            <Link to={`/trip/${tripId}`}>運行詳細</Link>
            {canOpenAdmin && <Link to="/admin">管理画面</Link>}
            <Link to="/settings">同期・端末設定</Link>
            {isNative && <button type="button" onClick={() => setNativeSettingsOpen(true)}>位置記録の設定</button>}
          </div>
          {statusCard}
          <div className="home-detail-grid">
            <div className="card home-info-card">
              <div className="home-section-label">法令チェック</div>
              <div className="home-gauge-row">
                <ProgressGauge value={liveDrive.driveSinceResetMinutes} max={240} label="連続運転" color={liveDrive.continuousDriveExceeded ? '#ef4444' : '#3b82f6'} size={100} />
                <ProgressGauge value={activeDayMetrics?.constraintMinutes ?? 0} max={activeDayMetrics?.effectiveConstraintLimitMinutes ?? 780} label="拘束時間" unit="分" color="#10b981" size={100} />
              </div>
            </div>
            <div className="card home-info-card">
              <div className="home-section-label">現在地</div>
              <div className="home-info-card__address">{!tripId ? '運行開始まで位置情報の取得を停止しています' : geoStatus?.address || '運行中に取得した位置を使用します'}</div>
              <button className="trip-btn" disabled={operationsDisabled || !tripId} onClick={captureGeoOnce}>現在地を更新</button>
            </div>
          </div>
          {liveVm?.segments.length ? (
            <div className="card home-info-card">
              <div className="home-section-label">最近の運行セグメント</div>
              {liveVm.segments.slice(-3).reverse().map((seg, idx) => (
                <div key={idx} className="home-status-row"><span>{seg.fromLabel} → {seg.toLabel}</span><strong>{seg.km} km</strong></div>
              ))}
            </div>
          ) : null}
        </details>

        <HomeBottomNav />

        {nativeSettingsOpen && (
          <div className="auto-expressway-overlay" onClick={() => setNativeSettingsOpen(false)}>
            <div
              className="card"
              role="dialog"
              aria-modal="true"
              aria-labelledby="native-settings-title"
              style={{ width: 'min(520px, 90%)', padding: 20 }}
              onClick={e => e.stopPropagation()}
            >
              <div className="home-section-label">ネイティブ設定</div>
              <h2 id="native-settings-title" style={{ margin: '6px 0 14px' }}>位置記録の設定</h2>
              <div style={{ display: 'grid', gap: 12 }}>
                {isAndroidNative ? (
                  <p style={{ margin: 0 }}>
                    位置情報は運行開始後だけ取得し、運行終了後は停止します。走行中は高速道路の判定に必要な精度で記録します。
                  </p>
                ) : <div className="home-native-mode" role="group" aria-label="位置記録モード">
                  <button
                    type="button"
                    aria-pressed={routeTrackingMode === 'precision'}
                    onClick={() => void changeRouteTrackingMode('precision')}
                  >
                    高精度
                  </button>
                  <button
                    type="button"
                    aria-pressed={routeTrackingMode === 'battery'}
                    onClick={() => void changeRouteTrackingMode('battery')}
                  >
                    省電力
                  </button>
                </div>}
                <button type="button" className="trip-btn" onClick={() => void runQuickSetup()} disabled={quickSetupRunning}>
                  {quickSetupRunning ? '設定を確認中…' : 'かんたん設定を実行'}
                </button>
                <button type="button" className="trip-btn" onClick={() => void openNativeSettings()}>位置記録のOS設定</button>
                <button type="button" className="trip-btn" onClick={() => void openAppPermissionSettings()}>アプリ権限設定</button>
                <button type="button" className="trip-btn" onClick={() => void openSystemLocationSettings()}>端末の位置情報設定</button>
                <button type="button" className="trip-btn" onClick={copyLatestApkUrl} disabled={apkUrlCopying}>
                  {apkUrlCopying ? '最新版を確認中…' : apkUrlCopied ? 'コピーしました' : '最新版APK URLをコピー'}
                </button>
                {routeTrackingError && <div className="home-inline-alert" role="alert">{routeTrackingError}</div>}
                {quickSetupMessage && <div className="home-inline-success" role="status">{quickSetupMessage}</div>}
                <button type="button" className="trip-btn" onClick={() => setNativeSettingsOpen(false)}>閉じる</button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ExpresswayEndConfirmDialog
        open={expresswayEndConfirmation != null}
        busy={expresswayEndBusy || operationInProgress}
        detectedAutomatically={expresswayEndConfirmation?.source === 'automatic'}
        errorMessage={expresswayEndError}
        onContinue={() => void continueExpressway()}
        onEnd={() => void confirmExpresswayEnd()}
        onDismiss={dismissFailedExpresswayPrompt}
      />

      <OdoDialog
        open={odoDialog?.kind === 'rest_start' && !operationInProgress}
        title="休息開始"
        description="休息開始ODO（km）を入力してください"
        confirmText="休息開始"
        allowZero
        onCancel={() => setOdoDialog(null)}
        onConfirm={odoKm => {
          setOdoDialog(null);
          handleStartRest(odoKm);
        }}
      />
      <OdoDialog
        open={odoDialog?.kind === 'trip_end' && !operationInProgress}
        title="運行終了"
        description="終了ODO（km）を入力してください"
        confirmText="運行終了"
        initialValue={odoDialog?.kind === 'trip_end' ? odoDialog.initialValue : undefined}
        onCancel={() => {
          voiceEndConfirmationRef.current = null;
          setOdoDialog(null);
        }}
        onConfirm={async odoEndKm => {
          if (odoDialog?.voiceRequestId != null) {
            const confirmation = voiceEndConfirmationRef.current;
            if (!voiceRequestState.current.mounted
              || confirmation?.requestId !== odoDialog.voiceRequestId
              || confirmation.contextKey !== voiceCommittedContextKey.current) return;
            // Consume before awaiting so repeated or cancelled callbacks cannot write.
            voiceEndConfirmationRef.current = null;
          }
          setOdoDialog(null);
          const event = await handleEndTrip(odoEndKm);
          if (event) {
            alert(`運行終了\n総距離: ${event.extras.totalKm} km`);
          }
        }}
      />
      <FuelDialog
        open={fuelOpen && !operationInProgress}
        onCancel={() => setFuelOpen(false)}
        onConfirm={liters => {
          setFuelOpen(false);
          handleAddRefuel(liters);
        }}
      />
    </div>
  );
}
