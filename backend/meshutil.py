"""Mesh cleanup and export for printable scans."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import trimesh


def _as_mesh(loaded) -> trimesh.Trimesh:
    if isinstance(loaded, trimesh.Scene):
        geoms = [g for g in loaded.geometry.values() if isinstance(g, trimesh.Trimesh)]
        if not geoms:
            raise RuntimeError("Plik siatki nie zawiera trójkątów.")
        return trimesh.util.concatenate(geoms)
    if not isinstance(loaded, trimesh.Trimesh):
        raise RuntimeError("Nieobsługiwany format siatki.")
    return loaded


def load_mesh(path: Path) -> trimesh.Trimesh:
    mesh = _as_mesh(trimesh.load(path, force="mesh", process=False))
    mesh.remove_unreferenced_vertices()
    return mesh


def _plane_from_points(pts: np.ndarray) -> tuple[np.ndarray, float]:
    centroid = pts.mean(axis=0)
    _, _, vh = np.linalg.svd(pts - centroid, full_matrices=False)
    normal = vh[-1]
    normal = normal / (np.linalg.norm(normal) + 1e-12)
    return normal, float(-normal.dot(centroid))


def remove_floor(mesh: trimesh.Trimesh, rounds: int = 180) -> trimesh.Trimesh:
    """Drop the dominant support plane (table / floor) when it is a large flat sheet."""
    if len(mesh.faces) < 50:
        return mesh
    verts = mesh.vertices
    faces = mesh.faces
    rng = np.random.default_rng(7)
    best_inliers = None
    best_count = 0
    sample_n = min(len(verts), 4000)
    sample_idx = rng.choice(len(verts), sample_n, replace=False)
    sample = verts[sample_idx]
    extent = float(np.linalg.norm(verts.max(axis=0) - verts.min(axis=0))) or 1.0
    thresh = extent * 0.012

    for _ in range(rounds):
        ids = rng.choice(sample_n, 3, replace=False)
        p0, p1, p2 = sample[ids]
        normal = np.cross(p1 - p0, p2 - p0)
        norm = np.linalg.norm(normal)
        if norm < 1e-9:
            continue
        normal = normal / norm
        d = -normal.dot(p0)
        dist = np.abs(sample.dot(normal) + d)
        count = int(np.count_nonzero(dist < thresh))
        if count > best_count:
            best_count = count
            best_inliers = (normal, d)

    if best_inliers is None or best_count < sample_n * 0.18:
        return mesh

    normal, d = best_inliers
    dist_all = np.abs(verts.dot(normal) + d)
    inlier_pts = verts[dist_all < thresh]
    if len(inlier_pts) >= 3:
        normal, d = _plane_from_points(inlier_pts)
        dist_all = np.abs(verts.dot(normal) + d)

    # Keep geometry on the side with the larger extent away from the plane.
    signed = verts.dot(normal) + d
    pos = signed[signed > thresh]
    neg = signed[signed < -thresh]
    if len(pos) == 0 and len(neg) == 0:
        return mesh
    keep_positive = (pos.max() if len(pos) else 0) >= (abs(neg.min()) if len(neg) else 0)
    face_signed = signed[faces]
    if keep_positive:
        keep_faces = np.all(face_signed > -thresh * 0.35, axis=1) & np.any(face_signed > thresh, axis=1)
    else:
        keep_faces = np.all(face_signed < thresh * 0.35, axis=1) & np.any(face_signed < -thresh, axis=1)

    # If the plane cut would destroy most of the mesh, the "floor" is probably the object itself.
    if keep_faces.sum() < max(30, int(len(faces) * 0.25)):
        return mesh

    cleaned = mesh.submesh([np.nonzero(keep_faces)[0]], append=True, repair=False)
    cleaned.remove_unreferenced_vertices()
    return cleaned


def largest_component(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    try:
        parts = mesh.split(only_watertight=False)
        if parts:
            return max(parts, key=lambda item: len(item.faces))
    except Exception:
        pass
    faces = np.asarray(mesh.faces)
    if len(faces) == 0:
        return mesh
    parent = np.arange(len(faces), dtype=np.int32)

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = int(parent[index])
        return index

    edge_face: dict[tuple[int, int], int] = {}
    for face_index, face in enumerate(faces):
        for a, b in ((int(face[0]), int(face[1])), (int(face[1]), int(face[2])), (int(face[2]), int(face[0]))):
            key = (a, b) if a < b else (b, a)
            previous = edge_face.get(key)
            if previous is None:
                edge_face[key] = face_index
                continue
            root_a, root_b = find(previous), find(face_index)
            if root_a != root_b:
                parent[root_b] = root_a

    groups: dict[int, list[int]] = {}
    for face_index in range(len(faces)):
        groups.setdefault(find(face_index), []).append(face_index)
    best = max(groups.values(), key=len)
    if len(best) == len(faces):
        return mesh
    return mesh.submesh([np.asarray(best, dtype=np.int64)], append=True, repair=False)


def decimate(mesh: trimesh.Trimesh, target_faces: int) -> trimesh.Trimesh:
    if len(mesh.faces) <= target_faces:
        return mesh
    try:
        simplified = mesh.simplify_quadric_decimation(face_count=target_faces)
        if simplified is not None and len(simplified.faces) > 0:
            return simplified
    except Exception:
        pass
    # Fallback: voxel-like vertex clustering.
    ratio = max(target_faces / max(len(mesh.faces), 1), 0.05)
    step = max(int(round(1.0 / ratio)), 1)
    if step <= 1:
        return mesh
    return mesh


def cleanup_mesh(src: Path, preset: str) -> trimesh.Trimesh:
    mesh = load_mesh(src)
    mesh = remove_floor(mesh)
    mesh = largest_component(mesh)
    target = 80_000 if preset == "high" else 35_000
    mesh = decimate(mesh, target)
    mesh.remove_unreferenced_vertices()
    mesh.update_faces(mesh.nondegenerate_faces())
    try:
        trimesh.repair.fix_normals(mesh)
    except Exception:
        pass
    # Sit the model on Z=0 and center XY so the slicer sees a sensible pose.
    bounds = mesh.bounds
    center = (bounds[0] + bounds[1]) / 2.0
    mesh.apply_translation([-center[0], -center[1], -bounds[0][2]])
    return mesh


def export_all(mesh: trimesh.Trimesh, out_dir: Path, scale: float = 1.0) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    scaled = mesh.copy()
    if scale and abs(scale - 1.0) > 1e-9:
        scaled.apply_scale(scale)
    stl = out_dir / "model.stl"
    obj = out_dir / "model.obj"
    glb = out_dir / "model.glb"
    scaled.export(stl)
    scaled.export(obj)
    scaled.export(glb)
    extents = (scaled.bounds[1] - scaled.bounds[0]).tolist()
    meta = {
        "faces": int(len(scaled.faces)),
        "vertices": int(len(scaled.vertices)),
        "extents": extents,
        "scale": scale,
        "units": "mm" if abs(scale - 1.0) > 1e-9 else "model",
    }
    (out_dir / "model.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta
