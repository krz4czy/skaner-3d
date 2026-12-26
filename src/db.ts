export type LensId = "wide" | "ultrawide" | "imported";

export interface PhotoRecord {
  id: string;
  sessionId: string;
  blob: Blob;
  lens: LensId;
  sharpness: number;
  heading: number | null;
  elevation: number | null;
  createdAt: number;
  width: number;
  height: number;
}

export interface SessionRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  preset: "fast" | "high";
  jobId?: string;
  status?: string;
}

const DB_NAME = "skaner-3d";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions", { keyPath: "id" });
      if (!db.objectStoreNames.contains("photos")) {
        const photos = db.createObjectStore("photos", { keyPath: "id" });
        photos.createIndex("sessionId", "sessionId");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function listSessions(): Promise<SessionRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("sessions").objectStore("sessions").getAll();
    req.onsuccess = () => {
      const rows = (req.result as SessionRecord[]).sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveSession(session: SessionRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("sessions", "readwrite");
  tx.objectStore("sessions").put(session);
  await txDone(tx);
}

export async function getSession(id: string): Promise<SessionRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("sessions").objectStore("sessions").get(id);
    req.onsuccess = () => resolve(req.result as SessionRecord | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteSession(id: string): Promise<void> {
  const photos = await listPhotos(id);
  const db = await openDb();
  const tx = db.transaction(["sessions", "photos"], "readwrite");
  tx.objectStore("sessions").delete(id);
  for (const photo of photos) tx.objectStore("photos").delete(photo.id);
  await txDone(tx);
}

export async function savePhoto(photo: PhotoRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("photos", "readwrite");
  tx.objectStore("photos").put(photo);
  await txDone(tx);
}

export async function listPhotos(sessionId: string): Promise<PhotoRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("photos").objectStore("photos").index("sessionId").getAll(sessionId);
    req.onsuccess = () => {
      const rows = (req.result as PhotoRecord[]).sort((a, b) => a.createdAt - b.createdAt);
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deletePhoto(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("photos", "readwrite");
  tx.objectStore("photos").delete(id);
  await txDone(tx);
}

export function uid(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}
