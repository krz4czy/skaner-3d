import type { LensId } from "./db";

export interface LensDevice {
  deviceId: string;
  label: string;
  lens: LensId;
}

export interface CameraState {
  stream: MediaStream | null;
  track: MediaStreamTrack | null;
  lenses: LensDevice[];
  active: LensDevice | null;
  simultaneous: boolean;
  torch: boolean;
  torchSupported: boolean;
}

const state: CameraState = {
  stream: null,
  track: null,
  lenses: [],
  active: null,
  simultaneous: false,
  torch: false,
  torchSupported: false,
};

function classify(label: string, index: number, total: number): LensId | null {
  const text = label.toLowerCase();
  if (/front|przód|przod|facetime|user/.test(text)) return null;
  if (/tele|teleobiektyw/.test(text)) return null;
  if (/ultra|ultraszerok/.test(text)) return "ultrawide";
  if (/dual|triple|podwój|potrój/.test(text)) return null;
  if (/back|rear|tyl|rück|environment|wide|szerok/.test(text)) return "wide";
  // iOS often lists front first, then the main rear camera.
  if (!text && index === 1) return "wide";
  if (!text && total > 2 && index === total - 1) return "ultrawide";
  return null;
}

export async function listRearLenses(): Promise<LensDevice[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const videos = devices.filter((d) => d.kind === "videoinput");
  const found: LensDevice[] = [];
  videos.forEach((device, index) => {
    const lens = classify(device.label, index, videos.length);
    if (!lens) return;
    if (found.some((item) => item.lens === lens)) return;
    found.push({ deviceId: device.deviceId, label: device.label || lens, lens });
  });
  if (!found.length) {
    const rear = videos.find((d) => /back|rear|tyl|environment/i.test(d.label)) || videos[1] || videos[0];
    if (rear) found.push({ deviceId: rear.deviceId, label: rear.label || "Aparat tylny", lens: "wide" });
  }
  state.lenses = found;
  return found;
}

function mediaError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

async function getUserMediaSafe(video: boolean | MediaTrackConstraints): Promise<MediaStream> {
  if (!window.isSecureContext) {
    throw mediaError("SecurityError", "Aparat działa tylko na stronie HTTPS.");
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw mediaError("NotSupportedError", "Ta przeglądarka nie udostępnia aparatu stronie.");
  }
  return navigator.mediaDevices.getUserMedia({ audio: false, video });
}

async function openStream(deviceId?: string): Promise<MediaStream> {
  const attempts: Array<boolean | MediaTrackConstraints> = [];
  if (deviceId) attempts.push({ deviceId: { exact: deviceId } });
  attempts.push({ facingMode: { ideal: "environment" } });
  attempts.push(true);
  let lastError: unknown;
  for (const video of attempts) {
    try {
      return await getUserMediaSafe(video);
    } catch (error) {
      lastError = error;
      const name = error instanceof Error ? error.name : "";
      if (name !== "OverconstrainedError" && name !== "ConstraintNotSatisfiedError" && name !== "NotFoundError") {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : mediaError("NotFoundError", "Nie znaleziono aparatu.");
}

/** Call this directly from a tap handler. iOS drops camera permission after any earlier await. */
export function requestCameraFromGesture(): Promise<MediaStream> {
  return getUserMediaSafe({ facingMode: { ideal: "environment" } }).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "";
    if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError" || name === "NotFoundError") {
      return getUserMediaSafe(true);
    }
    throw error;
  });
}

async function upgradeTrack(track: MediaStreamTrack): Promise<void> {
  const caps = track.getCapabilities?.() as MediaTrackCapabilities & { width?: { max?: number }; height?: { max?: number } };
  const width = Math.min(caps?.width?.max || 1920, 1920);
  const height = Math.min(caps?.height?.max || 1080, 1440);
  try {
    await track.applyConstraints({ width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: 30 } });
  } catch {
    /* Safari can reject the upgrade and still keep the preview running. */
  }
}

export async function startCamera(lens: LensId = "wide", existing?: MediaStream | null): Promise<CameraState> {
  if (existing) {
    if (state.stream && state.stream !== existing) stopCamera(false);
  } else {
    stopCamera();
  }
  const stream = existing ?? (await requestCameraFromGesture());
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((item) => item.stop());
    throw mediaError("NotFoundError", "Strumień aparatu nie zawiera obrazu.");
  }
  await upgradeTrack(track);
  const lenses = await listRearLenses();
  const chosen = lenses.find((item) => item.lens === lens) || lenses[0] || null;
  state.stream = stream;
  state.track = track;
  state.active = chosen;
  const caps = track.getCapabilities?.() as MediaTrackCapabilities & { torch?: boolean };
  state.torchSupported = Boolean(caps && "torch" in caps && caps.torch);
  state.torch = false;
  // Opening a second rear camera stops the first one on iPhone, so do not probe here.
  state.simultaneous = false;
  return state;
}

export async function switchLens(lens: LensId): Promise<CameraState> {
  const target = state.lenses.find((item) => item.lens === lens);
  if (!target) return state;
  if (state.active?.deviceId === target.deviceId && state.track?.readyState === "live") return state;
  const previous = state.stream;
  const stream = await openStream(target.deviceId);
  previous?.getTracks().forEach((track) => track.stop());
  state.stream = stream;
  state.track = stream.getVideoTracks()[0];
  state.active = target;
  if (state.track) await upgradeTrack(state.track);
  const caps = state.track.getCapabilities?.() as MediaTrackCapabilities & { torch?: boolean };
  state.torchSupported = Boolean(caps && "torch" in caps && caps.torch);
  if (state.torch && state.torchSupported) await setTorch(true);
  return state;
}

export async function setTorch(on: boolean): Promise<boolean> {
  if (!state.track || !state.torchSupported) return false;
  try {
    await state.track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
    state.torch = on;
    return true;
  } catch {
    state.torchSupported = false;
    return false;
  }
}

export function stopCamera(clearLenses = true): void {
  state.stream?.getTracks().forEach((track) => track.stop());
  state.stream = null;
  state.track = null;
  state.torch = false;
  if (clearLenses) state.active = null;
}

export function cameraState(): CameraState {
  return state;
}

export async function grabFrame(video: HTMLVideoElement): Promise<{ blob: Blob; width: number; height: number }> {
  const track = state.track;
  const ImageCaptureCtor = (window as unknown as { ImageCapture?: new (track: MediaStreamTrack) => { takePhoto: () => Promise<Blob> } }).ImageCapture;
  if (track && ImageCaptureCtor) {
    try {
      const blob = await new ImageCaptureCtor(track).takePhoto();
      const bitmap = await createImageBitmap(blob);
      const out = { blob, width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return out;
    } catch {
      /* Safari may expose ImageCapture without a working takePhoto */
    }
  }
  const width = video.videoWidth || 1920;
  const height = video.videoHeight || 1080;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Brak kontekstu obrazu.");
  ctx.drawImage(video, 0, 0, width, height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("Nie udało się zapisać klatki."))), "image/jpeg", 0.92);
  });
  return { blob, width, height };
}
