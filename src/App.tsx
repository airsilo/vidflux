import { useState, useEffect, useRef, useMemo } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { open, ask, message } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useQueueStore, QueueJob, CropMode, AudioMode } from "./store/queueStore";
import { usePersistedState } from "./hooks/usePersistedState";
import { APP_VERSION } from "./version";
import "./index.css";

/* ==================== MODULE-LEVEL CANCEL TRACKER ==================== */
const CANCELLED_JOBS: Set<string> = new Set();

/* ==================== TYPES ==================== */
interface FfprobeStream {
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  bit_rate?: string;
  pix_fmt?: string;
  [k: string]: unknown;
}
interface FfprobeResult {
  format: { duration: string; size: string; bit_rate?: string };
  streams: FfprobeStream[];
}
interface ProgressEvent {
  job_id: string;
  percent: number;
  speed: string;
  fps: string;
  bitrate: string;
  eta_seconds: number | null;
}
interface CompleteEvent {
  job_id: string;
  success: boolean;
  message: string;
  output_path: string;
}
interface HwEncoder {
  encoder: string;
  vendor: string;
  working: boolean;
}

/* ==================== CONSTANTS ==================== */
const MIN_BITRATE_FLOOR_BPS = 100_000;
const HIGH_QUALITY_FLOOR_BPS = 6_000_000;
const ABSOLUTE_CEILING_BPS = 90_000_000;

const MEDIA_EXTENSIONS = new Set([
  "mp4", "mkv", "mov", "webm", "avi", "m4v", "wmv", "flv",
  "mpg", "mpeg", "ts", "m2ts", "3gp", "vob", "ogv",
  "mp3", "aac", "flac", "wav", "ogg", "opus", "m4a", "wma",
]);

const AUDIO_EXTENSIONS = [
  "mp3", "wav", "aac", "m4a", "flac", "ogg", "opus", "wma",
];

interface ResolutionOption {
  id: string;
  label: string;
  width: number;
  height: number;
  recommendedBps: number;
}
const RESOLUTION_OPTIONS: ResolutionOption[] = [
  { id: "original", label: "Original", width: 0, height: 0, recommendedBps: 0 },
  { id: "480p", label: "480p (854×480)", width: 854, height: 480, recommendedBps: 1_500_000 },
  { id: "720p", label: "720p (1280×720)", width: 1280, height: 720, recommendedBps: 2_500_000 },
  { id: "1080p", label: "1080p (1920×1080)", width: 1920, height: 1080, recommendedBps: 5_000_000 },
  { id: "1440p", label: "1440p (2560×1440)", width: 2560, height: 1440, recommendedBps: 6_000_000 },
  { id: "4k", label: "4K (3840×2160)", width: 3840, height: 2160, recommendedBps: 20_000_000 },
  { id: "yt-1080p", label: "YouTube 1080p", width: 1920, height: 1080, recommendedBps: 6_000_000 },
  { id: "yt-4k", label: "YouTube 4K", width: 3840, height: 2160, recommendedBps: 40_000_000 },
  { id: "ig-feed", label: "Instagram Feed (1:1)", width: 1080, height: 1080, recommendedBps: 3_500_000 },
  { id: "ig-story", label: "Instagram Story/Reel (9:16)", width: 1080, height: 1920, recommendedBps: 3_500_000 },
  { id: "twitter", label: "Twitter/X (720p)", width: 1280, height: 720, recommendedBps: 5_000_000 },
  { id: "tiktok", label: "TikTok (9:16)", width: 1080, height: 1920, recommendedBps: 3_000_000 },
];

function getResolutionOption(id: string): ResolutionOption {
  return RESOLUTION_OPTIONS.find((r) => r.id === id) || RESOLUTION_OPTIONS[0];
}

const ASPECT_CHANGING_PRESETS = new Set(["ig-feed", "ig-story", "tiktok"]);

/* ==================== HELPERS ==================== */
function formatDuration(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "—";
  if (seconds === 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`
    : `${m}:${s.toString().padStart(2, "0")}`;
}
function formatPreciseTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "0:00.0";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  const tenth = Math.floor((seconds % 1) * 10);
  return `${m}:${s.toString().padStart(2, "0")}.${tenth}`;
}
function formatEditableTime(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return "";
  const rounded = Math.round(seconds * 10) / 10;
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const rem = rounded % 60;
  const sStr = Number.isInteger(rem) ? rem.toString().padStart(2, "0") : rem.toFixed(1).padStart(4, "0");
  return h > 0
    ? `${h}:${m.toString().padStart(2, "0")}:${sStr}`
    : `${m}:${sStr}`;
}
function parseTimeSeconds(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const v = parseFloat(s);
    return isFinite(v) && v >= 0 ? v : null;
  }
  const parts = s.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const p of parts) {
    if (!/^\d+(\.\d+)?$/.test(p.trim())) return null;
    total = total * 60 + parseFloat(p.trim());
  }
  return isFinite(total) && total >= 0 ? total : null;
}
function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function formatBitrate(bps: number): string {
  if (!bps || bps <= 0) return "—";
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(0)} kbps`;
  return `${bps} bps`;
}
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
function dirname(p: string): string {
  const idx = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return idx > 0 ? p.substring(0, idx) : p;
}
function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.substring(0, i) : name;
}
function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.substring(i + 1).toLowerCase() : "";
}
function generateJobId(): string {
  return `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
function pathsEqual(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
  return norm(a) === norm(b);
}
function is10BitPixelFormat(pixFmt: string): boolean {
  return /10le|10be|p010|yuv422p10|yuv444p10/i.test(pixFmt || "");
}
function computeTargetBitrate(sourceBps: number, percent: number): number {
  const base = sourceBps > 0 ? sourceBps : HIGH_QUALITY_FLOOR_BPS;
  let target = Math.round(base * (percent / 50));
  if (percent < 50) {
    if (target < MIN_BITRATE_FLOOR_BPS) target = MIN_BITRATE_FLOOR_BPS;
  } else {
    if (target < HIGH_QUALITY_FLOOR_BPS) target = HIGH_QUALITY_FLOOR_BPS;
  }
  if (target > ABSOLUTE_CEILING_BPS) target = ABSOLUTE_CEILING_BPS;
  return target;
}

/* ==================== PRESETS ==================== */
interface Preset {
  id: string;
  name: string;
  shortName: string;
  ext: string;
  category: string;
  description: string;
  codecFamily?: "h264" | "hevc" | "av1";
  is10BitTarget?: boolean;
  swArgs: string[];
  hwArgs: Record<string, string[]>;
  ignoreBitrateSlider?: boolean;
  ignoreResolution?: boolean;
  hasCustomScale?: boolean;
}

const PRESETS: Preset[] = [
  {
    id: "mp4-h264",
    name: "MP4 — H.264 + AAC (Universal)",
    shortName: "MP4 H.264",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "h264",
    description: "Best compatibility. Auto-converts 10-bit to 8-bit when needed.",
    swArgs: ["-c:v", "libx264", "-preset", "faster", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "mp4-h264-10bit",
    name: "MP4 — H.264 + AAC (10-bit source, CPU)",
    shortName: "MP4 H.264 (CPU 8-bit)",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "h264",
    description: "High-precision CPU 8-bit conversion for 10-bit masters.",
    swArgs: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {},
  },
  {
    id: "mp4-h264-fast",
    name: "MP4 — H.264 + AAC (Fast)",
    shortName: "MP4 Fast",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "h264",
    description: "Faster encode, slightly larger file.",
    swArgs: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "h264_qsv", "-preset", "fast", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "h264_amf", "-quality", "speed", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "mp4-h264-copy",
    name: "MP4 — H.264 (keep original audio)",
    shortName: "MP4 Keep Audio",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "h264",
    description: "Fastest — copies original audio stream without re-encode.",
    swArgs: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"],
      qsv: ["-c:v", "h264_qsv", "-preset", "fast", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"],
      amf: ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"],
    },
  },
  {
    id: "mp4-h265",
    name: "MP4 — H.265 + AAC (Smaller)",
    shortName: "MP4 H.265",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "hevc",
    description: "Smaller files at great visual quality.",
    swArgs: ["-c:v", "libx265", "-preset", "fast", "-crf", "26", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "hevc_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", "26", "-b:v", "0", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", "26", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "hevc_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "24", "-qp_p", "26", "-tag:v", "hvc1", "-preanalysis", "0", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "mp4-h265-10bit-gpu",
    name: "MP4 — H.265 10-bit HDR (GPU/CPU)",
    shortName: "MP4 H.265 10-bit",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "hevc",
    is10BitTarget: true,
    description: "True 10-bit HEVC (Main10) for HDR sources & gradients.",
    swArgs: ["-c:v", "libx265", "-preset", "fast", "-crf", "25", "-pix_fmt", "yuv420p10le", "-profile:v", "main10", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "hevc_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", "25", "-b:v", "0", "-pix_fmt", "p010le", "-profile:v", "main10", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", "25", "-pix_fmt", "p010le", "-profile:v", "main10", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "hevc_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "23", "-qp_p", "25", "-pix_fmt", "p010le", "-profile:v", "main10", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "mp4-av1",
    name: "MP4 — AV1 + Opus (Next-Gen, Auto GPU)",
    shortName: "MP4 AV1",
    ext: "mp4",
    category: "MP4 & Universal",
    codecFamily: "av1",
    description: "AV1 ultra-efficient compression. Uses GPU AV1 when supported.",
    swArgs: ["-c:v", "libsvtav1", "-preset", "6", "-crf", "34", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "av1_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "32", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-movflags", "+faststart"],
      qsv: ["-c:v", "av1_qsv", "-preset", "medium", "-global_quality", "32", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-movflags", "+faststart"],
      amf: ["-c:v", "av1_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "30", "-qp_p", "32", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-movflags", "+faststart"],
    },
  },
  {
    id: "fast-trim",
    name: "Fast Trim / Audio Swap (Keep Source Format)",
    shortName: "Fast Trim (Copy)",
    ext: "auto",
    category: "Remux",
    description: "Instant stream-copy cut keeping original container & video quality.",
    swArgs: ["-c", "copy"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "mkv-remux",
    name: "MKV — Remux (Instant Stream Copy)",
    shortName: "MKV Remux",
    ext: "mkv",
    category: "Remux",
    description: "Instant — changes container with zero quality loss.",
    swArgs: ["-c", "copy"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "mp4-remux",
    name: "MP4 — Remux (Instant Stream Copy)",
    shortName: "MP4 Remux",
    ext: "mp4",
    category: "Remux",
    description: "Instant — repackages streams into MP4 without re-encoding.",
    swArgs: ["-c", "copy", "-movflags", "+faststart"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "mov-h264",
    name: "MOV — H.264 + AAC (QuickTime)",
    shortName: "MOV H.264",
    ext: "mov",
    category: "Apple & Pro",
    codecFamily: "h264",
    description: "QuickTime container. Premiere & Final Cut friendly.",
    swArgs: ["-c:v", "libx264", "-preset", "faster", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "mov-prores",
    name: "MOV — Apple ProRes 422 HQ (Editing)",
    shortName: "ProRes 422 HQ",
    ext: "mov",
    category: "Apple & Pro",
    is10BitTarget: true,
    description: "Intra-frame editing intermediate. Very fast scrubbing, large files.",
    swArgs: ["-c:v", "prores_ks", "-profile:v", "3", "-vendor", "apl0", "-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16le", "-ar", "48000"],
    hwArgs: {},
    ignoreBitrateSlider: true,
  },
  {
    id: "m4v",
    name: "M4V — iTunes / Apple TV",
    shortName: "M4V",
    ext: "m4v",
    category: "Apple & Pro",
    codecFamily: "h264",
    description: "Apple TV & legacy iOS-compatible MP4 variant.",
    swArgs: ["-c:v", "libx264", "-preset", "faster", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      qsv: ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
      amf: ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
  },
  {
    id: "webm-vp9",
    name: "WebM — VP9 + Opus (10-bit, Best Quality)",
    shortName: "WebM VP9",
    ext: "webm",
    category: "Web & Streaming",
    is10BitTarget: true,
    description: "Best-quality web VP9 10-bit with Opus audio.",
    swArgs: ["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-pix_fmt", "yuv420p10le", "-cpu-used", "2", "-row-mt", "1", "-threads", "0", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
    hwArgs: {},
  },
  {
    id: "webm-vp9-8bit",
    name: "WebM — VP9 + Opus (8-bit, Faster)",
    shortName: "WebM VP9 8-bit",
    ext: "webm",
    category: "Web & Streaming",
    description: "8-bit WebM. Significantly faster than 10-bit.",
    swArgs: ["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-pix_fmt", "yuv420p", "-cpu-used", "4", "-row-mt", "1", "-threads", "0", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
    hwArgs: {},
  },
  {
    id: "webm-av1",
    name: "WebM — AV1 + Opus (Royalty-Free)",
    shortName: "WebM AV1",
    ext: "webm",
    category: "Web & Streaming",
    codecFamily: "av1",
    description: "Modern AV1 inside WebM container.",
    swArgs: ["-c:v", "libsvtav1", "-preset", "6", "-crf", "35", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
    hwArgs: {
      nvenc: ["-c:v", "av1_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "32", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
      qsv: ["-c:v", "av1_qsv", "-preset", "medium", "-global_quality", "32", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
      amf: ["-c:v", "av1_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "30", "-qp_p", "32", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
    },
  },
  {
    id: "flv",
    name: "FLV — H.264 + AAC (Legacy Web)",
    shortName: "FLV",
    ext: "flv",
    category: "Web & Streaming",
    codecFamily: "h264",
    description: "Legacy Flash Video stream container.",
    swArgs: ["-c:v", "libx264", "-preset", "faster", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ar", "44100"],
    hwArgs: {},
  },
  {
    id: "ts",
    name: "TS — MPEG Transport Stream",
    shortName: "TS",
    ext: "ts",
    category: "Web & Streaming",
    codecFamily: "h264",
    description: "Broadcast / IPTV transport stream.",
    swArgs: ["-c:v", "libx264", "-preset", "faster", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-bsf:v", "h264_mp4toannexb"],
    hwArgs: {
      nvenc: ["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-bsf:v", "h264_mp4toannexb"],
      qsv: ["-c:v", "h264_qsv", "-preset", "fast", "-global_quality", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-bsf:v", "h264_mp4toannexb"],
      amf: ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-preanalysis", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-bsf:v", "h264_mp4toannexb"],
    },
  },
  {
    id: "wmv",
    name: "WMV — Windows Media Video",
    shortName: "WMV",
    ext: "wmv",
    category: "Legacy Formats",
    description: "Windows Media Video legacy format.",
    swArgs: ["-c:v", "wmv2", "-c:a", "wmav2", "-b:a", "192k"],
    hwArgs: {},
  },
  {
    id: "avi",
    name: "AVI — MPEG-4 + MP3",
    shortName: "AVI",
    ext: "avi",
    category: "Legacy Formats",
    description: "Legacy XVID AVI for older hardware players.",
    swArgs: ["-c:v", "mpeg4", "-vtag", "XVID", "-c:a", "libmp3lame", "-b:a", "192k"],
    hwArgs: {},
  },
  {
    id: "3gp",
    name: "3GP — Mobile (H.263 + AAC)",
    shortName: "3GP",
    ext: "3gp",
    category: "Legacy Formats",
    description: "Ultra-compact legacy mobile video.",
    swArgs: ["-c:v", "h263", "-b:v", "300k", "-s", "352x288", "-r", "15", "-c:a", "aac", "-b:a", "64k", "-ar", "8000", "-ac", "1"],
    hwArgs: {},
    hasCustomScale: true,
    ignoreResolution: true,
  },
  {
    id: "mp3-audio",
    name: "MP3 — Audio Only (320k)",
    shortName: "MP3 320k",
    ext: "mp3",
    category: "Audio Only",
    description: "High-bitrate 320 kbps MP3 audio.",
    swArgs: ["-vn", "-c:a", "libmp3lame", "-b:a", "320k"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "m4a-aac",
    name: "M4A — AAC Audio (256k)",
    shortName: "M4A AAC",
    ext: "m4a",
    category: "Audio Only",
    description: "256 kbps AAC audio in MP4 container.",
    swArgs: ["-vn", "-c:a", "aac", "-b:a", "256k"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "flac-audio",
    name: "FLAC — Lossless Audio",
    shortName: "FLAC",
    ext: "flac",
    category: "Audio Only",
    description: "Bit-exact lossless archive audio.",
    swArgs: ["-vn", "-c:a", "flac", "-compression_level", "8"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "wav-audio",
    name: "WAV — Uncompressed PCM",
    shortName: "WAV",
    ext: "wav",
    category: "Audio Only",
    description: "Uncompressed 48 kHz 16-bit PCM.",
    swArgs: ["-vn", "-c:a", "pcm_s16le", "-ar", "48000"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "ogg-vorbis",
    name: "OGG — Vorbis Audio",
    shortName: "OGG",
    ext: "ogg",
    category: "Audio Only",
    description: "Open Vorbis audio for web & games.",
    swArgs: ["-vn", "-c:a", "libvorbis", "-q:a", "6"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    ignoreResolution: true,
  },
  {
    id: "gif",
    name: "GIF — Palette Animated GIF",
    shortName: "GIF",
    ext: "gif",
    category: "Image",
    description: "High-quality 15 fps palettegen GIF.",
    swArgs: ["-vf", "fps=15,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", "-loop", "0"],
    hwArgs: {},
    ignoreBitrateSlider: true,
    hasCustomScale: true,
  },
];

function getPreset(id: string): Preset {
  return PRESETS.find((p) => p.id === id) || PRESETS[0];
}

function resolvePresetExt(preset: Preset, inputPath: string): string {
  if (preset.ext === "auto") return extOf(inputPath) || "mp4";
  return preset.ext;
}

function groupPresets(): { category: string; presets: Preset[] }[] {
  const order = ["MP4 & Universal", "Remux", "Apple & Pro", "Web & Streaming", "Legacy Formats", "Audio Only", "Image"];
  const map = new Map<string, Preset[]>();
  for (const p of PRESETS) {
    if (!map.has(p.category)) map.set(p.category, []);
    map.get(p.category)!.push(p);
  }
  return order.filter((c) => map.has(c)).map((c) => ({ category: c, presets: map.get(c)! }));
}

function isEncoderMatchForPreset(encoderName: string, preset: Preset): boolean {
  if (!preset.codecFamily) return true;
  if (preset.codecFamily === "h264") return encoderName.startsWith("h264_");
  if (preset.codecFamily === "hevc") return encoderName.startsWith("hevc_");
  if (preset.codecFamily === "av1") return encoderName.startsWith("av1_");
  return false;
}

function audioCodecArgsForExt(ext: string): string[] {
  switch (ext) {
    case "webm":
      return ["-c:a", "libopus", "-b:a", "128k"];
    case "mp3":
      return ["-c:a", "libmp3lame", "-b:a", "320k"];
    case "avi":
      return ["-c:a", "libmp3lame", "-b:a", "192k"];
    case "ogg":
      return ["-c:a", "libvorbis", "-q:a", "6"];
    case "flac":
      return ["-c:a", "flac", "-compression_level", "8"];
    case "wav":
      return ["-c:a", "pcm_s16le", "-ar", "48000"];
    case "wmv":
      return ["-c:a", "wmav2", "-b:a", "192k"];
    default:
      return ["-c:a", "aac", "-b:a", "192k"];
  }
}

/* ==================== ARG RESOLUTION ==================== */
interface ResolveInput {
  preset: Preset;
  inputPath: string;
  accel: "auto" | "cpu" | "gpu";
  availableEncoders: HwEncoder[];
  bitratePercent: number;
  sourceBitrate: number;
  targetResolution: string;
  cropMode: CropMode;
  pixelFormat: string;
  hasVideo: boolean;
  hasAudio: boolean;
  duration: number;
  trimStart: string;
  trimEnd: string;
  audioMode: AudioMode;
  customAudioPath: string;
  loopCustomAudio: boolean;
  originalAudioGain: number;
  customAudioGain: number;
}

function stripFlagsWithValues(arr: string[], flags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (flags.has(arr[i])) {
      i++;
      continue;
    }
    out.push(arr[i]);
  }
  return out;
}

function buildConvertArgs(input: ResolveInput): {
  inputArgs: string[];
  audioPath: string | null;
  audioArgs: string[];
  outputArgs: string[];
  effectiveDuration: number;
} {
  const {
    preset, inputPath, accel, availableEncoders,
    bitratePercent, sourceBitrate,
    targetResolution, cropMode, pixelFormat,
    hasVideo, hasAudio, duration,
    trimStart, trimEnd, audioMode,
    customAudioPath, loopCustomAudio,
    originalAudioGain, customAudioGain,
  } = input;

  const is10BitSrc = is10BitPixelFormat(pixelFormat);
  let args: string[];

  const forceCpuFor10BitH264 = is10BitSrc && preset.codecFamily === "h264";
  if (accel === "cpu" || (accel === "auto" && forceCpuFor10BitH264)) {
    args = [...preset.swArgs];
  } else {
    let picked: string[] | null = null;
    for (const v of ["nvenc", "qsv", "amf"]) {
      const hasCodec = availableEncoders.some(
        (e) => e.vendor === v && isEncoderMatchForPreset(e.encoder, preset)
      );
      if (hasCodec && preset.hwArgs[v]) {
        picked = [...preset.hwArgs[v]];
        break;
      }
    }
    args = picked ?? [...preset.swArgs];
  }

  /* Bitrate slider overrides */
  const bitrateActive = !preset.ignoreBitrateSlider && bitratePercent !== 50;
  if (bitrateActive) {
    const targetBps = computeTargetBitrate(sourceBitrate, bitratePercent);
    args = stripFlagsWithValues(args, new Set(["-crf", "-global_quality", "-cq", "-qp_i", "-qp_p", "-qp_b", "-rc", "-b:v"]));
    const maxBps = Math.min(targetBps * 2, ABSOLUTE_CEILING_BPS);
    const bufBps = Math.max(targetBps * 2, 4_000_000);
    args.push("-b:v", String(targetBps), "-maxrate", String(maxBps), "-bufsize", String(bufBps));
  }

  /* Resolution & social aspect filters */
  const ignoreRes = preset.ignoreResolution || preset.hasCustomScale;
  if (!ignoreRes && targetResolution !== "original" && hasVideo) {
    const res = getResolutionOption(targetResolution);
    args = stripFlagsWithValues(args, new Set(["-vf", "-s"]));
    const filter = ASPECT_CHANGING_PRESETS.has(targetResolution)
      ? cropMode === "crop"
        ? `scale=${res.width}:${res.height}:force_original_aspect_ratio=increase,crop=${res.width}:${res.height},setsar=1`
        : `scale=${res.width}:${res.height}:force_original_aspect_ratio=decrease,pad=${res.width}:${res.height}:(ow-iw)/2:(oh-ih)/2,setsar=1`
      : `scale=${res.width}:${res.height}:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
    args.push("-vf", filter);
  }

  /* Resolve Audio Mode: keep | remove | replace | mix */
  const resolvedExt = resolvePresetExt(preset, inputPath);
  let audioPath: string | null = null;
  const audioArgs: string[] = [];

  if (audioMode === "remove" && preset.category !== "Audio Only") {
    args = stripFlagsWithValues(args, new Set(["-c:a", "-b:a", "-ar", "-ac", "-q:a"]));
    if (args.includes("-c") && args[args.indexOf("-c") + 1] === "copy") {
      args = stripFlagsWithValues(args, new Set(["-c"]));
      args.unshift("-c:v", "copy");
    }
    args.push("-an");
  } else if ((audioMode === "replace" || audioMode === "mix") && customAudioPath && preset.ext !== "gif") {
    audioPath = customAudioPath;
    if (loopCustomAudio) audioArgs.push("-stream_loop", "-1");

    const isStreamCopy = args.includes("-c") && args[args.indexOf("-c") + 1] === "copy";
    if (isStreamCopy) {
      args = stripFlagsWithValues(args, new Set(["-c"]));
      if (hasVideo && preset.category !== "Audio Only") {
        args.unshift("-c:v", "copy");
      }
      args.push(...audioCodecArgsForExt(resolvedExt));
    } else {
      const caIdx = args.indexOf("-c:a");
      if (caIdx >= 0 && args[caIdx + 1] === "copy") {
        args = stripFlagsWithValues(args, new Set(["-c:a", "-b:a", "-ar", "-ac", "-q:a"]));
        args.push(...audioCodecArgsForExt(resolvedExt));
      }
    }

    if (audioMode === "mix" && hasAudio) {
      const g0 = Math.max(0, Math.min(2, originalAudioGain)).toFixed(2);
      const g1 = Math.max(0, Math.min(2, customAudioGain)).toFixed(2);
      args.push(
        "-filter_complex",
        `[0:a]volume=${g0}[a0];[1:a]volume=${g1}[a1];[a0][a1]amix=inputs=2:duration=first:dropout_transition=2[aout]`
      );
      if (hasVideo && preset.category !== "Audio Only") {
        args.push("-map", "0:v:0", "-map", "[aout]");
      } else {
        args.push("-map", "[aout]");
      }
    } else {
      if (hasVideo && preset.category !== "Audio Only") {
        args.push("-map", "0:v:0", "-map", "1:a:0", "-shortest");
      } else {
        args.push("-map", "1:a:0", "-shortest");
      }
    }
  }

  /* Fast input-seek trimming */
  const inputArgs: string[] = [];
  const startSec = parseTimeSeconds(trimStart);
  const endSec = parseTimeSeconds(trimEnd);
  let effectiveDuration = duration;

  if (startSec !== null && startSec > 0) {
    inputArgs.push("-ss", startSec.toFixed(3));
  }
  const actualStart = startSec ?? 0;
  if (endSec !== null && endSec > actualStart) {
    const segLen = endSec - actualStart;
    args.unshift("-t", segLen.toFixed(3));
    effectiveDuration = segLen;
  } else if (startSec !== null && startSec > 0 && duration > startSec) {
    effectiveDuration = duration - startSec;
  }

  return { inputArgs, audioPath, audioArgs, outputArgs: args, effectiveDuration };
}

/* ==================== OUTPUT PATH ==================== */
function computeOutputPath(inputPath: string, outputDir: string, ext: string, takenPaths: string[]): string {
  const base = stripExt(basename(inputPath));
  const dir = outputDir || dirname(inputPath);
  const sep = dir.includes("/") && !dir.includes("\\") ? "/" : "\\";
  let candidate = `${dir}${sep}${base}.${ext}`;
  if (pathsEqual(candidate, inputPath)) candidate = `${dir}${sep}${base} (VidFlux).${ext}`;
  let n = 2;
  while (takenPaths.some((p) => pathsEqual(p, candidate))) {
    candidate = `${dir}${sep}${base} (${n}).${ext}`;
    n++;
  }
  return candidate;
}

function formatFfmpegShort(ver: string): string {
  if (!ver) return "9.1";
  const first = ver.split("-")[0].trim();
  if (/^N$/i.test(first) || /^N-\d+/i.test(ver)) return "9.1";
  return first || "9.1";
}

/* ==================== BRAND LOGO ==================== */
function VidFluxLogo({ size = 42, uid = "vf" }: { size?: number; uid?: string }) {
  const bgId = `vidflux-bg-${uid}`;
  const playId = `vidflux-play-${uid}`;
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#222436" />
          <stop offset="1" stopColor="#14151D" />
        </linearGradient>
        <linearGradient id={playId} x1="18" y1="17" x2="31" y2="31" gradientUnits="userSpaceOnUse">
          <stop stopColor="#7565FF" />
          <stop offset="1" stopColor="#00D9E8" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="46" height="46" rx="11.5" fill={`url(#${bgId})`} stroke="#00D9E8" strokeOpacity="0.34" strokeWidth="1" />
      <rect x="10" y="13" width="28" height="22" rx="5" fill="#F4F5F8" />
      <path d="M20.5 18.8L30 24L20.5 29.2V18.8Z" fill={`url(#${playId})`} />
    </svg>
  );
}

/* ==================== CUSTOM TITLE BAR ==================== */
function TitleBar() {
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let mounted = true;
    const setup = async () => {
      const win = getCurrentWindow();
      const check = async () => {
        try {
          const maximized = await win.isMaximized();
          if (mounted) setIsMaximized(maximized);
        } catch (e) {
          console.warn("isMaximized failed:", e);
        }
      };
      await check();
      unlisten = await win.onResized(() => { check(); });
    };
    setup();
    return () => {
      mounted = false;
      if (unlisten) unlisten();
    };
  }, []);

  const handleMinimize = async () => { await getCurrentWindow().minimize(); };
  const handleToggleMaximize = async () => { await getCurrentWindow().toggleMaximize(); };
  const handleClose = async () => {
    try { await getCurrentWindow().close(); }
    catch { await getCurrentWindow().destroy(); }
  };

  return (
    <div className="titlebar">
      <div className="titlebar-drag" data-tauri-drag-region>
        <VidFluxLogo size={20} uid="titlebar" />
        <span className="titlebar-title">Vid<span className="brand-name-accent">Flux</span></span>
        <span className="titlebar-ver">v{APP_VERSION}</span>
      </div>
      <div className="titlebar-controls">
        <button className="titlebar-btn minimize" onClick={handleMinimize} aria-label="Minimize" title="Minimize">
          <span className="ms">remove</span>
        </button>
        <button
          className="titlebar-btn maximize"
          onClick={handleToggleMaximize}
          aria-label={isMaximized ? "Restore" : "Maximize"}
          title={isMaximized ? "Restore" : "Maximize"}
        >
          <span className="ms">{isMaximized ? "filter_none" : "crop_square"}</span>
        </button>
        <button className="titlebar-btn close" onClick={handleClose} aria-label="Close" title="Close">
          <span className="ms">close</span>
        </button>
      </div>
    </div>
  );
}

/* ==================== TOP BAR ==================== */
type ThemeMode = "light" | "dark" | "auto";
interface TopBarProps {
  ffmpegVer: string;
  themeMode: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  onOpenFiles: () => void;
  onQuit: () => void;
  onAbout: () => void;
  onStartAll: () => void;
  onStopAll: () => void;
  onClearCompleted: () => void;
  onClearAll: () => void;
  onResetSettings: () => void;
}
function TopBar({
  ffmpegVer, themeMode, onChangeTheme, onOpenFiles, onQuit, onAbout,
  onStartAll, onStopAll, onClearCompleted, onClearAll, onResetSettings,
}: TopBarProps) {
  const [activeMenu, setActiveMenu] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handle = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setActiveMenu(null);
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  const toggle = (m: string) => setActiveMenu(activeMenu === m ? null : m);
  const hover = (m: string) => { if (activeMenu) setActiveMenu(m); };
  const close = () => setActiveMenu(null);

  return (
    <div className="top-bar">
      <div className="menu-bar" ref={menuRef}>
        <div className={`menu-item ${activeMenu === "file" ? "active" : ""}`} onClick={() => toggle("file")} onMouseEnter={() => hover("file")}>
          File
          {activeMenu === "file" && (
            <div className="menu-dropdown" onClick={(e) => e.stopPropagation()}>
              <div className="dropdown-item" onClick={() => { close(); onOpenFiles(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>folder_open</span> Add Files…
              </div>
              <div className="dropdown-divider" />
              <div className="dropdown-item" onClick={() => { close(); onResetSettings(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>restart_alt</span> Reset Settings…
              </div>
              <div className="dropdown-divider" />
              <div className="dropdown-item danger" onClick={() => { close(); onQuit(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>exit_to_app</span> Quit VidFlux
              </div>
            </div>
          )}
        </div>
        <div className={`menu-item ${activeMenu === "queue" ? "active" : ""}`} onClick={() => toggle("queue")} onMouseEnter={() => hover("queue")}>
          Queue
          {activeMenu === "queue" && (
            <div className="menu-dropdown" onClick={(e) => e.stopPropagation()}>
              <div className="dropdown-item" onClick={() => { close(); onStartAll(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>play_arrow</span> Convert All
              </div>
              <div className="dropdown-item" onClick={() => { close(); onStopAll(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>stop</span> Stop All
              </div>
              <div className="dropdown-divider" />
              <div className="dropdown-item" onClick={() => { close(); onClearCompleted(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>cleaning_services</span> Clear Finished
              </div>
              <div className="dropdown-item danger" onClick={() => { close(); onClearAll(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>delete</span> Clear All
              </div>
            </div>
          )}
        </div>
        <div className={`menu-item ${activeMenu === "help" ? "active" : ""}`} onClick={() => toggle("help")} onMouseEnter={() => hover("help")}>
          Help
          {activeMenu === "help" && (
            <div className="menu-dropdown" onClick={(e) => e.stopPropagation()}>
              <div className="dropdown-item" onClick={() => { close(); onAbout(); }}>
                <span className="ms" style={{ fontSize: "16px" }}>info</span> About VidFlux
              </div>
              <div
                className="dropdown-item"
                onClick={() => {
                  close();
                  openUrl("https://airsilo.space").catch((e) => console.error("Failed to open AirSilo website:", e));
                }}
              >
                <span className="ms" style={{ fontSize: "16px" }}>language</span> AirSilo Website
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="top-bar-right">
        {ffmpegVer && (
          <div className="ffmpeg-pill" title={`Bundled FFmpeg ${ffmpegVer}`}>
            FFmpeg {formatFfmpegShort(ffmpegVer)}
          </div>
        )}
        <div className="privacy-badge">
          <span className="ms ms-fill" style={{ fontSize: "14px" }}>verified_user</span>
          100% offline · Zero uploads
        </div>
        <div className="theme-switch" role="group" aria-label="Color theme">
          <button
            type="button"
            className={`theme-btn ${themeMode === "light" ? "active" : ""}`}
            onClick={() => onChangeTheme("light")}
            title="Light mode"
            aria-label="Light mode"
            aria-pressed={themeMode === "light"}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="square">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
            </svg>
          </button>
          <button
            type="button"
            className={`theme-btn ${themeMode === "dark" ? "active" : ""}`}
            onClick={() => onChangeTheme("dark")}
            title="Dark mode"
            aria-label="Dark mode"
            aria-pressed={themeMode === "dark"}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinejoin="miter">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          </button>
          <button
            type="button"
            className={`theme-btn ${themeMode === "auto" ? "active" : ""}`}
            onClick={() => onChangeTheme("auto")}
            title="Auto (system theme)"
            aria-label="Auto (system theme)"
            aria-pressed={themeMode === "auto"}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="square">
              <rect x="2" y="3" width="20" height="14" />
              <path d="M8 21h8M12 17v4" />
            </svg>
          </button>
        </div>
        <button
          className="btn btn-outlined"
          style={{ padding: "5px 9px", minHeight: "34px" }}
          aria-label="About VidFlux"
          onClick={onAbout}
          title="About VidFlux"
        >
          <span className="ms" style={{ fontSize: "17px" }}>info</span>
        </button>
      </div>
    </div>
  );
}

/* ==================== QUICK TRIM, PLAYER & AUDIO STUDIO MODAL ==================== */
interface QuickStudioProps {
  job: QueueJob;
  onUpdate: (patch: Partial<QueueJob>) => void;
  onChangePreset: (presetId: string) => void;
  onExportNow: () => void;
  onCancelRun: () => void;
  onReveal: (path: string) => void;
  onClose: () => void;
}
function QuickStudioModal({
  job, onUpdate, onChangePreset, onExportNow, onCancelRun, onReveal, onClose,
}: QuickStudioProps) {
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const customAudioRef = useRef<HTMLAudioElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [mediaDur, setMediaDur] = useState(job.duration || 0);
  const [rate, setRate] = useState(1);
  const [playError, setPlayError] = useState(false);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [playSelOnly, setPlaySelOnly] = useState(false);
  const [dragTarget, setDragTarget] = useState<"start" | "end" | "scrub" | null>(null);

  const playablePath = job.previewProxyPath || job.inputPath;
  const mediaSrc = useMemo(() => convertFileSrc(playablePath), [playablePath]);
  const customAudioSrc = useMemo(
    () => (job.customAudioPath ? convertFileSrc(job.customAudioPath) : ""),
    [job.customAudioPath]
  );

  const totalDur = mediaDur > 0 ? mediaDur : job.duration || 0;
  const startSec = parseTimeSeconds(job.trimStart) ?? 0;
  const parsedEnd = parseTimeSeconds(job.trimEnd);
  const endSec = parsedEnd !== null && parsedEnd > startSec ? Math.min(parsedEnd, totalDur || parsedEnd) : totalDur;

  useEffect(() => {
    invoke("allow_asset_file", { path: playablePath }).catch(() => {});
    if (job.customAudioPath) invoke("allow_asset_file", { path: job.customAudioPath }).catch(() => {});
  }, [playablePath, job.customAudioPath]);

  /* Close on Escape unless exporting */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  /* Sync video mute & secondary audio gain with Audio Mode */
  useEffect(() => {
    const m = mediaRef.current;
    const ca = customAudioRef.current;
    if (m) {
      if (job.audioMode === "remove" || (job.audioMode === "replace" && !!job.customAudioPath)) {
        m.muted = true;
      } else {
        m.muted = false;
        m.volume = job.audioMode === "mix" ? Math.min(1, Math.max(0, job.originalAudioGain)) : 1;
      }
      m.playbackRate = rate;
    }
    if (ca) {
      ca.volume = Math.min(1, Math.max(0, job.customAudioGain));
      ca.playbackRate = rate;
    }
  }, [job.audioMode, job.customAudioPath, job.originalAudioGain, job.customAudioGain, rate]);

  function syncCustomAudioTo(t: number, shouldPlay: boolean) {
    const ca = customAudioRef.current;
    if (!ca || !customAudioSrc || (job.audioMode !== "replace" && job.audioMode !== "mix")) {
      if (ca) ca.pause();
      return;
    }
    const caDur = ca.duration;
    if (isFinite(caDur) && caDur > 0) {
      if (job.loopCustomAudio) {
        ca.currentTime = t % caDur;
      } else if (t < caDur) {
        ca.currentTime = t;
      } else {
        ca.pause();
        return;
      }
    } else {
      ca.currentTime = t;
    }
    if (shouldPlay) {
      ca.play().catch(() => {});
    } else {
      ca.pause();
    }
  }

  function seekTo(sec: number) {
    const clamped = Math.max(0, Math.min(totalDur || sec, sec));
    setCurrentTime(clamped);
    if (mediaRef.current) mediaRef.current.currentTime = clamped;
    syncCustomAudioTo(clamped, isPlaying);
  }

  function togglePlay(selectionMode = false) {
    const m = mediaRef.current;
    if (!m) return;
    if (isPlaying && !selectionMode) {
      m.pause();
      if (customAudioRef.current) customAudioRef.current.pause();
      setIsPlaying(false);
      setPlaySelOnly(false);
      return;
    }
    if (selectionMode) {
      setPlaySelOnly(true);
      m.currentTime = startSec;
      setCurrentTime(startSec);
      syncCustomAudioTo(startSec, true);
    } else {
      setPlaySelOnly(false);
      syncCustomAudioTo(m.currentTime, true);
    }
    m.play()
      .then(() => setIsPlaying(true))
      .catch(() => setIsPlaying(false));
  }

  /* Timeline pointer dragging */
  useEffect(() => {
    if (!dragTarget || totalDur <= 0) return;
    const onMove = (e: MouseEvent) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const sec = ratio * totalDur;
      if (dragTarget === "scrub") {
        seekTo(sec);
      } else if (dragTarget === "start") {
        const capped = Math.min(sec, Math.max(0, endSec - 0.2));
        onUpdate({ trimStart: formatEditableTime(capped) });
        seekTo(capped);
      } else if (dragTarget === "end") {
        const floored = Math.max(sec, Math.min(totalDur, startSec + 0.2));
        onUpdate({ trimEnd: floored >= totalDur - 0.05 ? "" : formatEditableTime(floored) });
        seekTo(floored);
      }
    };
    const onUp = () => setDragTarget(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragTarget, totalDur, startSec, endSec]);

  async function handlePickAudioTrack() {
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Audio Files", extensions: AUDIO_EXTENSIONS }, { name: "All Files", extensions: ["*"] }],
      });
      if (!selected || typeof selected !== "string") return;
      await invoke("allow_asset_file", { path: selected }).catch(() => {});
      onUpdate({
        customAudioPath: selected,
        customAudioName: basename(selected),
        audioMode: job.audioMode === "keep" || job.audioMode === "remove" ? "replace" : job.audioMode,
      });
    } catch (e) {
      console.warn("Audio pick failed:", e);
    }
  }

  async function handleBuildPreviewProxy() {
    setProxyBusy(true);
    setPlayError(false);
    try {
      const proxyPath = await invoke<string>("generate_preview_proxy", {
        inputPath: job.inputPath,
        jobId: job.id,
        hasVideo: job.hasVideo,
      });
      onUpdate({ previewProxyPath: proxyPath });
    } catch (e) {
      console.error("Preview proxy failed:", e);
      setPlayError(true);
    } finally {
      setProxyBusy(false);
    }
  }

  const leftPct = totalDur > 0 ? Math.min(100, Math.max(0, (startSec / totalDur) * 100)) : 0;
  const rightPct = totalDur > 0 ? Math.min(100, Math.max(leftPct, (endSec / totalDur) * 100)) : 100;
  const playPct = totalDur > 0 ? Math.min(100, Math.max(0, (currentTime / totalDur) * 100)) : 0;
  const preset = getPreset(job.presetId);
  const isLocked = job.status === "running";

  return (
    <div className="studio-scrim" onClick={onClose}>
      <div className="studio-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Quick Trim and Audio Studio">
        <div className="studio-head">
          <div className="studio-title-wrap">
            <span className="ms" style={{ color: "var(--primary)", fontSize: "22px" }}>content_cut</span>
            <h2>{job.inputBasename}</h2>
            {job.resolution && <span className="chip-tag">{job.resolution}</span>}
          </div>
          <button className="video-action-btn" onClick={onClose} title="Close studio" aria-label="Close studio">
            <span className="ms">close</span>
          </button>
        </div>

        <div className="studio-body">
          {/* Media Preview Stage */}
          <div className="studio-player-wrap">
            {playError ? (
              <div className="studio-fallback">
                <span className="ms" style={{ fontSize: "40px", color: "var(--amber)" }}>movie_filter</span>
                <div style={{ fontWeight: 600, color: "var(--on-surface)" }}>
                  WebView2 cannot decode this source codec natively ({job.videoCodec || extOf(job.inputBasename).toUpperCase()}).
                </div>
                <p style={{ fontSize: "0.82rem", maxWidth: "460px" }}>
                  You can still enter exact timestamps &amp; export directly, or build a fast temporary playable preview using bundled FFmpeg.
                </p>
                <button className="btn btn-filled" onClick={handleBuildPreviewProxy} disabled={proxyBusy}>
                  <span className="ms">{proxyBusy ? "hourglass_top" : "play_circle"}</span>
                  {proxyBusy ? "Building Preview…" : "Generate Playable Preview"}
                </button>
              </div>
            ) : job.hasVideo ? (
              <video
                ref={mediaRef}
                key={mediaSrc}
                src={mediaSrc}
                className="studio-video"
                onClick={() => togglePlay(false)}
                onLoadedMetadata={(e) => {
                  const d = e.currentTarget.duration;
                  if (isFinite(d) && d > 0) setMediaDur(d);
                }}
                onTimeUpdate={(e) => {
                  const t = e.currentTarget.currentTime;
                  setCurrentTime(t);
                  if (playSelOnly && t >= endSec) {
                    e.currentTarget.pause();
                    if (customAudioRef.current) customAudioRef.current.pause();
                    setIsPlaying(false);
                    setPlaySelOnly(false);
                  }
                }}
                onEnded={() => {
                  setIsPlaying(false);
                  if (customAudioRef.current) customAudioRef.current.pause();
                }}
                onError={() => {
                  setPlayError(true);
                  setIsPlaying(false);
                }}
              />
            ) : (
              <div className="studio-audio-stage">
                <div className={`audio-bars ${isPlaying ? "playing" : ""}`}>
                  {[22, 38, 52, 32, 46, 26, 54, 36, 48, 28, 42, 24].map((h, i) => (
                    <span key={i} className="audio-bar" style={{ height: `${h}px` }} />
                  ))}
                </div>
                <div style={{ fontFamily: "var(--font-mono)", fontSize: "0.82rem", color: "var(--on-surface-variant)" }}>
                  {job.inputBasename}
                </div>
                <audio
                  ref={mediaRef}
                  key={mediaSrc}
                  src={mediaSrc}
                  onLoadedMetadata={(e) => {
                    const d = e.currentTarget.duration;
                    if (isFinite(d) && d > 0) setMediaDur(d);
                  }}
                  onTimeUpdate={(e) => {
                    const t = e.currentTarget.currentTime;
                    setCurrentTime(t);
                    if (playSelOnly && t >= endSec) {
                      e.currentTarget.pause();
                      if (customAudioRef.current) customAudioRef.current.pause();
                      setIsPlaying(false);
                      setPlaySelOnly(false);
                    }
                  }}
                  onEnded={() => {
                    setIsPlaying(false);
                    if (customAudioRef.current) customAudioRef.current.pause();
                  }}
                  onError={() => {
                    setPlayError(true);
                    setIsPlaying(false);
                  }}
                />
              </div>
            )}

            {customAudioSrc && (
              <audio ref={customAudioRef} key={customAudioSrc} src={customAudioSrc} loop={job.loopCustomAudio} />
            )}
          </div>

          {/* Interactive Timeline & Transport */}
          <div className="timeline-box">
            <div
              ref={trackRef}
              className="timeline-track"
              onMouseDown={(e) => {
                if (totalDur <= 0) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                seekTo(ratio * totalDur);
                setDragTarget("scrub");
              }}
              title="Click or drag handles to scrub & trim"
            >
              <div className="timeline-range" style={{ left: `${leftPct}%`, width: `${Math.max(0, rightPct - leftPct)}%` }} />
              <div className="timeline-playhead" style={{ left: `${playPct}%` }} />
              {totalDur > 0 && (
                <>
                  <div
                    className="timeline-handle start"
                    style={{ left: `${leftPct}%` }}
                    title="Drag trim start"
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setDragTarget("start");
                    }}
                  />
                  <div
                    className="timeline-handle end"
                    style={{ left: `${rightPct}%` }}
                    title="Drag trim end"
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setDragTarget("end");
                    }}
                  />
                </>
              )}
            </div>

            <div className="studio-transport">
              <div className="transport-left">
                <button className="btn btn-filled" style={{ padding: "7px 16px", minHeight: "36px" }} onClick={() => togglePlay(false)} disabled={playError}>
                  <span className="ms" style={{ fontSize: "19px" }}>{isPlaying ? "pause" : "play_arrow"}</span>
                  {isPlaying ? "Pause" : "Play"}
                </button>
                <button className="btn btn-outlined" style={{ padding: "7px 14px", minHeight: "36px", fontSize: "0.8rem" }} onClick={() => togglePlay(true)} disabled={playError}>
                  <span className="ms" style={{ fontSize: "17px" }}>playlist_play</span>
                  Play Cut
                </button>
                <span className="time-readout">
                  {formatPreciseTime(currentTime)} / {formatDuration(totalDur)}
                </span>
              </div>

              <div className="transport-right">
                <button
                  className="btn btn-outlined"
                  style={{ padding: "6px 12px", minHeight: "34px", fontSize: "0.78rem" }}
                  disabled={isLocked}
                  onClick={() => onUpdate({ trimStart: formatEditableTime(currentTime) })}
                  title="Mark current playback position as Trim Start"
                >
                  <span className="ms" style={{ fontSize: "16px", color: "var(--primary)" }}>first_page</span>
                  Set In
                </button>
                <button
                  className="btn btn-outlined"
                  style={{ padding: "6px 12px", minHeight: "34px", fontSize: "0.78rem" }}
                  disabled={isLocked}
                  onClick={() => onUpdate({ trimEnd: formatEditableTime(currentTime) })}
                  title="Mark current playback position as Trim End"
                >
                  <span className="ms" style={{ fontSize: "16px", color: "var(--secondary)" }}>last_page</span>
                  Set Out
                </button>
                <select
                  className="override-select"
                  style={{ width: "auto", padding: "6px 10px" }}
                  value={rate}
                  onChange={(e) => setRate(parseFloat(e.target.value))}
                  aria-label="Playback speed"
                >
                  <option value={0.5}>0.5×</option>
                  <option value={1}>1×</option>
                  <option value={1.5}>1.5×</option>
                  <option value={2}>2×</option>
                </select>
              </div>
            </div>
          </div>

          {/* Trim Timestamps + Add/Remove Audio Controls */}
          <div className="studio-controls-grid">
            <div className="studio-panel">
              <div className="studio-panel-title">
                <span>Trim Range</span>
                {(job.trimStart || job.trimEnd) && (
                  <button
                    type="button"
                    className="crop-btn"
                    style={{ flex: "none", padding: "3px 9px" }}
                    disabled={isLocked}
                    onClick={() => onUpdate({ trimStart: "", trimEnd: "" })}
                  >
                    Clear Cut
                  </button>
                )}
              </div>
              <div className="trim-row">
                <div className="field" style={{ flex: 1 }}>
                  <label className="field-label">Start (In)</label>
                  <input
                    type="text"
                    className="trim-input"
                    placeholder="0:00"
                    disabled={isLocked}
                    value={job.trimStart}
                    onChange={(e) => onUpdate({ trimStart: e.target.value })}
                  />
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label className="field-label">End (Out)</label>
                  <input
                    type="text"
                    className="trim-input"
                    placeholder={totalDur > 0 ? formatDuration(totalDur) : "End"}
                    disabled={isLocked}
                    value={job.trimEnd}
                    onChange={(e) => onUpdate({ trimEnd: e.target.value })}
                  />
                </div>
              </div>
              <div style={{ fontSize: "0.74rem", color: "var(--on-surface-variant)", fontFamily: "var(--font-mono)" }}>
                Clip length: {formatDuration(Math.max(0, endSec - startSec))}
              </div>
            </div>

            <div className="studio-panel">
              <div className="studio-panel-title">
                <span>Audio Track Manager</span>
                <span style={{ color: "var(--primary)", textTransform: "none" }}>
                  {job.audioMode === "remove"
                    ? "Silent (-an)"
                    : job.audioMode === "replace"
                      ? "Replaced"
                      : job.audioMode === "mix"
                        ? "Mixed"
                        : job.hasAudio
                          ? "Original"
                          : "Source Silent"}
                </span>
              </div>

              <div className="audio-mode-tabs">
                {([
                  ["keep", "Keep"],
                  ["remove", "Remove"],
                  ["replace", "Replace"],
                  ["mix", "Mix"],
                ] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={isLocked}
                    className={`crop-btn ${job.audioMode === mode ? "active" : ""}`}
                    onClick={() => onUpdate({ audioMode: mode as AudioMode })}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {(job.audioMode === "replace" || job.audioMode === "mix") && (
                <>
                  {job.customAudioPath ? (
                    <div className="audio-track-pill">
                      <span className="fname" title={job.customAudioPath}>
                        <span className="ms" style={{ fontSize: "15px", verticalAlign: "middle", marginRight: "5px" }}>music_note</span>
                        {job.customAudioName || basename(job.customAudioPath)}
                      </span>
                      <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                        <button type="button" className="crop-btn" style={{ padding: "3px 8px" }} disabled={isLocked} onClick={handlePickAudioTrack}>
                          Change
                        </button>
                        <button
                          type="button"
                          className="crop-btn"
                          style={{ padding: "3px 8px", color: "var(--error)" }}
                          disabled={isLocked}
                          onClick={() => onUpdate({ customAudioPath: "", customAudioName: "", audioMode: "keep" })}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" className="btn btn-outlined" style={{ padding: "8px 14px", minHeight: "36px", justifyContent: "center" }} disabled={isLocked} onClick={handlePickAudioTrack}>
                      <span className="ms" style={{ fontSize: "18px" }}>library_music</span>
                      Add Audio File (MP3, WAV, FLAC, M4A…)
                    </button>
                  )}

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.78rem", color: "var(--on-surface-variant)", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={job.loopCustomAudio}
                        disabled={isLocked}
                        onChange={(e) => onUpdate({ loopCustomAudio: e.target.checked })}
                      />
                      Loop audio if shorter than video
                    </label>
                    {job.audioMode === "mix" && job.hasAudio && (
                      <div style={{ display: "flex", gap: "10px", fontSize: "0.72rem", fontFamily: "var(--font-mono)", color: "var(--on-surface-variant)" }}>
                        <label>
                          Orig {Math.round(job.originalAudioGain * 100)}%
                          <input
                            type="range" min={0} max={2} step={0.05}
                            value={job.originalAudioGain}
                            disabled={isLocked}
                            style={{ width: "68px", marginLeft: "6px", verticalAlign: "middle" }}
                            onChange={(e) => onUpdate({ originalAudioGain: parseFloat(e.target.value) })}
                          />
                        </label>
                        <label>
                          Added {Math.round(job.customAudioGain * 100)}%
                          <input
                            type="range" min={0} max={2} step={0.05}
                            value={job.customAudioGain}
                            disabled={isLocked}
                            style={{ width: "68px", marginLeft: "6px", verticalAlign: "middle" }}
                            onChange={(e) => onUpdate({ customAudioGain: parseFloat(e.target.value) })}
                          />
                        </label>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          {job.status === "running" && (
            <div className="timeline-box">
              <div style={{ display: "flex", justifyContent: "space-between", fontFamily: "var(--font-mono)", fontSize: "0.78rem", color: "var(--primary)" }}>
                <span>Exporting ({preset.shortName})… {job.progress.toFixed(1)}%</span>
                <span>{job.speed && `${job.speed} `}{job.etaSeconds != null ? `· ETA ${formatDuration(job.etaSeconds)}` : ""}</span>
              </div>
              <div className="video-progress-track" style={{ marginTop: 0 }}>
                <div className="video-progress-fill" style={{ width: `${job.progress}%` }} />
              </div>
            </div>
          )}

          {job.status === "done" && (
            <div className="audio-track-pill" style={{ justifyContent: "space-between" }}>
              <span>Export ready: {basename(job.outputPath)}</span>
              <button type="button" className="btn btn-outlined" style={{ padding: "5px 12px", minHeight: "auto", fontSize: "0.78rem" }} onClick={() => onReveal(job.outputPath)}>
                <span className="ms" style={{ fontSize: "16px" }}>folder_open</span>
                Show in Folder
              </button>
            </div>
          )}

          {job.status === "error" && (
            <div className="error-msg" style={{ padding: "10px 14px" }}>
              <strong>Export failed:</strong> {job.error || "Unknown error"}
            </div>
          )}
        </div>

        <div className="studio-footer">
          <div className="field" style={{ flexDirection: "row", alignItems: "center", gap: "10px" }}>
            <label className="field-label" style={{ whiteSpace: "nowrap" }}>Export Format</label>
            <select
              className="video-preset-select"
              value={job.presetId}
              disabled={isLocked}
              onChange={(e) => onChangePreset(e.target.value)}
            >
              {groupPresets().map((group) => (
                <optgroup key={group.category} label={group.category}>
                  {group.presets.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-outlined" onClick={onClose}>
              Done (Save to Queue)
            </button>
            {isLocked ? (
              <button type="button" className="btn btn-outlined" style={{ color: "var(--error)", borderColor: "rgba(253,164,175,0.4)" }} onClick={onCancelRun}>
                <span className="ms">stop</span> Cancel Export
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-filled"
                disabled={(job.audioMode === "replace" || job.audioMode === "mix") && !job.customAudioPath}
                onClick={onExportNow}
              >
                <span className="ms">download_done</span>
                Export Now
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==================== MAIN APP ==================== */
function App() {
  const jobs = useQueueStore((s) => s.jobs);
  const runningJobId = useQueueStore((s) => s.runningJobId);
  const addJobs = useQueueStore((s) => s.addJobs);
  const updateJob = useQueueStore((s) => s.updateJob);
  const removeJob = useQueueStore((s) => s.removeJob);
  const clearCompleted = useQueueStore((s) => s.clearCompleted);
  const clearAll = useQueueStore((s) => s.clearAll);
  const setRunningJobId = useQueueStore((s) => s.setRunningJobId);
  const setStartRequested = useQueueStore((s) => s.setStartRequested);

  const [defaultPresetId, setDefaultPresetId] = usePersistedState<string>("defaultPresetId", PRESETS[0].id);
  const [outputDir, setOutputDir] = usePersistedState<string>("outputDir", "");
  const [error, setError] = useState<string>("");
  const [lastError, setLastError] = useState<string>("");
  const [isAdding, setIsAdding] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [expandedJobId, setExpandedJobId] = usePersistedState<string | null>("expandedJobId", null);
  const [studioJobId, setStudioJobId] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<"all" | "queued" | "done" | "error">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const [hwEncoders, setHwEncoders] = useState<HwEncoder[]>([]);
  const [accelMode, setAccelMode] = usePersistedState<"auto" | "cpu" | "gpu">("accelMode", "auto");
  const [themeMode, setThemeMode] = usePersistedState<ThemeMode>("theme", "dark");
  const [hwProbed, setHwProbed] = useState(false);
  const [ffmpegVer, setFfmpegVer] = useState("");

  useEffect(() => {
    const apply = () => {
      const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      const resolved = themeMode === "auto" ? (sysDark ? "dark" : "light") : themeMode;
      document.documentElement.setAttribute("data-theme", resolved);
      document.documentElement.setAttribute("data-theme-mode", themeMode);
      try { localStorage.setItem("airsilo_theme", themeMode); } catch {}
    };
    apply();
    if (themeMode !== "auto" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeMode]);

  const defaultPresetRef = useRef(defaultPresetId);
  const outputDirRef = useRef(outputDir);
  defaultPresetRef.current = defaultPresetId;
  outputDirRef.current = outputDir;

  /* Listen to FFmpeg progress & completion events */
  useEffect(() => {
    let unProgress: UnlistenFn | null = null;
    let unComplete: UnlistenFn | null = null;
    (async () => {
      unProgress = await listen<ProgressEvent>("ffmpeg-progress", (e) => {
        updateJob(e.payload.job_id, {
          progress: e.payload.percent,
          speed: e.payload.speed,
          fps: e.payload.fps,
          bitrate: e.payload.bitrate,
          etaSeconds: e.payload.eta_seconds,
        });
      });
      unComplete = await listen<CompleteEvent>("ffmpeg-complete", (e) => {
        const current = useQueueStore.getState().jobs.find((j) => j.id === e.payload.job_id);
        const wasCancelled =
          current?.status === "cancelled" || CANCELLED_JOBS.has(e.payload.job_id);

        if (wasCancelled) {
          CANCELLED_JOBS.delete(e.payload.job_id);
          setRunningJobId(null);
          return;
        }

        updateJob(e.payload.job_id, {
          status: e.payload.success ? "done" : "error",
          progress: e.payload.success ? 100 : 0,
          error: e.payload.success ? undefined : e.payload.message,
          finishedAt: Date.now(),
          startRequested: false,
        });
        setRunningJobId(null);
        if (!e.payload.success) setLastError(e.payload.message);
      });
    })();
    return () => {
      if (unProgress) unProgress();
      if (unComplete) unComplete();
    };
  }, [updateJob, setRunningJobId]);

  /* Probe FFmpeg version + GPU encoders concurrently on launch */
  useEffect(() => {
    (async () => {
      try {
        const ver = await invoke<string>("check_ffmpeg");
        setFfmpegVer(ver);
      } catch (e) {
        console.warn("[VidFlux] FFmpeg check failed:", e);
      }
      try {
        const result = await invoke<HwEncoder[]>("detect_hardware_encoders");
        setHwEncoders(result);
      } catch (e) {
        console.warn("[VidFlux] Hardware detection failed:", e);
        setHwEncoders([]);
      } finally {
        setHwProbed(true);
      }
    })();
  }, []);

  /* Tauri native Drag-and-Drop listener (supports files & folders!) */
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    (async () => {
      try {
        unlisten = await getCurrentWindow().onDragDropEvent(async (event) => {
          if (event.payload.type === "enter" || event.payload.type === "over") {
            setIsDragging(true);
          } else if (event.payload.type === "leave") {
            setIsDragging(false);
          } else if (event.payload.type === "drop") {
            setIsDragging(false);
            const rawPaths = event.payload.paths || [];
            if (!rawPaths.length) return;
            try {
              const expanded = await invoke<string[]>("expand_media_paths", { paths: rawPaths });
              if (expanded.length > 0) await addFilesToQueue(expanded);
            } catch {
              await addFilesToQueue(rawPaths);
            }
          }
        });
      } catch (e) {
        console.warn("[VidFlux] Drag-drop setup warning:", e);
      }
    })();
    return () => {
      if (unlisten) unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Sequential queue runner */
  useEffect(() => {
    if (runningJobId) return;
    if (!hwProbed && accelMode !== "cpu") return;
    const next = jobs.find((j) => j.status === "queued" && j.startRequested);
    if (!next) return;

    (async () => {
      const preset = getPreset(next.presetId);
      const { inputArgs, audioPath, audioArgs, outputArgs, effectiveDuration } = buildConvertArgs({
        preset,
        inputPath: next.inputPath,
        accel: accelMode,
        availableEncoders: hwEncoders,
        bitratePercent: next.bitratePercent,
        sourceBitrate: next.sourceBitrate,
        targetResolution: next.targetResolution,
        cropMode: next.cropMode,
        pixelFormat: next.pixelFormat,
        hasVideo: next.hasVideo,
        hasAudio: next.hasAudio,
        duration: next.duration,
        trimStart: next.trimStart,
        trimEnd: next.trimEnd,
        audioMode: next.audioMode,
        customAudioPath: next.customAudioPath,
        loopCustomAudio: next.loopCustomAudio,
        originalAudioGain: next.originalAudioGain,
        customAudioGain: next.customAudioGain,
      });
      console.log("[VidFlux] Converting:", { inputArgs, audioPath, audioArgs, outputArgs, effectiveDuration });
      setRunningJobId(next.id);
      updateJob(next.id, { status: "running", progress: 0, error: undefined, startRequested: false });

      let finalOutPath = next.outputPath;
      try {
        const resolved = await invoke<string>("resolve_output_path", { desired: next.outputPath });
        if (resolved !== next.outputPath) {
          finalOutPath = resolved;
          updateJob(next.id, { outputPath: resolved });
        }
      } catch (e) {
        console.warn("resolve_output_path failed:", e);
      }

      invoke("start_conversion", {
        jobId: next.id,
        inputPath: next.inputPath,
        outputPath: finalOutPath,
        inputArgs,
        audioPath,
        audioArgs,
        args: outputArgs,
        durationSeconds: effectiveDuration,
      }).catch((e) => {
        updateJob(next.id, { status: "error", error: String(e) });
        setRunningJobId(null);
      });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningJobId, jobs, accelMode, hwEncoders, hwProbed]);

  async function addFilesToQueue(paths: string[]): Promise<QueueJob[]> {
    if (paths.length === 0) return [];
    setIsAdding(true);
    setError("");
    const currentJobs = useQueueStore.getState().jobs;
    const taken: string[] = currentJobs.map((j) => j.outputPath);
    const curDefaultId = defaultPresetRef.current;
    const curOutDir = outputDirRef.current;
    const newJobs: QueueJob[] = [];

    for (const path of paths) {
      try {
        const res = await invoke<FfprobeResult>("probe_file", { path });
        const duration = parseFloat(res.format.duration) || 0;
        const fileSize = parseInt(res.format.size, 10) || 0;
        const videoStream = res.streams.find((s) => s.codec_type === "video");
        const hasVideo = !!videoStream;
        const hasAudio = res.streams.some((s) => s.codec_type === "audio");
        const width = videoStream?.width || 0;
        const height = videoStream?.height || 0;
        const resolution = width && height ? `${width}×${height}` : "";
        const videoCodec = videoStream?.codec_name || "";
        const pixelFormat = videoStream?.pix_fmt || "";
        const streamBr = parseInt(videoStream?.bit_rate || "0", 10) || 0;
        const formatBr = parseInt(res.format.bit_rate || "0", 10) || 0;
        const sourceBitrate = streamBr > 0 ? streamBr : formatBr;

        const chosenDefault = getPreset(curDefaultId);
        let presetId = curDefaultId;
        if (!hasVideo && chosenDefault.category !== "Audio Only" && chosenDefault.id !== "fast-trim") {
          presetId = "mp3-audio";
        }
        const p = getPreset(presetId);
        const outExt = resolvePresetExt(p, path);
        const outPath = computeOutputPath(path, curOutDir, outExt, taken);
        taken.push(outPath);

        newJobs.push({
          id: generateJobId(),
          inputPath: path,
          outputPath: outPath,
          inputBasename: basename(path),
          duration,
          fileSize,
          resolution,
          videoWidth: width,
          videoHeight: height,
          sourceBitrate,
          videoCodec,
          pixelFormat,
          hasVideo,
          hasAudio,
          status: "queued",
          presetId,
          startRequested: false,
          progress: 0,
          speed: "",
          fps: "",
          bitrate: "",
          etaSeconds: null,
          addedAt: Date.now(),
          bitratePercent: 50,
          targetResolution: "original",
          cropMode: "crop",
          trimStart: "",
          trimEnd: "",
          audioMode: "keep",
          customAudioPath: "",
          customAudioName: "",
          loopCustomAudio: false,
          originalAudioGain: 1,
          customAudioGain: 1,
        });
      } catch (e) {
        newJobs.push({
          id: generateJobId(),
          inputPath: path,
          outputPath: "",
          inputBasename: basename(path),
          duration: 0,
          fileSize: 0,
          resolution: "",
          videoWidth: 0,
          videoHeight: 0,
          sourceBitrate: 0,
          videoCodec: "",
          pixelFormat: "",
          hasVideo: false,
          hasAudio: false,
          status: "error",
          presetId: curDefaultId,
          startRequested: false,
          progress: 0,
          speed: "",
          fps: "",
          bitrate: "",
          etaSeconds: null,
          error: `Failed to probe: ${String(e)}`,
          addedAt: Date.now(),
          finishedAt: Date.now(),
          bitratePercent: 50,
          targetResolution: "original",
          cropMode: "crop",
          trimStart: "",
          trimEnd: "",
          audioMode: "keep",
          customAudioPath: "",
          customAudioName: "",
          loopCustomAudio: false,
          originalAudioGain: 1,
          customAudioGain: 1,
        });
      }
    }

    addJobs(newJobs);
    if (!curOutDir && paths.length > 0) setOutputDir(dirname(paths[0]));
    setIsAdding(false);

    newJobs.forEach(async (job) => {
      if (job.status === "error" || !job.hasVideo) return;
      try {
        const thumbPath = await invoke<string>("generate_thumbnail", {
          inputPath: job.inputPath,
          jobId: job.id,
        });
        updateJob(job.id, { thumbnailPath: thumbPath });
      } catch (e) {
        console.warn("Thumbnail failed for", job.inputBasename, e);
      }
    });

    return newJobs;
  }

  async function handleSelectFiles() {
    try {
      const selected = await open({
        multiple: true,
        filters: [
          { name: "Media", extensions: Array.from(MEDIA_EXTENSIONS) },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      await addFilesToQueue(paths);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleOpenQuickStudioFromSidebar() {
    const firstValid = jobs.find((j) => j.status !== "running" && j.status !== "error") || jobs[0];
    if (firstValid && jobs.length === 1) {
      setStudioJobId(firstValid.id);
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        filters: [
          { name: "Media", extensions: Array.from(MEDIA_EXTENSIONS) },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (!selected || typeof selected !== "string") {
        if (firstValid) setStudioJobId(firstValid.id);
        return;
      }
      const added = await addFilesToQueue([selected]);
      if (added[0] && added[0].status !== "error") {
        setStudioJobId(added[0].id);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function handlePickOutputDir() {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (selected && typeof selected === "string") {
        setOutputDir(selected);
        const currentJobs = useQueueStore.getState().jobs;
        const taken: string[] = [];
        currentJobs.forEach((job) => {
          if (job.status === "queued") {
            const p = getPreset(job.presetId);
            const newPath = computeOutputPath(job.inputPath, selected, resolvePresetExt(p, job.inputPath), taken);
            taken.push(newPath);
            updateJob(job.id, { outputPath: newPath });
          } else if (job.outputPath) {
            taken.push(job.outputPath);
          }
        });
      }
    } catch (e) {
      setError(String(e));
    }
  }

  function handleStartAll() {
    const queuedIds = jobs.filter((j) => j.status === "queued").map((j) => j.id);
    if (queuedIds.length === 0) return;
    setStartRequested(queuedIds, true);
  }
  function handleStartOne(id: string) {
    const job = useQueueStore.getState().jobs.find((j) => j.id === id);
    if (!job || job.status === "running") return;
    if (job.status !== "queued") {
      const p = getPreset(job.presetId);
      const taken = useQueueStore.getState().jobs.filter((j) => j.id !== id && j.status !== "cancelled").map((j) => j.outputPath);
      const newPath = computeOutputPath(job.inputPath, outputDir, resolvePresetExt(p, job.inputPath), taken);
      updateJob(id, {
        status: "queued",
        outputPath: newPath,
        progress: 0,
        error: undefined,
        startRequested: true,
      });
    } else {
      setStartRequested([id], true);
    }
  }
  function handleRequeueJob(id: string) {
    const job = jobs.find((j) => j.id === id);
    if (!job || job.status === "running") return;
    const p = getPreset(job.presetId);
    const taken = jobs.filter((j) => j.id !== id && j.status !== "cancelled").map((j) => j.outputPath);
    const outPath = job.outputPath || computeOutputPath(job.inputPath, outputDir, resolvePresetExt(p, job.inputPath), taken);
    updateJob(id, {
      status: "queued",
      outputPath: outPath,
      progress: 0,
      speed: "",
      fps: "",
      bitrate: "",
      etaSeconds: null,
      error: undefined,
      startRequested: false,
    });
  }

  async function handleStopAll() {
    if (runningJobId) {
      const jobIdToCancel = runningJobId;
      CANCELLED_JOBS.add(jobIdToCancel);
      updateJob(jobIdToCancel, {
        status: "cancelled",
        error: "Cancelled by user",
        finishedAt: Date.now(),
        startRequested: false,
      });
      setRunningJobId(null);
      try {
        await invoke("cancel_conversion", { jobId: jobIdToCancel });
      } catch (e) {
        setError(String(e));
      }
    }
    const queuedIds = jobs.filter((j) => j.status === "queued").map((j) => j.id);
    if (queuedIds.length > 0) setStartRequested(queuedIds, false);
  }

  async function handleRemoveJob(id: string) {
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    if (studioJobId === id) setStudioJobId(null);
    if (job.status === "running") {
      CANCELLED_JOBS.add(id);
      updateJob(id, {
        status: "cancelled",
        error: "Cancelled by user",
        finishedAt: Date.now(),
        startRequested: false,
      });
      setRunningJobId(null);
      try {
        await invoke("cancel_conversion", { jobId: id });
      } catch (e) {
        setError(String(e));
      }
    }
    removeJob(id);
    invoke("delete_thumbnail", { jobId: id }).catch(() => {});
  }

  function handleClearFinished() {
    const finished = jobs.filter((j) => j.status !== "queued" && j.status !== "running");
    clearCompleted();
    finished.forEach((j) => invoke("delete_thumbnail", { jobId: j.id }).catch(() => {}));
  }

  function handleClearAll() {
    if (runningJobId) return;
    setStudioJobId(null);
    clearAll();
    invoke("clear_thumbnails").catch(() => {});
  }

  function handleChangeJobPreset(id: string, presetId: string) {
    const job = useQueueStore.getState().jobs.find((j) => j.id === id);
    if (!job || job.status === "running") return;
    const p = getPreset(presetId);
    const taken = useQueueStore.getState().jobs.filter((j) => j.id !== id && j.status !== "cancelled").map((j) => j.outputPath);
    const newPath = computeOutputPath(job.inputPath, outputDir, resolvePresetExt(p, job.inputPath), taken);
    updateJob(id, {
      presetId,
      outputPath: newPath,
      status: job.status === "queued" ? "queued" : "queued",
      progress: 0,
      error: undefined,
    });
  }

  function handleApplyPresetToAllQueued() {
    const queuedJobs = jobs.filter((j) => j.status === "queued");
    if (queuedJobs.length === 0) return;

    const p = getPreset(defaultPresetId);
    const taken: string[] = jobs
      .filter((j) => j.status !== "queued" && j.status !== "cancelled")
      .map((j) => j.outputPath);

    queuedJobs.forEach((job) => {
      const targetPreset =
        !job.hasVideo && p.category !== "Audio Only" && p.id !== "fast-trim"
          ? getPreset("mp3-audio")
          : p;
      const newPath = computeOutputPath(job.inputPath, outputDir, resolvePresetExt(targetPreset, job.inputPath), taken);
      taken.push(newPath);
      updateJob(job.id, { presetId: targetPreset.id, outputPath: newPath });
    });
  }

  async function handleReveal(path: string) {
    if (!path) return;
    try {
      await revealItemInDir(path);
    } catch (e) {
      setError(`Could not reveal file: ${String(e)}`);
    }
  }
  async function handleQuit() {
    try {
      await getCurrentWindow().close();
    } catch {
      try {
        await getCurrentWindow().destroy();
      } catch (e2) {
        console.error("Quit failed:", e2);
      }
    }
  }
  async function handleAbout() {
    try {
      const gpuInfo =
        hwEncoders.length > 0
          ? Array.from(new Set(hwEncoders.map((e) => e.encoder))).join(", ")
          : "None detected (CPU)";
      await message(
        `VidFlux v${APP_VERSION} (by AirSilo)\n\nEngine: FFmpeg ${ffmpegVer || "9.1"}\nHardware Encoders: ${gpuInfo}\n\nIncludes Quick Trim, Live Playback Preview & Audio Mixer.\n100% offline — https://airsilo.space`,
        { title: "About VidFlux", kind: "info" }
      );
    } catch (e) {
      setError(`Dialog error: ${String(e)}`);
    }
  }
  async function handleResetSettings() {
    let confirmed = false;
    try {
      confirmed = await ask(
        "This will clear your queue, delete cached thumbnails/previews, and reset all VidFlux preferences to defaults.",
        { title: "Reset VidFlux Settings", kind: "warning", okLabel: "Reset", cancelLabel: "Cancel" }
      );
    } catch {
      return;
    }
    if (!confirmed) return;
    if (runningJobId) await handleStopAll();
    await invoke("clear_thumbnails").catch(() => {});
    const keys = [
      "vidflux:queue",
      "vidflux:defaultPresetId",
      "vidflux:outputDir",
      "vidflux:accelMode",
      "vidflux:expandedJobId",
    ];
    keys.forEach((k) => localStorage.removeItem(k));
    location.reload();
  }

  const counts = {
    queued: jobs.filter((j) => j.status === "queued").length,
    running: jobs.filter((j) => j.status === "running").length,
    done: jobs.filter((j) => j.status === "done").length,
    error: jobs.filter((j) => j.status === "error").length,
  };
  const totalInputSize = jobs.reduce((sum, j) => sum + (j.fileSize || 0), 0);
  const preset = getPreset(defaultPresetId);
  const studioJob = studioJobId ? jobs.find((j) => j.id === studioJobId) || null : null;

  const visibleJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return jobs.filter((j) => {
      if (filterStatus !== "all" && j.status !== filterStatus) return false;
      if (q && !j.inputBasename.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [jobs, filterStatus, searchQuery]);

  const accelLabel = !hwProbed
    ? "Probing GPU encoders…"
    : hwEncoders.length === 0
      ? "No GPU encoder detected — using CPU."
      : `Ready: ${Array.from(new Set(hwEncoders.map((e) => e.vendor.toUpperCase()))).join(", ")} (${hwEncoders.length} codecs)`;

  return (
    <div className="app-shell">
      <TitleBar />
      <TopBar
        ffmpegVer={ffmpegVer}
        themeMode={themeMode}
        onChangeTheme={setThemeMode}
        onOpenFiles={handleSelectFiles}
        onQuit={handleQuit}
        onAbout={handleAbout}
        onStartAll={handleStartAll}
        onStopAll={handleStopAll}
        onClearCompleted={handleClearFinished}
        onClearAll={handleClearAll}
        onResetSettings={handleResetSettings}
      />

      {isDragging && (
        <div className="drag-overlay">
          <span className="ms">cloud_download</span>
          <h3>Drop videos, audio, or folders</h3>
          <p>Files stay 100% local on your machine</p>
        </div>
      )}

      {studioJob && (
        <QuickStudioModal
          job={studioJob}
          onUpdate={(patch) => updateJob(studioJob.id, patch)}
          onChangePreset={(pid) => handleChangeJobPreset(studioJob.id, pid)}
          onExportNow={() => handleStartOne(studioJob.id)}
          onCancelRun={handleStopAll}
          onReveal={handleReveal}
          onClose={() => setStudioJobId(null)}
        />
      )}

      <div className="workspace">
        <aside className="sidebar">
          <div className="brand-block">
            <div className="brand-icon-wrap">
              <VidFluxLogo size={42} uid="sidebar" />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <span className="brand-name">Vid<span className="brand-name-accent">Flux</span></span>
                <span className="brand-version">v{APP_VERSION}</span>
              </div>
              <span className="brand-sub">by AirSilo · FFmpeg {formatFfmpegShort(ffmpegVer)}</span>
            </div>
          </div>

          <div className="sidebar-card">
            <div className="sidebar-title"><span className="ms">upload_file</span> Import &amp; Quick Edit</div>
            <div className="sidebar-actions" style={{ marginTop: 0 }}>
              <button className="btn btn-filled" onClick={handleSelectFiles} disabled={isAdding}>
                <span className="ms">{isAdding ? "hourglass_top" : "add"}</span>
                {isAdding ? "Analyzing…" : "Add Media"}
              </button>
              <button className="btn btn-outlined" onClick={handleOpenQuickStudioFromSidebar} disabled={isAdding}>
                <span className="ms" style={{ color: "var(--primary)" }}>content_cut</span>
                Quick Trim &amp; Audio
              </button>
            </div>
          </div>

          <div className="sidebar-card">
            <div className="sidebar-title"><span className="ms">analytics</span> Queue Stats</div>
            <div className="sidebar-stat-row">
              <span className="label"><span className="ms" style={{ fontSize: "15px" }}>video_library</span>Files</span>
              <span className="value">{jobs.length}</span>
            </div>
            <div className="sidebar-stat-row">
              <span className="label"><span className="ms" style={{ fontSize: "15px" }}>storage</span>Total size</span>
              <span className="value">{formatBytes(totalInputSize)}</span>
            </div>
            <div className="sidebar-stat-row">
              <span className="label"><span className="ms" style={{ fontSize: "15px" }}>schedule</span>Queued</span>
              <span className="value">{counts.queued}</span>
            </div>
            <div className="sidebar-stat-row">
              <span className="label"><span className="ms" style={{ fontSize: "15px" }}>autorenew</span>Running</span>
              <span className="value" style={{ color: "var(--primary)" }}>{counts.running}</span>
            </div>
            <div className="sidebar-stat-row">
              <span className="label"><span className="ms" style={{ fontSize: "15px" }}>check_circle</span>Done</span>
              <span className="value" style={{ color: "var(--mint)" }}>{counts.done}</span>
            </div>
            {counts.error > 0 && (
              <div className="sidebar-stat-row">
                <span className="label"><span className="ms" style={{ fontSize: "15px" }}>error</span>Failed</span>
                <span className="value" style={{ color: "var(--error)" }}>{counts.error}</span>
              </div>
            )}
          </div>

          <div className="sidebar-card">
            <div className="sidebar-title"><span className="ms">tune</span> Output Settings</div>
            <div className="field" style={{ marginBottom: "12px" }}>
              <label className="field-label" htmlFor="preset">Default format</label>
              <select
                id="preset"
                className="field-select"
                value={defaultPresetId}
                onChange={(e) => setDefaultPresetId(e.target.value)}
              >
                {groupPresets().map((group) => (
                  <optgroup key={group.category} label={group.category}>
                    {group.presets.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <div style={{ fontSize: "0.73rem", color: "var(--on-surface-variant)", marginTop: "2px" }}>
                {preset.description}
              </div>
              {counts.queued > 0 && (
                <button
                  className="btn btn-outlined"
                  style={{ width: "100%", justifyContent: "center", marginTop: "8px", padding: "7px 14px", minHeight: "auto", fontSize: "0.8rem" }}
                  onClick={handleApplyPresetToAllQueued}
                >
                  <span className="ms" style={{ fontSize: "16px" }}>playlist_add_check</span>
                  Apply to queued ({counts.queued})
                </button>
              )}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="outdir">Output folder</label>
              <div className="field-row">
                <input
                  id="outdir"
                  className="field-input"
                  type="text"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  placeholder="Same as source"
                />
                <button className="icon-btn" onClick={handlePickOutputDir} aria-label="Pick output folder" title="Choose folder">
                  <span className="ms" style={{ fontSize: "19px" }}>folder</span>
                </button>
              </div>
            </div>

            <div className="field" style={{ marginTop: "12px" }}>
              <label className="field-label" htmlFor="accel">Hardware Acceleration</label>
              <select
                id="accel"
                className="field-select"
                value={accelMode}
                onChange={(e) => setAccelMode(e.target.value as "auto" | "cpu" | "gpu")}
              >
                <option value="auto">
                  Auto {hwEncoders.length > 0 ? `(${hwEncoders[0].vendor.toUpperCase()})` : ""}
                </option>
                <option value="gpu">GPU preferred</option>
                <option value="cpu">CPU only (highest quality)</option>
              </select>
              <div style={{ fontSize: "0.72rem", color: "var(--on-surface-variant)", marginTop: "2px" }}>
                {accelLabel}
              </div>
            </div>
          </div>

          <div className="sidebar-card">
            <div className="sidebar-title"><span className="ms">bolt</span> Queue Actions</div>
            <div className="sidebar-actions">
              <button className="btn btn-filled" onClick={handleStartAll} disabled={counts.queued === 0 && !runningJobId}>
                <span className="ms">play_arrow</span>
                Convert All ({counts.queued + counts.running})
              </button>
              {(runningJobId || counts.queued > 0) && (
                <button className="btn btn-outlined" onClick={handleStopAll}>
                  <span className="ms">stop</span> Stop
                </button>
              )}
              {(counts.done > 0 || counts.error > 0) && (
                <button className="btn btn-outlined" onClick={handleClearFinished}>
                  <span className="ms">cleaning_services</span> Clear Finished
                </button>
              )}
              {jobs.length > 0 && (
                <button
                  className="btn btn-outlined"
                  onClick={handleClearAll}
                  disabled={!!runningJobId}
                  style={{ color: "var(--error)", borderColor: "rgba(253, 164, 175, 0.36)" }}
                >
                  <span className="ms">delete</span> Clear All
                </button>
              )}
            </div>
          </div>
        </aside>

        <section className="main-panel">
          {error && (
            <div className="error-msg" style={{ marginBottom: "14px" }}>
              <strong>Error:</strong> {error}
              <button
                className="btn btn-outlined"
                style={{ marginTop: "10px", padding: "5px 12px", minHeight: "auto", marginLeft: "10px" }}
                onClick={() => setError("")}
              >
                <span className="ms" style={{ fontSize: "15px" }}>close</span> Dismiss
              </button>
            </div>
          )}

          {lastError && (
            <div className="error-msg" style={{ marginBottom: "14px" }}>
              <strong>Conversion failed:</strong> {lastError}
              <button
                className="btn btn-outlined"
                style={{ marginTop: "10px", padding: "5px 12px", minHeight: "auto", marginLeft: "10px" }}
                onClick={() => setLastError("")}
              >
                <span className="ms" style={{ fontSize: "15px" }}>close</span> Dismiss
              </button>
            </div>
          )}

          {jobs.length > 0 && (
            <div className="queue-toolbar">
              <div className="queue-filter-group" role="tablist" aria-label="Filter jobs">
                {(["all", "queued", "done", "error"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    className={`q-tab ${filterStatus === st ? "active" : ""}`}
                    onClick={() => setFilterStatus(st)}
                  >
                    {st === "all"
                      ? `All (${jobs.length})`
                      : st === "queued"
                        ? `Queued (${counts.queued})`
                        : st === "done"
                          ? `Done (${counts.done})`
                          : `Failed (${counts.error})`}
                  </button>
                ))}
              </div>
              <input
                type="search"
                className="q-search"
                placeholder="Filter by filename…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Filter queue by filename"
              />
            </div>
          )}

          {jobs.length === 0 ? (
            <div className={`list-empty ${isDragging ? "drag-hot" : ""}`} onClick={handleSelectFiles}>
              <span className="ms">video_library</span>
              <h3>Drop videos, audio, or folders here</h3>
              <p style={{ color: "var(--on-surface-variant)", marginTop: "4px", maxWidth: "460px" }}>
                Play &amp; trim clips, add or remove audio tracks, and batch convert locally with FFmpeg {ffmpegVer ? ffmpegVer.split("-")[0] : "9.1"}.
              </p>
            </div>
          ) : (
            <div className="video-list">
              {visibleJobs.map((job) => {
                const isQueued = job.status === "queued";
                const isRunning = job.status === "running";
                const isDone = job.status === "done";
                const isError = job.status === "error";
                const isCancelled = job.status === "cancelled";
                const jobPreset = getPreset(job.presetId);
                const is10BitSrc = is10BitPixelFormat(job.pixelFormat);
                const willForceCpu = is10BitSrc && jobPreset.codecFamily === "h264" && accelMode === "auto";
                const willUseGpu =
                  accelMode !== "cpu" &&
                  !willForceCpu &&
                  hwEncoders.some((e) => isEncoderMatchForPreset(e.encoder, jobPreset) && jobPreset.hwArgs[e.vendor]);
                const isExpanded = expandedJobId === job.id;
                const effectiveTargetBps =
                  job.bitratePercent === 50 && !jobPreset.ignoreBitrateSlider
                    ? Math.max(job.sourceBitrate || 0, HIGH_QUALITY_FLOOR_BPS)
                    : computeTargetBitrate(job.sourceBitrate, job.bitratePercent);
                const resOption = getResolutionOption(job.targetResolution);
                const showCropToggle = ASPECT_CHANGING_PRESETS.has(job.targetResolution);
                const showReveal = (isDone || (isError && job.outputPath)) && !isRunning;
                const hasTrim = !!(job.trimStart.trim() || job.trimEnd.trim());

                return (
                  <div key={job.id} className={`video-row ${job.status}`}>
                    <div
                      className={`video-icon ${job.thumbnailPath ? "has-thumb" : ""}`}
                      style={{ cursor: "pointer" }}
                      title="Open in Quick Play & Trim Studio"
                      onClick={() => setStudioJobId(job.id)}
                    >
                      {job.thumbnailPath ? (
                        <img
                          src={convertFileSrc(job.thumbnailPath)}
                          alt=""
                          className="video-thumb"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = "none";
                          }}
                        />
                      ) : (
                        <div className="video-thumb-placeholder">
                          <span className="ms">
                            {isDone ? "check_circle" : isError ? "error" : isRunning ? "autorenew" : isCancelled ? "block" : job.hasVideo ? "movie" : "music_note"}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="video-info">
                      <div className="video-name" title={job.inputBasename}>{job.inputBasename}</div>
                      <div className="video-meta-line">
                        {isRunning ? (
                          <>
                            <span>{job.progress.toFixed(1)}%</span>
                            {job.speed && <span>· {job.speed}</span>}
                            {job.etaSeconds != null && <span>· ETA {formatDuration(job.etaSeconds)}</span>}
                          </>
                        ) : isError ? (
                          <span className="err" title={job.error || "Failed"}>{job.error || "Failed"}</span>
                        ) : isCancelled ? (
                          <span>Cancelled</span>
                        ) : (
                          <>
                            {job.resolution && <span>{job.resolution}</span>}
                            {job.duration > 0 && <span>· {formatDuration(job.duration)}</span>}
                            {job.fileSize > 0 && <span>· {formatBytes(job.fileSize)}</span>}
                            {job.sourceBitrate > 0 && <span>· {formatBitrate(job.sourceBitrate)}</span>}
                            {job.videoCodec && <span style={{ textTransform: "uppercase" }}>· {job.videoCodec}</span>}
                            {is10BitSrc && <span className="chip-tag amber">10-bit</span>}
                            {hasTrim && <span className="chip-tag lime">Trimmed</span>}
                            {job.audioMode === "remove" && <span className="chip-tag amber">No Audio</span>}
                            {job.audioMode === "replace" && job.customAudioName && (
                              <span className="chip-tag lime">+ {job.customAudioName}</span>
                            )}
                            {job.audioMode === "mix" && job.customAudioName && (
                              <span className="chip-tag">Mix: {job.customAudioName}</span>
                            )}
                            {isQueued && willUseGpu && <span className="chip-tag">GPU</span>}
                            {isDone && <span style={{ color: "var(--mint)" }}>→ {basename(job.outputPath)}</span>}
                          </>
                        )}
                      </div>
                      {isRunning && (
                        <div className="video-progress-track">
                          <div className="video-progress-fill" style={{ width: `${job.progress}%` }} />
                        </div>
                      )}
                    </div>

                    <div className="video-controls">
                      <select
                        className="video-preset-select"
                        value={job.presetId}
                        onChange={(e) => handleChangeJobPreset(job.id, e.target.value)}
                        disabled={!isQueued}
                        title={isQueued ? "Choose output format" : "Re-queue to change preset"}
                      >
                        {groupPresets().map((group) => (
                          <optgroup key={group.category} label={group.category}>
                            {group.presets.map((p) => (
                              <option key={p.id} value={p.id}>{p.shortName}</option>
                            ))}
                          </optgroup>
                        ))}
                      </select>

                      <button
                        className="video-action-btn"
                        title="Play, Trim & Audio Studio"
                        onClick={() => setStudioJobId(job.id)}
                      >
                        <span className="ms">content_cut</span>
                      </button>

                      {isQueued && (
                        <button
                          className={`row-tune-btn ${isExpanded ? "active" : ""}`}
                          title="Quick settings (bitrate, resolution, audio)"
                          onClick={() => setExpandedJobId(isExpanded ? null : job.id)}
                        >
                          <span className="ms">tune</span>
                        </button>
                      )}

                      {isQueued && (
                        <button
                          className="video-action-btn primary"
                          title="Convert / Export this file"
                          onClick={() => handleStartOne(job.id)}
                        >
                          <span className="ms">play_arrow</span>
                        </button>
                      )}

                      {(isDone || isError || isCancelled) && (
                        <button
                          className="video-action-btn"
                          title="Re-queue / Convert again"
                          onClick={() => handleRequeueJob(job.id)}
                        >
                          <span className="ms">replay</span>
                        </button>
                      )}

                      {showReveal && (
                        <button
                          className="video-action-btn"
                          title="Show output in folder"
                          onClick={() => handleReveal(job.outputPath)}
                        >
                          <span className="ms">folder_open</span>
                        </button>
                      )}

                      <button
                        className="video-action-btn danger"
                        title={isRunning ? "Cancel" : "Remove"}
                        onClick={() => handleRemoveJob(job.id)}
                      >
                        <span className="ms">{isRunning ? "stop" : "close"}</span>
                      </button>
                    </div>

                    {isQueued && isExpanded && (
                      <div className="row-overrides-wrap">
                        <div className="row-overrides">
                          <div className="override-field">
                            <div className="override-label">
                              <span>Trim Range</span>
                              <button
                                type="button"
                                className="crop-btn"
                                style={{ flex: "none", padding: "2px 8px" }}
                                onClick={() => setStudioJobId(job.id)}
                              >
                                Open Visual Trimmer
                              </button>
                            </div>
                            <div className="trim-row">
                              <input
                                type="text"
                                className="trim-input"
                                placeholder="Start (e.g. 0:05)"
                                value={job.trimStart}
                                onChange={(e) => updateJob(job.id, { trimStart: e.target.value })}
                              />
                              <span style={{ color: "var(--outline)", fontSize: "0.8rem" }}>→</span>
                              <input
                                type="text"
                                className="trim-input"
                                placeholder="End (e.g. 1:30)"
                                value={job.trimEnd}
                                onChange={(e) => updateJob(job.id, { trimEnd: e.target.value })}
                              />
                            </div>
                          </div>

                          <div className="override-field">
                            <div className="override-label">
                              <span>Audio Track</span>
                              <span className="override-value">{job.audioMode}</span>
                            </div>
                            <div className="crop-toggle" style={{ marginTop: 0 }}>
                              <button
                                type="button"
                                className={`crop-btn ${job.audioMode === "keep" ? "active" : ""}`}
                                onClick={() => updateJob(job.id, { audioMode: "keep" })}
                              >
                                Keep
                              </button>
                              <button
                                type="button"
                                className={`crop-btn ${job.audioMode === "remove" ? "active" : ""}`}
                                onClick={() => updateJob(job.id, { audioMode: "remove" })}
                              >
                                Remove Audio
                              </button>
                              <button
                                type="button"
                                className={`crop-btn ${job.audioMode === "replace" || job.audioMode === "mix" ? "active" : ""}`}
                                onClick={() => setStudioJobId(job.id)}
                              >
                                Add / Mix Audio…
                              </button>
                            </div>
                          </div>

                          {job.hasVideo && (
                            <>
                              <div className="override-field">
                                <div className="override-label">
                                  <span>Target Bitrate</span>
                                  <span className="override-value">
                                    {jobPreset.ignoreBitrateSlider
                                      ? "Controlled by preset"
                                      : `${formatBitrate(effectiveTargetBps)} (${job.bitratePercent}%)`}
                                  </span>
                                </div>
                                <input
                                  type="range"
                                  className="bitrate-slider"
                                  min={0}
                                  max={200}
                                  step={1}
                                  value={job.bitratePercent}
                                  disabled={jobPreset.ignoreBitrateSlider}
                                  onChange={(e) => updateJob(job.id, { bitratePercent: parseInt(e.target.value, 10) })}
                                />
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.66rem", color: "var(--on-surface-variant)" }}>
                                  <span>Smallest</span>
                                  <span>50% = source</span>
                                  <span>200% (max 90 Mbps)</span>
                                </div>
                              </div>

                              <div className="override-field">
                                <div className="override-label">
                                  <span>Resolution</span>
                                  {resOption.recommendedBps > 0 && (
                                    <span className="override-value">rec. {formatBitrate(resOption.recommendedBps)}</span>
                                  )}
                                </div>
                                <select
                                  className="override-select"
                                  value={job.targetResolution}
                                  disabled={jobPreset.ignoreResolution}
                                  onChange={(e) => updateJob(job.id, { targetResolution: e.target.value })}
                                >
                                  <optgroup label="Standard">
                                    {RESOLUTION_OPTIONS.filter((r) => !r.id.includes("-") || r.id === "original").map((r) => (
                                      <option key={r.id} value={r.id}>{r.label}</option>
                                    ))}
                                  </optgroup>
                                  <optgroup label="Social & Platform">
                                    {RESOLUTION_OPTIONS.filter((r) =>
                                      ["yt-1080p", "yt-4k", "ig-feed", "ig-story", "twitter", "tiktok"].includes(r.id)
                                    ).map((r) => (
                                      <option key={r.id} value={r.id}>{r.label}</option>
                                    ))}
                                  </optgroup>
                                </select>
                                {showCropToggle && (
                                  <div className="crop-toggle">
                                    <button
                                      type="button"
                                      className={`crop-btn ${job.cropMode === "crop" ? "active" : ""}`}
                                      onClick={() => updateJob(job.id, { cropMode: "crop" })}
                                    >
                                      Crop to Fill
                                    </button>
                                    <button
                                      type="button"
                                      className={`crop-btn ${job.cropMode === "pad" ? "active" : ""}`}
                                      onClick={() => updateJob(job.id, { cropMode: "pad" })}
                                    >
                                      Letterbox Pad
                                    </button>
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default App;
