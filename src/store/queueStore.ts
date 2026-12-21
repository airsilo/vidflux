import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";

export type JobStatus =
  | "queued"
  | "running"
  | "done"
  | "error"
  | "cancelled";

export type CropMode = "pad" | "crop";
export type AudioMode = "keep" | "remove" | "replace" | "mix";

export interface QueueJob {
  id: string;
  inputPath: string;
  outputPath: string;
  inputBasename: string;
  duration: number;
  fileSize: number;
  resolution: string;
  videoWidth: number;
  videoHeight: number;
  sourceBitrate: number;
  videoCodec: string;
  pixelFormat: string;
  hasVideo: boolean;
  hasAudio: boolean;
  thumbnailPath?: string;
  previewProxyPath?: string;
  status: JobStatus;
  presetId: string;
  startRequested: boolean;
  progress: number;
  speed: string;
  fps: string;
  bitrate: string;
  etaSeconds: number | null;
  error?: string;
  addedAt: number;
  finishedAt?: number;
  bitratePercent: number;
  targetResolution: string;
  cropMode: CropMode;
  trimStart: string;
  trimEnd: string;
  audioMode: AudioMode;
  customAudioPath: string;
  customAudioName: string;
  loopCustomAudio: boolean;
  originalAudioGain: number;
  customAudioGain: number;
}

interface QueueState {
  jobs: QueueJob[];
  runningJobId: string | null;
  addJobs: (jobs: QueueJob[]) => void;
  updateJob: (id: string, patch: Partial<QueueJob>) => void;
  removeJob: (id: string) => void;
  clearCompleted: () => void;
  clearAll: () => void;
  setRunningJobId: (id: string | null) => void;
  setStartRequested: (ids: string[], value: boolean) => void;
}

export const useQueueStore = create<QueueState>()(
  persist(
    (set) => ({
      jobs: [],
      runningJobId: null,
      addJobs: (newJobs) => set((s) => ({ jobs: [...s.jobs, ...newJobs] })),
      updateJob: (id, patch) =>
        set((s) => ({
          jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...patch } : j)),
        })),
      removeJob: (id) =>
        set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) })),
      clearCompleted: () =>
        set((s) => ({
          jobs: s.jobs.filter(
            (j) => j.status === "queued" || j.status === "running"
          ),
        })),
      clearAll: () => set({ jobs: [], runningJobId: null }),
      setRunningJobId: (id) => set({ runningJobId: id }),
      setStartRequested: (ids, value) =>
        set((s) => ({
          jobs: s.jobs.map((j) =>
            ids.includes(j.id) ? { ...j, startRequested: value } : j
          ),
        })),
    }),
    {
      name: "vidflux:queue",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ jobs: state.jobs }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        state.jobs = state.jobs.map((j) => {
          const legacyMute = (j as QueueJob & { muteAudio?: boolean }).muteAudio;
          const base: QueueJob = {
            ...j,
            pixelFormat: j.pixelFormat ?? "",
            hasAudio: j.hasAudio ?? true,
            trimStart: j.trimStart ?? "",
            trimEnd: j.trimEnd ?? "",
            audioMode: j.audioMode ?? (legacyMute ? "remove" : "keep"),
            customAudioPath: j.customAudioPath ?? "",
            customAudioName: j.customAudioName ?? "",
            loopCustomAudio: j.loopCustomAudio ?? false,
            originalAudioGain: j.originalAudioGain ?? 1,
            customAudioGain: j.customAudioGain ?? 1,
          };
          if (base.status === "running") {
            return {
              ...base,
              status: "queued",
              progress: 0,
              speed: "",
              fps: "",
              bitrate: "",
              etaSeconds: null,
              startRequested: false,
              error: undefined,
            };
          }
          if (base.status === "queued" && base.startRequested) {
            return { ...base, startRequested: false };
          }
          return base;
        });
        state.runningJobId = null;
      },
    }
  )
);
