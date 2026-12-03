import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  NativeModules,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  Camera,
  type CameraRef,
  useCameraDevice,
  useCameraPermission,
  usePhotoOutput,
  type FlashMode,
} from 'react-native-vision-camera';
import { Skia, SkImage } from '@shopify/react-native-skia';
import { CompositeCanvas } from '../components/CompositeCanvas';
import { createSkiaMask } from '../utils/maskRenderer';

interface SegmenterModelStatus {
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

interface SegmenterResult {
  mask: string;
  width: number;
  height: number;
  foregroundCoverage: number;
  inferenceTimeMs: number;
}

type ProcessingStage = 'idle' | 'capturing' | 'preparing' | 'segmenting' | 'compositing';
type CaptureStep = 'subject' | 'scene' | 'composite';

interface SegmenterNativeModule {
  getModelStatus: () => Promise<SegmenterModelStatus>;
  segmentPhotoFile: (path: string) => Promise<SegmenterResult>;
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, timeoutMessage: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(timeoutMessage)), milliseconds);
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

const SegmenterModule = NativeModules.SegmenterModule as SegmenterNativeModule | undefined;
const FLASH_MODES: FlashMode[] = ['off', 'auto', 'on'];

export function CameraStudioScreen() {
  const { hasPermission, requestPermission } = useCameraPermission();
  const [permissionChecked, setPermissionChecked] = useState(false);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [cameraPosition, setCameraPosition] = useState<'front' | 'back'>('front');
  const [captureStep, setCaptureStep] = useState<CaptureStep>('subject');
  const [flashMode, setFlashMode] = useState<FlashMode>('auto');
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [exposureBias, setExposureBias] = useState(0);
  const [controlsExpanded, setControlsExpanded] = useState(false);
  const [cameraControlError, setCameraControlError] = useState<string | null>(null);
  const [modelLoaded, setModelLoaded] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStage, setProcessingStage] = useState<ProcessingStage>('idle');
  const [segmentationDurationMs, setSegmentationDurationMs] = useState<number | null>(null);
  const [inferenceTimeMs, setInferenceTimeMs] = useState<number | null>(null);
  const [foregroundCoverage, setForegroundCoverage] = useState<number | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [subjectFrame, setSubjectFrame] = useState<SkImage | null>(null);
  const [subjectMask, setSubjectMask] = useState<SkImage | null>(null);
  const [sceneFrame, setSceneFrame] = useState<SkImage | null>(null);
  const [previewStarted, setPreviewStarted] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const cameraRef = useRef<CameraRef>(null);
  const photoOutput = usePhotoOutput();
  const device = useCameraDevice(cameraPosition);

  useEffect(() => {
    setTorchEnabled(false);
    setExposureBias(0);
    setCameraControlError(null);
    setPreviewStarted(false);
    setCameraError(null);
  }, [device]);

  useEffect(() => {
    if (captureStep !== 'composite' && previewStarted) return;
    setTorchEnabled(false);
  }, [captureStep, previewStarted]);

  useEffect(() => {
    if (captureStep === 'composite' || previewStarted) return undefined;
    const timeout = setTimeout(() => {
      setCameraError((current) => current ?? 'Camera preview did not start. Check camera permission and restart the app.');
    }, 10_000);
    return () => clearTimeout(timeout);
  }, [cameraPosition, captureStep, device, previewStarted]);

  useEffect(() => () => subjectFrame?.dispose(), [subjectFrame]);
  useEffect(() => () => subjectMask?.dispose(), [subjectMask]);
  useEffect(() => () => sceneFrame?.dispose(), [sceneFrame]);

  useEffect(() => {
    let isMounted = true;
    async function initialize() {
      try {
        if (!hasPermission) await requestPermission();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setPermissionError(message);
        console.warn('Camera permission request failed:', message);
      } finally {
        if (isMounted) setPermissionChecked(true);
      }
    }
    initialize();
    return () => {
      isMounted = false;
    };
  }, [hasPermission, requestPermission]);

  useEffect(() => {
    let active = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    if (!SegmenterModule) {
      setModelError('Native segmenter is missing. Rebuild and reinstall the Android app.');
      return () => {
        active = false;
      };
    }

    const loadingStartedAt = Date.now();
    const updateModelStatus = async () => {
      try {
        const status = await SegmenterModule.getModelStatus();
        if (!active) return;
        setModelLoaded(status.loaded);
        if (status.error) {
          setModelError(status.error);
          return;
        }
        if (status.loading) {
          if (Date.now() - loadingStartedAt > 30_000) {
            setModelError('Segmentation model did not finish loading. Restart the app and try again.');
            return;
          }
          timeout = setTimeout(updateModelStatus, 400);
        }
      } catch (error) {
        if (active) {
          setModelError(error instanceof Error ? error.message : String(error));
        }
      }
    };

    updateModelStatus();
    return () => {
      active = false;
      if (timeout) clearTimeout(timeout);
    };
  }, []);

  const captureAndSegment = useCallback(async () => {
    if (
      !cameraRef.current
      || !device
      || !previewStarted
      || isProcessing
      || (captureStep === 'subject' && (!modelLoaded || !SegmenterModule))
      || captureStep === 'composite'
    ) return;
    let decodedImage: SkImage | null = null;
    try {
      setTorchEnabled(false);
      setIsProcessing(true);
      setProcessingStage('capturing');
      setCaptureError(null);
      const photo = await photoOutput.capturePhoto({
        flashMode: device.hasFlash ? flashMode : 'off',
      }, {});
      try {
        setProcessingStage('preparing');
        const path = await photo.saveToTemporaryFileAsync();
        const data = await Skia.Data.fromURI(path);
        try {
          decodedImage = Skia.Image.MakeImageFromEncoded(data);
        } finally {
          data.dispose();
        }
        if (!decodedImage) throw new Error('Could not decode the captured photo.');

        if (captureStep === 'scene') {
          setSceneFrame(decodedImage);
          decodedImage = null;
          setCaptureStep('composite');
          return;
        }

        setProcessingStage('segmenting');
        const segmentationStartedAt = Date.now();
        if (!SegmenterModule) throw new Error('Native segmenter is missing. Rebuild and reinstall the app.');
        const result = await withTimeout(
          SegmenterModule.segmentPhotoFile(path),
          20_000,
          'Segmentation took too long. Retake the photo in better light with the person centered.',
        );
        const mask = createSkiaMask(result.mask, result.width, result.height);
        setSubjectFrame(decodedImage);
        decodedImage = null;
        setSubjectMask(mask);
        setCaptureStep('scene');
        setCameraPosition('back');
        setForegroundCoverage(result.foregroundCoverage);
        setSegmentationDurationMs(Date.now() - segmentationStartedAt);
        setInferenceTimeMs(result.inferenceTimeMs);
      } finally {
        photo.dispose();
      }
    } catch (error) {
      console.error('Capture failed:', error);
      setCaptureError(error instanceof Error ? error.message : String(error));
    } finally {
      decodedImage?.dispose();
      setIsProcessing(false);
      setProcessingStage('idle');
    }
  }, [captureStep, device, flashMode, isProcessing, modelLoaded, photoOutput, previewStarted]);

  const retakeScene = useCallback(() => {
    setSceneFrame(null);
    setCaptureStep('scene');
    setCameraPosition('back');
    setCaptureError(null);
  }, []);

  const startOver = useCallback(() => {
    setSceneFrame(null);
    setSubjectFrame(null);
    setSubjectMask(null);
    setCaptureStep('subject');
    setCameraPosition('front');
    setCaptureError(null);
    setForegroundCoverage(null);
    setSegmentationDurationMs(null);
    setInferenceTimeMs(null);
  }, []);

  const adjustZoom = useCallback(async (direction: -1 | 1) => {
    const controller = cameraRef.current?.controller;
    if (!controller) {
      setCameraControlError('Camera controls are not ready yet.');
      return;
    }

    try {
      setCameraControlError(null);
      const nextZoom = Math.min(
        controller.maxZoom,
        Math.max(
          controller.minZoom,
          controller.zoom * (direction > 0 ? 1.25 : 0.8),
        ),
      );
      await controller.setZoom(nextZoom);
    } catch (error) {
      setCameraControlError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const adjustExposure = useCallback((direction: -1 | 1) => {
    const cameraDevice = device;
    if (!cameraDevice?.supportsExposureBias) return;
    const step = 0.5;
    setExposureBias((current) => Math.min(
      cameraDevice.maxExposureBias,
      Math.max(cameraDevice.minExposureBias, current + direction * step),
    ));
    setCameraControlError(null);
  }, [device]);

  const cycleFlashMode = useCallback(() => {
    setFlashMode((current) => {
      const index = FLASH_MODES.indexOf(current);
      return FLASH_MODES[(index + 1) % FLASH_MODES.length];
    });
  }, []);

  const flipCamera = useCallback(() => {
    setCameraPosition((previous) => (previous === 'front' ? 'back' : 'front'));
    setFlashMode('auto');
  }, []);

  if (!permissionChecked) {
    return <StatusView message="Initializing LDC camera..." loading />;
  }
  if (!hasPermission) {
    return (
      <StatusView
        message={permissionError ?? 'Camera permission is required to take photos.'}
        error
        buttonLabel="Try permission again"
        onPress={async () => {
          setPermissionChecked(false);
          setPermissionError(null);
          try {
            const granted = await requestPermission();
            if (!granted) setPermissionError('Camera permission was not granted. Enable it in system settings.');
          } catch (error) {
            setPermissionError(error instanceof Error ? error.message : String(error));
          } finally {
            setPermissionChecked(true);
          }
        }}
      />
    );
  }
  if (!device) {
    return <StatusView message={`Camera unavailable (${cameraPosition}).`} />;
  }

  return (
    <View style={styles.container}>
      <Camera
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        device={device}
        isActive={captureStep !== 'composite'}
        enableNativeZoomGesture={device.maxZoom > device.minZoom}
        enableNativeTapToFocusGesture={device.supportsFocusMetering}
        torchMode={
          device.hasTorch
          && torchEnabled
          && previewStarted
          && captureStep !== 'composite'
          && !isProcessing
            ? 'on'
            : 'off'
        }
        exposure={device.supportsExposureBias ? exposureBias : undefined}
        outputs={[photoOutput]}
        onPreviewStarted={() => {
          setPreviewStarted(true);
          setCameraError(null);
        }}
        onError={(error) => {
          setCameraError(error.message);
          setPreviewStarted(false);
        }}
      />
      {captureStep === 'composite' && sceneFrame && subjectFrame && subjectMask && (
        <CompositeCanvas scene={sceneFrame} subject={subjectFrame} subjectMask={subjectMask} />
      )}

      {captureStep !== 'composite' ? (
        <>
          <View style={styles.topBar}>
            <View style={styles.brandBlock}>
              <Text style={styles.eyebrow}>TWO-PERSON COMPOSITE</Text>
              <Text style={styles.cameraTitle}>{captureStep === 'subject' ? '1. Capture the person' : '2. Capture the scene'}</Text>
            </View>
            {captureStep === 'subject' ? (
              <View style={[styles.modelBadge, modelLoaded ? styles.modelReady : styles.modelWaiting]}>
                <View style={[styles.statusDot, modelLoaded ? styles.statusDotReady : styles.statusDotWaiting]} />
                <Text style={[styles.modelBadgeText, modelLoaded ? styles.ready : styles.waiting]}>
                  {modelLoaded ? 'CUTOUT READY' : modelError ? 'MODEL ERROR' : 'LOADING MODEL'}
                </Text>
              </View>
            ) : (
              <View style={[styles.modelBadge, styles.modelReady]}>
                <View style={[styles.statusDot, styles.statusDotReady]} />
                <Text style={[styles.modelBadgeText, styles.ready]}>BACKGROUND</Text>
              </View>
            )}
            <TouchableOpacity
              style={[styles.settingsButton, controlsExpanded && styles.settingsButtonActive]}
              onPress={() => setControlsExpanded((expanded) => !expanded)}
              accessibilityRole="button"
              accessibilityLabel={controlsExpanded ? 'Hide camera controls' : 'Show camera controls'}
              accessibilityState={{ expanded: controlsExpanded }}
            >
              <Text style={styles.settingsGlyph}>☷</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.previewHint}>
            <Text style={styles.previewHintText}>
              {captureStep === 'subject'
                ? 'Frame the person to add  ·  Tap focus  ·  Pinch zoom'
                : 'Photographer’s environment becomes the background'}
            </Text>
          </View>

          {!previewStarted && !cameraError && (
            <View style={styles.cameraStarting}>
              <ActivityIndicator size="small" color="#9bffe7" />
              <Text style={styles.cameraStartingText}>Starting camera preview…</Text>
            </View>
          )}

          {controlsExpanded && (
            <View style={styles.controlsPanel}>
              <View style={styles.panelHeading}>
                <View>
                  <Text style={styles.panelTitle}>PRO CONTROLS</Text>
                  <Text style={styles.panelSubtitle}>Adjust the live camera preview</Text>
                </View>
                <Text style={styles.panelCamera}>{cameraPosition.toUpperCase()}</Text>
              </View>

              {device.maxZoom > device.minZoom && (
                <View style={styles.controlRow}>
                  <Text style={styles.controlLabel}>ZOOM</Text>
                  <ControlButton label="−" onPress={() => adjustZoom(-1)} disabled={isProcessing} />
                  <Text style={styles.controlHint}>Pinch or use buttons</Text>
                  <ControlButton label="+" onPress={() => adjustZoom(1)} disabled={isProcessing} />
                </View>
              )}
              {device.supportsExposureBias && (
                <View style={styles.controlRow}>
                  <Text style={styles.controlLabel}>EXPOSURE</Text>
                  <ControlButton label="−" onPress={() => adjustExposure(-1)} disabled={isProcessing} />
                  <Text style={styles.exposureValue}>{exposureBias > 0 ? '+' : ''}{exposureBias.toFixed(1)} EV</Text>
                  <ControlButton label="+" onPress={() => adjustExposure(1)} disabled={isProcessing} />
                  <TouchableOpacity
                    style={styles.resetButton}
                    onPress={() => setExposureBias(0)}
                    disabled={isProcessing || exposureBias === 0}
                  >
                    <Text style={[styles.resetText, exposureBias === 0 && styles.resetTextDisabled]}>RESET</Text>
                  </TouchableOpacity>
                </View>
              )}
              {(device.hasFlash || device.hasTorch) && (
                <View style={styles.controlRow}>
                  {device.hasFlash && (
                    <ControlButton
                      label={`FLASH  ${flashMode.toUpperCase()}`}
                      onPress={cycleFlashMode}
                      disabled={isProcessing}
                      active={flashMode !== 'off'}
                    />
                  )}
                  {device.hasTorch && (
                    <ControlButton
                      label={`TORCH  ${torchEnabled ? 'ON' : 'OFF'}`}
                      onPress={() => setTorchEnabled((enabled) => !enabled)}
                      disabled={isProcessing}
                      active={torchEnabled}
                    />
                  )}
                </View>
              )}
            </View>
          )}

          {((captureStep === 'subject' && modelError) || captureError || cameraControlError || cameraError) && (
            <View style={styles.errorCard}>
              <Text style={styles.errorTitle}>CAMERA STATUS</Text>
              {captureStep === 'subject' && modelError && <Text style={styles.errorText}>{modelError}</Text>}
              {captureError && <Text style={styles.errorText}>{captureError}</Text>}
              {cameraControlError && <Text style={styles.errorText}>{cameraControlError}</Text>}
              {cameraError && <Text style={styles.errorText}>{cameraError}</Text>}
            </View>
          )}
        </>
      ) : (
        <View style={styles.reviewHeader}>
          <Text style={styles.eyebrow}>COMPOSITE PREVIEW</Text>
          <Text style={styles.cameraTitle}>Drag to place · Pinch to resize</Text>
          <View style={styles.reviewStats}>
            {inferenceTimeMs !== null && <Text style={styles.statChip}>MODEL  {inferenceTimeMs} ms</Text>}
            {segmentationDurationMs !== null && <Text style={styles.statChip}>TOTAL  {segmentationDurationMs} ms</Text>}
            {foregroundCoverage !== null && <Text style={styles.statChip}>SUBJECT  {(foregroundCoverage * 100).toFixed(1)}%</Text>}
          </View>
          {captureError && (
            <View style={styles.errorCard}>
              <Text style={styles.errorText}>{captureError}</Text>
            </View>
          )}
        </View>
      )}

      <View style={styles.bottomBar}>
        {captureStep !== 'composite' ? (
          <>
            <TouchableOpacity
              style={[styles.roundControl, isProcessing && styles.disabled]}
              disabled={isProcessing}
              onPress={flipCamera}
              accessibilityRole="button"
              accessibilityLabel="Flip camera"
            >
              <Text style={styles.roundControlGlyph}>↻</Text>
              <Text style={styles.roundControlLabel}>FLIP</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.captureButton, (isProcessing || !previewStarted || (captureStep === 'subject' && !modelLoaded)) && styles.captureButtonDisabled]}
              onPress={captureAndSegment}
              disabled={isProcessing || !previewStarted || (captureStep === 'subject' && !modelLoaded)}
              accessibilityRole="button"
              accessibilityLabel={captureStep === 'subject' ? 'Capture person and create cutout' : 'Capture background scene'}
            >
              {isProcessing ? (
                <ActivityIndicator color="#10131a" />
              ) : (
                <View style={styles.captureInner} />
              )}
            </TouchableOpacity>
            <View style={styles.captureSideInfo}>
              <Text style={styles.captureSideTitle}>{captureStep === 'subject' ? 'PERSON' : 'SCENE'}</Text>
              <Text style={styles.captureSideSubtitle}>
                {isProcessing
                  ? processingStage === 'segmenting' ? 'CUTTING OUT' : 'PROCESSING'
                  : !previewStarted ? 'CAMERA STARTING'
                    : captureStep === 'subject' ? modelLoaded ? 'PHOTO 1 OF 2' : 'MODEL LOADING' : 'PHOTO 2 OF 2'}
              </Text>
            </View>
          </>
        ) : (
          <View style={styles.compositeActions}>
            <TouchableOpacity style={styles.compositeAction} onPress={retakeScene}>
              <Text style={styles.retakeGlyph}>↻</Text>
              <Text style={styles.retakeText}>RETAKE SCENE</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.compositeAction} onPress={startOver}>
              <Text style={styles.retakeGlyph}>＋</Text>
              <Text style={styles.retakeText}>NEW PERSON</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    </View>
  );
}

function StatusView({
  message,
  loading = false,
  error = false,
  buttonLabel,
  onPress,
}: {
  message: string;
  loading?: boolean;
  error?: boolean;
  buttonLabel?: string;
  onPress?: () => void;
}) {
  return (
    <View style={styles.center}>
      {loading && <ActivityIndicator size="large" color="#00ffcc" />}
      <Text style={error ? styles.statusErrorText : styles.text}>{message}</Text>
      {buttonLabel && onPress && (
        <TouchableOpacity style={styles.permissionButton} onPress={onPress}>
          <Text style={styles.permissionButtonText}>{buttonLabel}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function ControlButton({
  label,
  onPress,
  disabled = false,
  active = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[
        styles.controlButton,
        active && styles.controlButtonActive,
        disabled && styles.disabled,
      ]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={[styles.controlButtonText, active && styles.controlButtonTextActive]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#121212', padding: 24 },
  text: { color: '#fff', marginTop: 12, fontSize: 14, textAlign: 'center' },
  statusErrorText: { color: '#ff7777', fontSize: 14, textAlign: 'center' },
  topBar: { position: 'absolute', top: 16, left: 16, right: 16, minHeight: 60, borderRadius: 20, backgroundColor: 'rgba(10,14,20,0.82)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandBlock: { flex: 1 },
  eyebrow: { color: '#9bffe7', fontSize: 9, fontWeight: '800', letterSpacing: 1.6 },
  cameraTitle: { color: '#fff', fontSize: 14, fontWeight: '700', marginTop: 3 },
  modelBadge: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, paddingHorizontal: 9, borderRadius: 14, borderWidth: 1 },
  modelReady: { borderColor: 'rgba(88,230,188,0.3)', backgroundColor: 'rgba(40,150,118,0.17)' },
  modelWaiting: { borderColor: 'rgba(255,188,91,0.3)', backgroundColor: 'rgba(180,111,35,0.18)' },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusDotReady: { backgroundColor: '#66edc4' },
  statusDotWaiting: { backgroundColor: '#ffbd5b' },
  modelBadgeText: { fontSize: 8, fontWeight: '800', letterSpacing: 0.6 },
  ready: { color: '#9bffe7' },
  waiting: { color: '#ffd08a' },
  settingsButton: { width: 38, height: 38, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.07)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)' },
  settingsButtonActive: { backgroundColor: 'rgba(62,222,179,0.18)', borderColor: 'rgba(111,255,213,0.5)' },
  settingsGlyph: { color: '#fff', fontSize: 22, lineHeight: 25 },
  previewHint: { position: 'absolute', top: 89, alignSelf: 'center', backgroundColor: 'rgba(8,11,16,0.58)', paddingHorizontal: 13, paddingVertical: 7, borderRadius: 14 },
  previewHintText: { color: 'rgba(255,255,255,0.82)', fontSize: 10, fontWeight: '600', letterSpacing: 0.25 },
  cameraStarting: { position: 'absolute', top: '48%', alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: 'rgba(10,14,20,0.82)', paddingHorizontal: 14, paddingVertical: 10, borderRadius: 16 },
  cameraStartingText: { color: '#fff', fontSize: 11 },
  controlsPanel: { position: 'absolute', top: 126, left: 16, right: 16, padding: 14, borderRadius: 20, backgroundColor: 'rgba(13,17,23,0.94)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', gap: 12 },
  panelHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 1 },
  panelTitle: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 1.2 },
  panelSubtitle: { color: '#9ba4b2', fontSize: 10, marginTop: 3 },
  panelCamera: { color: '#9bffe7', fontSize: 9, fontWeight: '800', letterSpacing: 1, paddingHorizontal: 9, paddingVertical: 6, borderRadius: 10, overflow: 'hidden', backgroundColor: 'rgba(63,216,175,0.12)' },
  controlRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  controlLabel: { color: '#9ba4b2', fontSize: 9, fontWeight: '800', letterSpacing: 0.7, width: 62 },
  exposureValue: { color: '#fff', fontSize: 11, fontWeight: '700', minWidth: 54, textAlign: 'center' },
  controlHint: { flex: 1, color: '#aeb6c5', fontSize: 10, textAlign: 'center' },
  controlButton: { minHeight: 36, minWidth: 38, justifyContent: 'center', alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.06)', borderColor: 'rgba(255,255,255,0.14)', borderWidth: 1, paddingHorizontal: 12, borderRadius: 13 },
  controlButtonActive: { backgroundColor: 'rgba(63,216,175,0.16)', borderColor: 'rgba(111,255,213,0.42)' },
  controlButtonText: { color: '#e8edf3', fontSize: 10, fontWeight: '800', letterSpacing: 0.3 },
  controlButtonTextActive: { color: '#9bffe7' },
  resetButton: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 5 },
  resetText: { color: '#9bffe7', fontSize: 8, fontWeight: '800', letterSpacing: 0.6 },
  resetTextDisabled: { color: '#68717d' },
  errorCard: { position: 'absolute', bottom: 128, left: 16, right: 16, padding: 12, backgroundColor: 'rgba(75,22,28,0.92)', borderColor: 'rgba(255,119,119,0.42)', borderWidth: 1, borderRadius: 14 },
  errorTitle: { color: '#ffb1b1', fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  errorText: { color: '#ffd7d7', fontSize: 10, marginTop: 5 },
  reviewHeader: { position: 'absolute', top: 16, left: 16, right: 16, gap: 9 },
  processingCard: { flexDirection: 'row', alignItems: 'center', gap: 11, padding: 14, borderRadius: 18, backgroundColor: 'rgba(10,14,20,0.9)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.13)' },
  processingCopy: { flex: 1 },
  processingTitle: { color: '#fff', fontSize: 13, fontWeight: '700' },
  processingSubtitle: { color: '#9ba4b2', fontSize: 10, marginTop: 3 },
  reviewStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  statChip: { color: '#d8e0e8', backgroundColor: 'rgba(10,14,20,0.82)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', overflow: 'hidden', paddingHorizontal: 9, paddingVertical: 7, borderRadius: 12, fontSize: 9, fontWeight: '700', letterSpacing: 0.25 },
  bottomBar: { position: 'absolute', bottom: 20, left: 22, right: 22, minHeight: 86, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 10, borderRadius: 26, backgroundColor: 'rgba(10,14,20,0.88)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)' },
  compositeActions: { flex: 1, flexDirection: 'row', justifyContent: 'space-around', alignItems: 'center' },
  compositeAction: { minHeight: 56, flex: 1, alignItems: 'center', justifyContent: 'center', gap: 1 },
  roundControl: { width: 60, alignItems: 'center', justifyContent: 'center', gap: 2 },
  roundControlGlyph: { color: '#fff', fontSize: 25, lineHeight: 29 },
  roundControlLabel: { color: '#adb7c5', fontSize: 8, fontWeight: '800', letterSpacing: 1 },
  captureButton: { width: 64, height: 64, borderRadius: 32, backgroundColor: '#8effdf', alignItems: 'center', justifyContent: 'center', borderWidth: 4, borderColor: 'rgba(255,255,255,0.88)', elevation: 5 },
  captureInner: { width: 45, height: 45, borderRadius: 23, borderWidth: 2, borderColor: '#13352d', backgroundColor: '#8effdf' },
  captureButtonDisabled: { backgroundColor: '#75877f', opacity: 0.75 },
  captureSideInfo: { width: 60, alignItems: 'center', gap: 4 },
  captureSideTitle: { color: '#fff', fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  captureSideSubtitle: { color: '#a9b5c3', fontSize: 8, fontWeight: '700', letterSpacing: 0.8 },
  retakeGlyph: { color: '#9bffe7', fontSize: 22 },
  retakeText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  permissionButton: { marginTop: 20, borderRadius: 18, backgroundColor: '#8effdf', paddingHorizontal: 20, paddingVertical: 12 },
  permissionButtonText: { color: '#10131a', fontWeight: '700' },
  disabled: { opacity: 0.5 },
});
