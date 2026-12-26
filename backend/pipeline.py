"""COLMAP + OpenMVS reconstruction. CPU always works; CUDA is used when the COLMAP build and GPU allow it."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

# Embedded Windows Python ignores the script directory when python*._pth exists.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from meshutil import cleanup_mesh, export_all

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"}


class PipelineError(RuntimeError):
    pass


def which_tool(name: str, extra_dirs: list[Path]) -> str | None:
    found = shutil.which(name) or shutil.which(f"{name}.exe")
    if found:
        return found
    names = {name.lower(), f"{name}.exe".lower()}
    for folder in extra_dirs:
        if not folder.exists():
            continue
        for candidate in (folder / name, folder / f"{name}.exe", folder / "bin" / f"{name}.exe", folder / "bin" / name):
            if candidate.exists():
                return str(candidate)
        for path in folder.rglob("*"):
            if path.is_file() and path.name.lower() in names:
                return str(path)
    return None


def tool_dirs() -> list[Path]:
    raw = os.environ.get("SKANER_TOOL_DIRS", "")
    dirs = [Path(p) for p in raw.split(os.pathsep) if p]
    here = Path(__file__).resolve().parent
    dirs.extend([here, here / "bin", here.parent / "tools"])
    return dirs


def find_colmap() -> str:
    path = which_tool("colmap", tool_dirs())
    if not path:
        raise PipelineError("Nie znaleziono COLMAP. Uruchom ponownie instalator Skaner3D.")
    return path


def find_openmvs(name: str) -> str:
    path = which_tool(name, tool_dirs())
    if not path:
        raise PipelineError(f"Nie znaleziono {name} (OpenMVS). Uruchom ponownie instalator Skaner3D.")
    return path


def colmap_help(colmap: str) -> str:
    proc = subprocess.run([colmap, "feature_extractor", "-h"], capture_output=True, text=True)
    return (proc.stdout or "") + (proc.stderr or "")


def colmap_flags(colmap: str) -> dict:
    text = colmap_help(colmap)
    modern = "--FeatureExtraction.use_gpu" in text
    return {
        "modern": modern,
        "use_gpu_extract": "--FeatureExtraction.use_gpu" if modern else "--SiftExtraction.use_gpu",
        "use_gpu_match": "--FeatureMatching.use_gpu" if modern else "--SiftMatching.use_gpu",
        "max_image": "--FeatureExtraction.max_image_size" if "--FeatureExtraction.max_image_size" in text else "--SiftExtraction.max_image_size",
        "threads_extract": "--FeatureExtraction.num_threads" if "--FeatureExtraction.num_threads" in text else "--SiftExtraction.num_threads",
        "threads_match": "--FeatureMatching.num_threads" if "--FeatureMatching.num_threads" in text else "--SiftMatching.num_threads",
        "camera_mode": "--ImageReader.camera_mode" if "--ImageReader.camera_mode " in text or "--ImageReader.camera_mode\n" in text else None,
        "cuda_build": "with CUDA" in (subprocess.run([colmap, "-h"], capture_output=True, text=True).stdout or ""),
    }


def gpu_available() -> bool:
    smi = shutil.which("nvidia-smi")
    if not smi:
        return False
    proc = subprocess.run([smi, "-L"], capture_output=True, text=True)
    return proc.returncode == 0 and "GPU" in (proc.stdout or "")


def prepare_colmap_env(colmap: str) -> None:
    """Windows COLMAP builds need Qt plugins and the bin folder on PATH."""
    exe = Path(colmap).resolve()
    roots = [exe.parent, exe.parent.parent]
    path_parts = [os.environ.get("PATH", "")]
    for root in roots:
        plugins = root / "plugins"
        if plugins.is_dir():
            os.environ["QT_PLUGIN_PATH"] = str(plugins)
        bin_dir = root / "bin"
        if bin_dir.is_dir():
            path_parts.insert(0, str(bin_dir))
        path_parts.insert(0, str(root))
    os.environ["PATH"] = os.pathsep.join(part for part in path_parts if part)
    if os.name != "nt":
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")


def run_cmd(args: list[str], log_path: Path, cwd: Path | None = None) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8", errors="replace") as log:
        log.write("\n$ " + " ".join(args) + "\n")
        log.flush()
        proc = subprocess.run(args, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, text=True)
    if proc.returncode != 0:
        raise PipelineError(f"Polecenie nie powiodło się ({proc.returncode}): {args[0]} {args[1] if len(args) > 1 else ''}")


def list_images(root: Path) -> list[Path]:
    files = [p for p in root.rglob("*") if p.suffix.lower() in IMAGE_EXTS and p.is_file()]
    return sorted(files)


def largest_sparse_model(sparse_root: Path) -> Path:
    candidates = []
    if (sparse_root / "cameras.bin").exists() or (sparse_root / "cameras.txt").exists():
        candidates.append(sparse_root)
    for child in sparse_root.iterdir() if sparse_root.exists() else []:
        if child.is_dir() and ((child / "cameras.bin").exists() or (child / "cameras.txt").exists()):
            candidates.append(child)
    if not candidates:
        raise PipelineError("COLMAP nie zbudował modelu rzadkiego. Zrób więcej ostrych zdjęć z zachodzącymi kadrami.")
    def score(folder: Path) -> int:
        images = folder / "images.bin"
        return images.stat().st_size if images.exists() else 0
    return max(candidates, key=score)


def reconstruct(job_dir: Path, preset: str, progress) -> dict:
    started = time.time()
    images = job_dir / "images"
    work = job_dir / "work"
    out = job_dir / "output"
    work.mkdir(parents=True, exist_ok=True)
    out.mkdir(parents=True, exist_ok=True)
    log_path = job_dir / "pipeline.log"

    photos = list_images(images)
    if len(photos) < 8:
        raise PipelineError("Za mało zdjęć do rekonstrukcji. Potrzeba co najmniej 8, najlepiej 40–150.")

    colmap = find_colmap()
    prepare_colmap_env(colmap)
    flags = colmap_flags(colmap)
    use_gpu = bool(flags["cuda_build"] and gpu_available())
    gpu_flag = "1" if use_gpu else "0"
    fast = preset != "high"
    max_size = "1400" if fast else "2200"
    max_features = "4096" if fast else "8192"

    folders = {p.parent.name for p in photos if p.parent != images}
    multi_cam = len(folders) >= 2

    progress("features", "Wykrywanie cech na zdjęciach", 0.08)
    db = work / "database.db"
    if db.exists():
        db.unlink()
    extract = [
        colmap, "feature_extractor",
        "--database_path", str(db),
        "--image_path", str(images),
        "--ImageReader.camera_model", "SIMPLE_RADIAL",
        flags["use_gpu_extract"], gpu_flag,
        flags["max_image"], max_size,
        flags["threads_extract"], str(os.cpu_count() or 4),
        "--SiftExtraction.max_num_features", max_features,
    ]
    if flags["camera_mode"]:
        extract += ["--ImageReader.camera_mode", "PER_FOLDER" if multi_cam else "SINGLE"]
    elif multi_cam:
        extract += ["--ImageReader.single_camera_per_folder", "1"]
    else:
        extract += ["--ImageReader.single_camera", "1"]
    run_cmd(extract, log_path)

    progress("matching", "Dopasowywanie zdjęć", 0.28)
    matcher = "exhaustive_matcher" if len(photos) <= 90 else "sequential_matcher"
    match = [
        colmap, matcher,
        "--database_path", str(db),
        flags["use_gpu_match"], gpu_flag,
        flags["threads_match"], str(os.cpu_count() or 4),
    ]
    run_cmd(match, log_path)

    progress("sparse", "Budowa rzadkiej chmury punktów", 0.46)
    sparse = work / "sparse"
    if sparse.exists():
        shutil.rmtree(sparse)
    sparse.mkdir()
    run_cmd([
        colmap, "mapper",
        "--database_path", str(db),
        "--image_path", str(images),
        "--output_path", str(sparse),
    ], log_path)
    model = largest_sparse_model(sparse)

    progress("undistort", "Prostowanie zdjęć", 0.58)
    dense = work / "dense"
    if dense.exists():
        shutil.rmtree(dense)
    run_cmd([
        colmap, "image_undistorter",
        "--image_path", str(images),
        "--input_path", str(model),
        "--output_path", str(dense),
        "--output_type", "COLMAP",
        "--max_image_size", max_size,
    ], log_path)

    mesh_src = None
    dense_backend = "openmvs"
    if use_gpu:
        progress("dense", "Gęsta rekonstrukcja CUDA", 0.68)
        try:
            run_cmd([
                colmap, "patch_match_stereo",
                "--workspace_path", str(dense),
                "--PatchMatchStereo.geom_consistency", "true" if not fast else "false",
            ], log_path)
            fused = dense / "fused.ply"
            run_cmd([
                colmap, "stereo_fusion",
                "--workspace_path", str(dense),
                "--output_path", str(fused),
            ], log_path)
            meshed = dense / "meshed.ply"
            run_cmd([
                colmap, "poisson_mesher",
                "--input_path", str(fused),
                "--output_path", str(meshed),
            ], log_path)
            mesh_src = meshed
            dense_backend = "colmap-cuda"
        except PipelineError:
            mesh_src = None

    if mesh_src is None:
        progress("dense", "Gęsta chmura punktów OpenMVS", 0.68)
        interface = find_openmvs("InterfaceCOLMAP")
        densify = find_openmvs("DensifyPointCloud")
        reconstruct_mesh = find_openmvs("ReconstructMesh")
        scene = work / "scene.mvs"
        run_cmd([
            interface,
            "-i", str(dense),
            "-o", str(scene),
            "--image-folder", str(dense / "images"),
        ], log_path, cwd=work)
        densify_args = [densify, str(scene), "-o", str(work / "scene_dense.mvs")]
        if fast:
            densify_args += ["--resolution-level", "2"]
        else:
            densify_args += ["--resolution-level", "1"]
        run_cmd(densify_args, log_path, cwd=work)
        mesh_mvs = work / "scene_dense_mesh.mvs"
        run_cmd([reconstruct_mesh, str(work / "scene_dense.mvs"), "-o", str(mesh_mvs)], log_path, cwd=work)
        ply = work / "scene_dense_mesh.ply"
        if not ply.exists():
            # Some OpenMVS builds write the mesh next to the input name.
            found = list(work.glob("*mesh*.ply"))
            if not found:
                raise PipelineError("OpenMVS nie zapisał siatki.")
            ply = found[0]
        if not fast:
            try:
                refine = find_openmvs("RefineMesh")
                refined = work / "scene_refined.mvs"
                progress("refine", "Dopracowanie siatki", 0.82)
                run_cmd([refine, str(mesh_mvs), "-o", str(refined)], log_path, cwd=work)
                refined_ply = work / "scene_refined.ply"
                if refined_ply.exists():
                    ply = refined_ply
            except PipelineError:
                pass
        mesh_src = ply
        dense_backend = "openmvs-cpu"

    progress("cleanup", "Czyszczenie siatki", 0.90)
    mesh = cleanup_mesh(Path(mesh_src), "high" if not fast else "fast")
    mesh.export(out / "source.glb")
    meta = export_all(mesh, out, scale=1.0)
    elapsed = time.time() - started
    result = {
        "preset": preset,
        "photos": len(photos),
        "gpu": use_gpu,
        "denseBackend": dense_backend,
        "seconds": round(elapsed, 1),
        "multiCamera": multi_cam,
        **meta,
    }
    (out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    progress("done", "Gotowe", 1.0)
    return result
