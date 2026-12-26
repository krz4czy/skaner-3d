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

async function openStream(deviceId?: string): Promise<MediaStream> {
  const video: MediaTrackConstraints = {
    facingMode: deviceId ? undefined : { ideal: "environment" },
    width: { ideal: 4032 },
    height: { ideal: 3024 },
    frameRate: { ideal: 30 },
  };
  if (deviceId) video.deviceId = { exact: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio: false, video });
}

export async function startCamera(lens: LensId = "wide"): Promise<CameraState> {
  stopCamera();
  const permission = await openStream();
  permission.getTracks().forEach((track) => track.stop());
  const lenses = await listRearLenses();
  const chosen = lenses.find((item) => item.lens === lens) || lenses[0];
  const stream = await openStream(chosen?.deviceId);
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() as MediaTrackCapabilities & { torch?: boolean; width?: { max?: number }; height?: { max?: number } };
  if (caps?.width?.max && caps?.height?.max) {
    try {
      await track.applyConstraints({ width: { ideal: caps.width.max }, height: { ideal: caps.height.max } });
    } catch {
      /* keep the stream Safari already opened */
    }
  }
  state.stream = stream;
  state.track = track;
  state.active = chosen || null;
  state.torchSupported = Boolean(caps && "torch" in caps && caps.torch);
  state.torch = false;
  state.simultaneous = await probeSimultaneous(lenses);
  return state;
}

async function probeSimultaneous(lenses: LensDevice[]): Promise<boolean> {
  const wide = lenses.find((item) => item.lens === "wide");
  const ultra = lenses.find((item) => item.lens === "ultrawide");
  if (!wide || !ultra || !state.track) return false;
  let second: MediaStream | null = null;
  try {
    second = await openStream(ultra.deviceId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const firstLive = state.track.readyState === "live" && !state.track.muted;
    const secondTrack = second.getVideoTracks()[0];
    const secondLive = secondTrack && secondTrack.readyState === "live" && !secondTrack.muted;
    return Boolean(firstLive && secondLive);
  } catch {
    return false;
  } finally {
    second?.getTracks().forEach((track) => track.stop());
    if (state.track && state.track.readyState !== "live" && state.active) {
      const restored = await openStream(state.active.deviceId);
      state.stream = restored;
      state.track = restored.getVideoTracks()[0];
    }
  }
}

export async function switchLens(lens: LensId): Promise<CameraState> {
  const target = state.lenses.find((item) => item.lens === lens);
  if (!target) return state;
  if (state.active?.deviceId === target.deviceId && state.track?.readyState === "live") return state;
  stopCamera(false);
  const stream = await openStream(target.deviceId);
  state.stream = stream;
  state.track = stream.getVideoTracks()[0];
  state.active = target;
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
