import "./styles.css";
import {
  deletePhoto,
  deleteSession,
  getSession,
  listPhotos,
  listSessions,
  savePhoto,
  saveSession,
  uid,
  type LensId,
  type PhotoRecord,
  type SessionRecord,
} from "./db";
import { cameraState, grabFrame, requestCameraFromGesture, setTorch, startCamera, stopCamera, switchLens } from "./camera";
import { measureSharpness } from "./sharpness";
import { mountViewer, type ViewerHandle } from "./viewer";

const APP_ORIGIN = "https://krz4czy.github.io/skaner-3d/";
const RELEASE_URL = "https://github.com/krz4czy/skaner-3d/releases/latest/download/Skaner3D.exe";
const SHARP_MIN = 18;
const TARGET_MIN = 40;
const TARGET_MAX = 150;

const app = document.querySelector<HTMLDivElement>("#app")!;

interface Settings {
  backend: string;
}

function loadSettings(): Settings {
  try {
    return { backend: "", ...JSON.parse(localStorage.getItem("skaner-settings") || "{}") };
  } catch {
    return { backend: "" };
  }
}

function saveSettings(settings: Settings) {
  localStorage.setItem("skaner-settings", JSON.stringify(settings));
}

function applyBackendFromQuery() {
  const params = new URLSearchParams(location.search);
  const backend = params.get("backend");
  if (!backend) return;
  const settings = loadSettings();
  const trimmed = backend.trim().replace(/\/$/, "");
  settings.backend = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  saveSettings(settings);
  params.delete("backend");
  const next = `${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`;
  history.replaceState(null, "", next);
}

applyBackendFromQuery();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    const base = new URL(".", window.location.href).pathname;
    navigator.serviceWorker.register(`${base}sw.js`).catch(() => undefined);
  });
}

type View = "home" | "capture" | "review" | "job" | "viewer" | "settings" | "tips";

let view: View = "home";
let activeSession: SessionRecord | null = null;
let viewer: ViewerHandle | null = null;
let captureTimer: number | null = null;
let pendingCamera: Promise<MediaStream> | null = null;
let orientationReady = false;
let orientationListening = false;
let heading: number | null = null;
let elevation: number | null = null;
const coverage = new Set<string>();

function el(html: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.innerHTML = html.trim();
  return wrap.firstElementChild as HTMLElement;
}

function setView(next: View) {
  view = next;
  void render();
}

async function render() {
  viewer?.dispose();
  viewer = null;
  if (view !== "capture") stopCaptureLoop();
  if (view === "home") await renderHome();
  else if (view === "settings") renderSettings();
  else if (view === "tips") renderTips();
  else if (view === "capture") await renderCapture();
  else if (view === "review") await renderReview();
  else if (view === "job") await renderJob();
  else if (view === "viewer") await renderViewer();
}

async function renderHome() {
  const sessions = await listSessions();
  const settings = loadSettings();
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><div><div class="brand">Skaner 3D</div><div class="muted small">Części 5–15 cm do Neptune 4 Plus</div></div>
    <button class="ghost" data-go="settings">Ustawienia</button></div>
    <section class="card stack">
      <strong>Nowy skan</strong>
      <p class="small muted">Obejdź detal albo obracaj go na talerzu. Aplikacja sama zbiera ostre zdjęcia z aparatu tylnego.</p>
      <button class="primary" id="new">Zacznij skanowanie</button>
      <button class="ghost" data-go="tips">Wskazówki przed skanem</button>
    </section>
    <section class="card">
      <div class="top"><strong>Sesje na telefonie</strong><span class="muted small">${sessions.length}</span></div>
      <div id="list"></div>
    </section>
    <p class="small ${settings.backend ? "ok" : "warn"}">${settings.backend ? "Backend: " + settings.backend : "Ustaw adres backendu, zanim wyślesz zdjęcia."}</p>
    ${settings.backend ? "" : `<a class="primary" href="${RELEASE_URL}">Pobierz Skaner3D.exe</a>`}
  </main>`);
  app.appendChild(screen);
  const list = screen.querySelector("#list")!;
  if (!sessions.length) list.innerHTML = `<p class="muted small">Brak zapisanych sesji. Zdjęcia zostają w telefonie także po odświeżeniu.</p>`;
  for (const session of sessions) {
    const photos = await listPhotos(session.id);
    const row = el(`<div class="session"><div><strong>${escapeHtml(session.name)}</strong><div class="muted small">${photos.length} zdjęć · ${session.status || "szkic"}</div></div>
      <button class="ghost" data-open="${session.id}">Otwórz</button></div>`);
    list.appendChild(row);
  }
  screen.querySelector("#new")!.addEventListener("click", () => {
    pendingCamera = requestCameraFromGesture();
    void createSession();
  });
  screen.querySelectorAll("[data-go]").forEach((btn) => btn.addEventListener("click", () => setView((btn as HTMLElement).dataset.go as View)));
  screen.querySelectorAll("[data-open]").forEach((btn) => btn.addEventListener("click", async () => {
    activeSession = (await getSession((btn as HTMLElement).dataset.open!)) || null;
    setView(activeSession?.jobId ? "job" : "review");
  }));
}

async function createSession() {
  const now = Date.now();
  activeSession = {
    id: uid(),
    name: `Skan ${new Date(now).toLocaleString("pl-PL")}`,
    createdAt: now,
    updatedAt: now,
    preset: "fast",
    status: "szkic",
  };
  await saveSession(activeSession);
  coverage.clear();
  setView("capture");
}

function renderSettings() {
  const settings = loadSettings();
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" data-go="home">Wróć</button><strong>Ustawienia</strong><span></span></div>
    <section class="card stack">
      <strong>Program na komputerze</strong>
      <p class="small muted">Pobierz jeden plik, uruchom go na Windows i zeskanuj kod albo otwórz skopiowany link. Telefon i komputer muszą być w tej samej sieci Tailscale.</p>
      <a class="primary" href="${RELEASE_URL}">Pobierz Skaner3D.exe</a>
      <p class="small muted">Jeśli wydanie jeszcze się buduje, w repozytorium jest ten sam instalator jako <code>Skaner3D.bat</code>.</p>
    </section>
    <section class="card stack">
      <label class="small">Adres backendu (HTTPS z Tailscale)</label>
      <input id="backend" placeholder="https://komputer.tailnet.ts.net" value="${escapeAttr(settings.backend)}" />
      <button class="primary" id="test">Sprawdź połączenie</button>
      <p id="test-result" class="small muted">Test wywołuje /health na podanym adresie.</p>
    </section>
  </main>`);
  app.appendChild(screen);
  screen.querySelector("[data-go]")!.addEventListener("click", () => setView("home"));
  screen.querySelector("#test")!.addEventListener("click", async () => {
    const input = screen.querySelector<HTMLInputElement>("#backend")!;
    const result = screen.querySelector("#test-result")!;
    const backend = input.value.trim().replace(/\/$/, "");
    settings.backend = backend;
    saveSettings(settings);
    result.textContent = "Sprawdzam…";
    try {
      const response = await fetch(`${backend}/health`, { method: "GET" });
      const data = await response.json();
      result.textContent = data.ok ? `Połączono. GPU: ${data.gpu ? "tak" : "nie, tryb CPU"}.` : "Backend odpowiedział, ale bez potwierdzenia.";
      result.className = data.ok ? "small ok" : "small bad";
    } catch {
      result.textContent = "Brak połączenia. Sprawdź Tailscale, adres HTTPS i czy launcher działa.";
      result.className = "small bad";
    }
  });
}

function renderTips() {
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" data-go="home">Wróć</button><strong>Wskazówki</strong><span></span></div>
    <section class="card tips">
      <ul class="small">
        <li>Błyszczący metal, np. wirnik, pokryj cienką warstwą matowego sprayu do skanowania albo suchym szamponem. Po skanie zmyj.</li>
        <li>Światło ma być równe, bez ostrego słońca i bez ruchomych cieni.</li>
        <li>Pod obiekt połóż matowe, fakturowane tło: gazetę, kartkę w kratkę albo blat z wyraźnym wzorem. Gładki biały stół utrudnia dopasowanie.</li>
        <li>Obiekt ma wypełniać większość kadru, ale nie może być ucięty.</li>
        <li>Rób zdjęcia co około 10–15°, na 2–3 wysokościach. Celuj w 40–150 ostrych ujęć.</li>
        <li>Nie ruszaj zoomem. Aplikacja sama przełącza obiektyw główny i ultraszerokokątny.</li>
        <li>iPhone nie udostępnia stronie czujnika głębi. Liczy się seria zdjęć z aparatu tylnego.</li>
      </ul>
    </section>
  </main>`);
  app.appendChild(screen);
  screen.querySelector("[data-go]")!.addEventListener("click", () => setView("home"));
}

async function ensureOrientation(): Promise<void> {
  try {
    const DOE = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
    if (typeof DOE.requestPermission === "function") {
      const result = await DOE.requestPermission();
      orientationReady = result === "granted";
    } else {
      orientationReady = true;
    }
    if (!orientationReady || orientationListening) return;
    orientationListening = true;
    window.addEventListener("deviceorientation", (event) => {
      heading = event.alpha;
      elevation = event.beta;
    });
  } catch {
    orientationReady = false;
  }
}

function inAppBrowser(): boolean {
  const ua = navigator.userAgent || "";
  if (/FBAN|FBAV|Instagram|Line\/|Grok|Twitter|MicroMessenger|Snapchat/i.test(ua)) return true;
  const iOS = /iPhone|iPad|iPod/i.test(ua);
  const safari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|Chrome|Android/i.test(ua);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iOS && !safari && !standalone;
}

function cameraFailureMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (!window.isSecureContext || name === "SecurityError") {
    return "Aparat działa tylko przez HTTPS. Otwórz https://krz4czy.github.io/skaner-3d/ w Safari.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "Nie znaleziono aparatu. Sprawdź, czy żadna inna aplikacja go nie blokuje, i spróbuj ponownie.";
  }
  if (inAppBrowser() || name === "NotSupportedError" || !navigator.mediaDevices?.getUserMedia) {
    return "Ta przeglądarka w aplikacji nie daje stronie dostępu do aparatu. Skopiuj link i otwórz go w Safari: stuknij w pasek adresu albo menu i wybierz Otwórz w Safari.";
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Brak zgody na aparat. W Safari wejdź w aA → Ustawienia witryny → Aparat i wybierz Zezwalaj, potem odśwież stronę.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Aparat jest zajęty albo nie da się go uruchomić. Zamknij inne aplikacje z kamerą i spróbuj ponownie.";
  }
  if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
    return "iPhone odrzucił ustawienia aparatu. Możesz zrobić zdjęcia aparatem systemowym poniżej.";
  }
  const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
  return `Nie udało się włączyć podglądu aparatu${detail}. Możesz zrobić zdjęcia aparatem systemowym.`;
}

async function copyPageLink(): Promise<boolean> {
  const link = location.href;
  try {
    await navigator.clipboard.writeText(link);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = link;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.left = "-9999px";
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand("copy");
    field.remove();
    return ok;
  }
}

function sectorKey(): string | null {
  if (heading == null || elevation == null) return null;
  const sector = Math.round((((heading % 360) + 360) % 360) / 30) % 12;
  const band = elevation < 35 ? 0 : elevation < 70 ? 1 : 2;
  return `${band}:${sector}`;
}

function coverageSvg(): string {
  const rings = [54, 38, 22];
  let marks = "";
  for (let band = 0; band < 3; band++) {
    for (let sector = 0; sector < 12; sector++) {
      const a0 = ((sector * 30 - 90) * Math.PI) / 180;
      const a1 = (((sector + 1) * 30 - 90) * Math.PI) / 180;
      const r0 = rings[band] - 7;
      const r1 = rings[band] + 7;
      const filled = coverage.has(`${band}:${sector}`);
      const x0 = 74 + Math.cos(a0) * r1;
      const y0 = 74 + Math.sin(a0) * r1;
      const x1 = 74 + Math.cos(a1) * r1;
      const y1 = 74 + Math.sin(a1) * r1;
      marks += `<path d="M ${x0} ${y0} A ${r1} ${r1} 0 0 1 ${x1} ${y1}" stroke="${filled ? "#7dcea0" : "#3d4c5c"}" stroke-width="8" fill="none" />`;
      void r0;
    }
  }
  return `<svg class="rings" viewBox="0 0 148 148">${marks}</svg>`;
}

async function renderCapture() {
  if (!activeSession) return setView("home");
  app.innerHTML = "";
  const photos = await listPhotos(activeSession.id);
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" id="back">Sesja</button><strong>${photos.length} / ${TARGET_MIN}–${TARGET_MAX}</strong><button class="ghost" id="torch">Latarka</button></div>
    <div class="capture"><video id="video" playsinline muted autoplay></video>
      <div class="hud"><div class="pill" id="status">Uruchamiam aparat…</div>${coverageSvg()}<div class="pill" id="lens">Obiektyw</div></div>
    </div>
    <section class="card camera-error hidden" id="camera-error">
      <p class="small" id="camera-error-text"></p>
      <button class="primary" id="copy-link">Kopiuj link do Safari</button>
      <button class="ghost" id="system-camera">Zrób zdjęcie aparatem systemowym</button>
    </section>
    <div class="row">
      <button class="ghost" id="auto">Auto: start</button>
      <button class="primary" id="shot">Migawka</button>
      <button class="ghost" id="import">Galeria</button>
    </div>
    <button class="ghost" id="system-camera-always">Aparat systemowy, gdy podgląd nie działa</button>
    <div class="row">
      <label class="small">Wyzwalanie
        <select id="mode"><option value="time">co 1,2 s</option><option value="angle">co 12°</option></select>
      </label>
      <label class="small">Obiektywy
        <select id="lenses"><option value="alternate">Na przemian, główny i ultraszeroki</option><option value="wide">Tylko główny</option><option value="passes">Najpierw główny, potem ultraszeroki</option></select>
      </label>
    </div>
    <input id="file" class="hidden" type="file" accept="image/*" multiple />
    <input id="system-file" class="hidden" type="file" accept="image/*" capture="environment" multiple />
    <p class="small muted" id="hint">Trzymaj detal w kadrze. Rozmyte klatki są odrzucane.</p>
  </main>`);
  app.appendChild(screen);
  const video = screen.querySelector<HTMLVideoElement>("#video")!;
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;
  video.setAttribute("playsinline", "true");
  video.setAttribute("webkit-playsinline", "true");
  const status = screen.querySelector("#status")!;
  const lensLabel = screen.querySelector("#lens")!;
  const cameraError = screen.querySelector("#camera-error")!;
  const cameraErrorText = screen.querySelector("#camera-error-text")!;

  screen.querySelector("#back")!.addEventListener("click", () => {
    stopCamera();
    setView("review");
  });

  const showCameraError = (error: unknown) => {
    const message = cameraFailureMessage(error);
    status.textContent = "Podgląd aparatu nie działa.";
    cameraErrorText.textContent = message;
    cameraError.classList.remove("hidden");
    console.error(error);
  };

  try {
    const gestureStream = pendingCamera ? await pendingCamera : null;
    pendingCamera = null;
    await startCamera("wide", gestureStream);
    video.srcObject = cameraState().stream;
    await video.play();
    const cam = cameraState();
    const dual = cam.lenses.some((item) => item.lens === "ultrawide");
    status.textContent = dual
      ? "Safari daje jeden aparat naraz — przełączam obiektywy po kolei."
      : "Widzę jeden aparat tylny.";
    lensLabel.textContent = cam.active?.lens === "ultrawide" ? "Ultraszeroki" : "Główny";
    if (!cam.torchSupported) (screen.querySelector("#torch") as HTMLButtonElement).disabled = true;
    void ensureOrientation();
  } catch (error) {
    pendingCamera = null;
    showCameraError(error);
  }

  screen.querySelector("#copy-link")!.addEventListener("click", async () => {
    const ok = await copyPageLink();
    cameraErrorText.textContent = ok
      ? "Link skopiowany. Wklej go w Safari i zezwól na aparat."
      : `Skopiuj ten adres i otwórz go w Safari: ${location.href}`;
  });
  const openSystemCamera = () => screen.querySelector<HTMLInputElement>("#system-file")!.click();
  screen.querySelector("#system-camera")!.addEventListener("click", openSystemCamera);
  screen.querySelector("#system-camera-always")!.addEventListener("click", openSystemCamera);

  let auto = false;
  let lastShot = 0;
  let lastHeading: number | null = null;
  let accepted = photos.length;
  let widePassDone = false;

  const refreshCount = async () => {
    const count = (await listPhotos(activeSession!.id)).length;
    screen.querySelector(".top strong")!.textContent = `${count} / ${TARGET_MIN}–${TARGET_MAX}`;
    accepted = count;
  };

  const take = async (manual: boolean) => {
    if (!activeSession || video.readyState < 2) return;
    const mode = (screen.querySelector("#lenses") as HTMLSelectElement).value;
    const cam = cameraState();
    let want: LensId = cam.active?.lens || "wide";
    if (mode === "wide") want = "wide";
    if (mode === "alternate" && cam.lenses.some((item) => item.lens === "ultrawide")) {
      want = accepted % 3 === 2 ? "ultrawide" : "wide";
    }
    if (mode === "passes" && cam.lenses.some((item) => item.lens === "ultrawide")) {
      want = widePassDone ? "ultrawide" : "wide";
      if (!widePassDone && accepted >= TARGET_MIN) widePassDone = true;
    }
    if (want !== cam.active?.lens) {
      status.textContent = want === "ultrawide" ? "Przełączam na ultraszeroki…" : "Przełączam na obiektyw główny…";
      await switchLens(want);
      video.srcObject = cameraState().stream;
      await video.play();
      await new Promise((resolve) => setTimeout(resolve, 280));
    }
    const frame = await grabFrame(video);
    const bitmap = await createImageBitmap(frame.blob);
    const sharpness = measureSharpness(bitmap, frame.width, frame.height);
    bitmap.close();
    if (!manual && sharpness < SHARP_MIN) {
      status.textContent = "Odrzucono nieostre ujęcie.";
      return;
    }
    const photo: PhotoRecord = {
      id: uid(),
      sessionId: activeSession.id,
      blob: frame.blob,
      lens: cameraState().active?.lens || "wide",
      sharpness,
      heading,
      elevation,
      createdAt: Date.now(),
      width: frame.width,
      height: frame.height,
    };
    await savePhoto(photo);
    activeSession.updatedAt = Date.now();
    await saveSession(activeSession);
    const key = sectorKey();
    if (key) coverage.add(key);
    screen.querySelector(".rings")!.outerHTML = coverageSvg();
    lensLabel.textContent = photo.lens === "ultrawide" ? "Ultraszeroki" : photo.lens === "imported" ? "Z galerii" : "Główny";
    status.textContent = `Zapisano ${photo.width}×${photo.height}, ostrość ${sharpness.toFixed(0)}.`;
    await refreshCount();
  };

  screen.querySelector("#shot")!.addEventListener("click", () => void take(true));
  screen.querySelector("#torch")!.addEventListener("click", async () => {
    const next = !cameraState().torch;
    const ok = await setTorch(next);
    status.textContent = ok ? (next ? "Latarka włączona." : "Latarka wyłączona.") : "Ten aparat nie udostępnia latarki w Safari.";
  });
  screen.querySelector("#auto")!.addEventListener("click", () => {
    auto = !auto;
    (screen.querySelector("#auto") as HTMLButtonElement).textContent = auto ? "Auto: stop" : "Auto: start";
  });
  screen.querySelector("#import")!.addEventListener("click", () => screen.querySelector<HTMLInputElement>("#file")!.click());
  const importFiles = async (files: File[], source: string) => {
    for (const file of files) {
      const bitmap = await createImageBitmap(file);
      const sharpness = measureSharpness(bitmap, bitmap.width, bitmap.height);
      const lens = await guessLens(file);
      await savePhoto({
        id: uid(),
        sessionId: activeSession!.id,
        blob: file,
        lens,
        sharpness,
        heading: null,
        elevation: null,
        createdAt: Date.now(),
        width: bitmap.width,
        height: bitmap.height,
      });
      bitmap.close();
    }
    await refreshCount();
    status.textContent = `Dodano ${files.length} zdjęć ${source}.`;
  };
  screen.querySelector("#file")!.addEventListener("change", async (event) => {
    const input = event.target as HTMLInputElement;
    await importFiles([...(input.files || [])], "z galerii");
    input.value = "";
  });
  screen.querySelector("#system-file")!.addEventListener("change", async (event) => {
    const input = event.target as HTMLInputElement;
    await importFiles([...(input.files || [])], "z aparatu systemowego");
    input.value = "";
  });

  stopCaptureLoop();
  captureTimer = window.setInterval(() => {
    if (!auto || view !== "capture") return;
    const mode = (screen.querySelector("#mode") as HTMLSelectElement).value;
    const now = Date.now();
    if (mode === "time" && now - lastShot > 1200) {
      lastShot = now;
      void take(false);
    }
    if (mode === "angle" && heading != null) {
      if (lastHeading == null) lastHeading = heading;
      const delta = Math.abs(((heading - lastHeading + 540) % 360) - 180);
      if (delta >= 12) {
        lastHeading = heading;
        lastShot = now;
        void take(false);
      }
    }
  }, 250);
}

function stopCaptureLoop() {
  if (captureTimer != null) window.clearInterval(captureTimer);
  captureTimer = null;
}

async function guessLens(file: File): Promise<LensId> {
  const buffer = await file.arrayBuffer();
  const viewBytes = new DataView(buffer);
  // Very small EXIF scan for FocalLengthIn35mmFilm (0xA405).
  if (viewBytes.byteLength > 4 && viewBytes.getUint16(0) === 0xffd8) {
    const text = new TextDecoder("latin1").decode(buffer.slice(0, Math.min(buffer.byteLength, 128000)));
    const ultra = /iPhone.*ultra/i.test(text);
    if (ultra) return "ultrawide";
  }
  return "imported";
}

async function renderReview() {
  if (!activeSession) return setView("home");
  const photos = await listPhotos(activeSession.id);
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" data-go="home">Sesje</button><strong>${escapeHtml(activeSession.name)}</strong><button class="ghost" id="more">Aparat</button></div>
    <section class="card">
      <div class="muted small">${photos.length} zdjęć · główny ${photos.filter((p) => p.lens === "wide").length} · ultraszeroki ${photos.filter((p) => p.lens === "ultrawide").length} · galeria ${photos.filter((p) => p.lens === "imported").length}</div>
      <div class="thumbs" id="thumbs"></div>
    </section>
    <section class="card stack">
      <label class="small">Jakość rekonstrukcji
        <select id="preset"><option value="fast">Szybki podgląd</option><option value="high">Wysoka jakość</option></select>
      </label>
      <button class="primary" id="send" ${photos.length < 8 ? "disabled" : ""}>Wyślij i rekonstruuj</button>
      <button class="danger" id="drop">Usuń sesję</button>
    </section>
  </main>`);
  app.appendChild(screen);
  (screen.querySelector("#preset") as HTMLSelectElement).value = activeSession.preset;
  const thumbs = screen.querySelector("#thumbs")!;
  for (const photo of photos) {
    const img = document.createElement("img");
    img.src = URL.createObjectURL(photo.blob);
    if (photo.lens === "ultrawide") img.className = "ultra";
    img.title = `${photo.lens}, ostrość ${photo.sharpness.toFixed(0)}`;
    img.addEventListener("click", async () => {
      await deletePhoto(photo.id);
      setView("review");
    });
    thumbs.appendChild(img);
  }
  screen.querySelector("[data-go]")!.addEventListener("click", () => setView("home"));
  screen.querySelector("#more")!.addEventListener("click", () => {
    pendingCamera = requestCameraFromGesture();
    setView("capture");
  });
  screen.querySelector("#drop")!.addEventListener("click", async () => {
    await deleteSession(activeSession!.id);
    activeSession = null;
    setView("home");
  });
  screen.querySelector("#send")!.addEventListener("click", async () => {
    activeSession!.preset = (screen.querySelector("#preset") as HTMLSelectElement).value as "fast" | "high";
    await saveSession(activeSession!);
    setView("job");
  });
}

async function renderJob() {
  if (!activeSession) return setView("home");
  const settings = loadSettings();
  const photos = await listPhotos(activeSession.id);
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" data-go="review">Wróć</button><strong>Rekonstrukcja</strong><span></span></div>
    <section class="card stack">
      <div id="msg" class="small">Przygotowuję wysyłkę…</div>
      <div class="bar"><span id="bar"></span></div>
      <div class="muted small" id="detail"></div>
      <button class="primary hidden" id="open">Otwórz model</button>
    </section>
  </main>`);
  app.appendChild(screen);
  screen.querySelector("[data-go]")!.addEventListener("click", () => setView("review"));
  const msg = screen.querySelector("#msg")!;
  const bar = screen.querySelector<HTMLElement>("#bar")!;
  const detail = screen.querySelector("#detail")!;

  if (!settings.backend) {
    msg.textContent = "Najpierw ustaw adres backendu.";
    return;
  }

  try {
    let jobId = activeSession.jobId;
    if (!jobId) {
      const created = await fetch(`${settings.backend}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: activeSession.name, preset: activeSession.preset }),
      }).then((r) => r.json());
      jobId = created.id;
      activeSession.jobId = jobId;
      activeSession.status = "wysyłanie";
      await saveSession(activeSession);
    }
    const chunkSize = 512 * 1024;
    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      const buffer = await photo.blob.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        const response = await fetch(`${settings.backend}/api/jobs/${jobId}/photos/${photo.id}?offset=${offset}&total=${bytes.length}&lens=${photo.lens}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: slice,
        });
        if (!response.ok) throw new Error("Wysyłka zdjęcia nie powiodła się.");
      }
      const ratio = (i + 1) / photos.length;
      bar.style.width = `${Math.round(ratio * 45)}%`;
      msg.textContent = `Wysłano ${i + 1} z ${photos.length} zdjęć`;
    }
    await fetch(`${settings.backend}/api/jobs/${jobId}/complete`, { method: "POST" });
    activeSession.status = "rekonstrukcja";
    await saveSession(activeSession);

    const poll = async () => {
      if (view !== "job" || !activeSession?.jobId) return;
      const status = await fetch(`${settings.backend}/api/jobs/${activeSession.jobId}`).then((r) => r.json());
      msg.textContent = status.message || status.state;
      detail.textContent = status.stage || "";
      bar.style.width = `${Math.round(45 + (status.progress || 0) * 55)}%`;
      if (status.state === "done") {
        activeSession.status = "gotowe";
        await saveSession(activeSession);
        const open = screen.querySelector("#open")!;
        open.classList.remove("hidden");
        open.addEventListener("click", () => setView("viewer"));
        return;
      }
      if (status.state === "error") {
        msg.textContent = status.message || "Błąd rekonstrukcji";
        detail.textContent = status.error || "";
        return;
      }
      window.setTimeout(() => void poll(), 1200);
    };
    void poll();
  } catch (error) {
    msg.textContent = error instanceof Error ? error.message : "Nie udało się połączyć z backendem.";
  }
}

async function renderViewer() {
  if (!activeSession?.jobId) return setView("review");
  const settings = loadSettings();
  app.innerHTML = "";
  const screen = el(`<main class="screen">
    <div class="top"><button class="ghost" data-go="review">Wróć</button><strong>Model</strong><span></span></div>
    <div class="viewer" id="viewer"></div>
    <section class="card stack">
      <div class="row">
        <button class="ghost" id="measure">Miarka</button>
        <button class="ghost" id="clear">Wyczyść miarkę</button>
      </div>
      <div class="small" id="distance">Dotknij dwóch punktów na modelu.</div>
      <label class="small">Znany wymiar między punktami albo długość wzorca (mm)
        <input id="mm" type="number" min="0.1" step="0.1" placeholder="np. 42.0" />
      </label>
      <button class="primary" id="scale">Ustaw skalę w milimetrach</button>
      <div class="row">
        <button class="ghost" id="stl">Pobierz STL</button>
        <button class="ghost" id="obj">Pobierz OBJ</button>
        <button class="ghost" id="glb">Pobierz GLB</button>
      </div>
    </section>
  </main>`);
  app.appendChild(screen);
  screen.querySelector("[data-go]")!.addEventListener("click", () => setView("review"));
  const host = screen.querySelector<HTMLElement>("#viewer")!;
  const url = `${settings.backend}/api/jobs/${activeSession.jobId}/files/model.glb`;
  viewer = await mountViewer(host, url);
  let measuring = false;
  const distance = screen.querySelector("#distance")!;
  screen.querySelector("#measure")!.addEventListener("click", () => {
    measuring = !measuring;
    viewer?.setMeasureMode(measuring);
    distance.textContent = measuring ? "Tryb miarki: wskaż dwa punkty." : "Obracanie modelu.";
  });
  screen.querySelector("#clear")!.addEventListener("click", () => {
    viewer?.clearMeasure();
    distance.textContent = "Miarka wyczyszczona.";
  });
  host.addEventListener("pointerup", () => {
    const value = viewer?.getMeasureDistance();
    if (value != null) distance.textContent = `Odległość: ${value.toFixed(2)} jednostek modelu.`;
  });
  screen.querySelector("#scale")!.addEventListener("click", async () => {
    const measured = viewer?.getMeasureDistance();
    const mm = Number((screen.querySelector("#mm") as HTMLInputElement).value);
    if (!measured || !mm) {
      distance.textContent = "Najpierw zmierz dwa punkty i wpisz prawdziwą długość w mm.";
      return;
    }
    const scale = mm / measured;
    viewer?.applyScale(scale);
    distance.textContent = `Skala ustawiona. Model jest w milimetrach (×${scale.toFixed(4)}).`;
    await fetch(`${settings.backend}/api/jobs/${activeSession!.jobId}/scale`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scale }),
    }).catch(() => undefined);
  });
  const download = async (kind: "stl" | "obj" | "glb") => {
    const blob = await viewer!.exportBlob(kind);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `skan.${kind}`;
    a.click();
  };
  screen.querySelector("#stl")!.addEventListener("click", () => void download("stl"));
  screen.querySelector("#obj")!.addEventListener("click", () => void download("obj"));
  screen.querySelector("#glb")!.addEventListener("click", () => void download("glb"));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}
function escapeAttr(value: string): string {
  return escapeHtml(value);
}

void render();
void APP_ORIGIN;
