"use client";

import { useState, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import TerminalInput from "@/components/TerminalInput";
import type { AsciiPoint } from "@/lib/types";
import type { DensityLevel } from "@/lib/prompt";

const AsciiViewer = dynamic(() => import("@/components/AsciiViewer"), {
  ssr: false,
  loading: () => (
    <div className="viewer-loading">
      <span>Initializing renderer...</span>
    </div>
  ),
});

export default function Home() {
  // Mutable buffer — pushed into directly, never copied
  const pointsBufferRef = useRef<AsciiPoint[]>([]);

  // Lightweight React state: only the count (for UI display), not the array
  const [pointCount, setPointCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelName, setModelName] = useState<string | null>(null);
  const [streamingPhase, setStreamingPhase] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);

  const handleGenerate = useCallback(async (prompt: string, density: DensityLevel) => {
    // Abort any in-flight generation before starting a new one
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Reset mutable buffer and state
    pointsBufferRef.current = [];
    setPointCount(0);
    setLoading(true);
    setError(null);
    setModelName(null);
    setStreamingPhase(null);

    // RAF-throttled count updater — avoids flooding React with state updates
    let pendingCountUpdate = false;
    const scheduleCountUpdate = () => {
      if (pendingCountUpdate) return;
      pendingCountUpdate = true;
      rafRef.current = requestAnimationFrame(() => {
        pendingCountUpdate = false;
        setPointCount(pointsBufferRef.current.length);
      });
    };

    try {
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, density }),
        signal: controller.signal,
      });

      // Input validation errors return regular JSON (not SSE)
      if (!res.ok) {
        const data = await res.json();
        setError(data.error || "Generation failed");
        return;
      }

      // Read the SSE stream
      if (!res.body) {
        setError("Empty response from server");
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true });

        // Split on SSE double-newline boundary
        const events = sseBuffer.split("\n\n");
        sseBuffer = events.pop()!; // Last element may be incomplete

        for (const event of events) {
          const match = event.match(/^data:\s*(.+)$/m);
          if (!match) continue;

          let data;
          try {
            data = JSON.parse(match[1]);
          } catch {
            continue;
          }

          if (data.error) {
            setError(data.error);
            return;
          }

          if (data.phase) {
            if (data.phase === "planning") {
              setStreamingPhase("planning anatomy...");
            } else if (data.phase === "planned") {
              setStreamingPhase(`${data.totalParts} parts planned`);
            } else if (data.phase === "building") {
              setStreamingPhase(`building ${data.part} (${data.partIndex + 1}/${data.totalParts})`);
            } else if (data.phase === "progress") {
              setStreamingPhase(
                `${data.completedSlices}/${data.totalSlices} slices · ${data.totalPoints.toLocaleString()} pts`
              );
            }
          }

          if (data.points) {
            // Push directly into mutable ref — no array copy
            const pts = data.points as AsciiPoint[];
            for (let i = 0; i < pts.length; i++) {
              pointsBufferRef.current.push(pts[i]);
            }
            scheduleCountUpdate();
          }

          if (data.done) {
            setModelName(data.name);
            setStreamingPhase(null);
            // Final count sync
            setPointCount(pointsBufferRef.current.length);
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError("Network error — check your connection");
    } finally {
      // Only clear loading if this generation wasn't aborted by a newer one
      if (!controller.signal.aborted) {
        setLoading(false);
        // Final count sync
        setPointCount(pointsBufferRef.current.length);
      }
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    }
  }, []);

  return (
    <main className="app-container">
      <div className="panel-left">
        <TerminalInput
          onSubmit={handleGenerate}
          loading={loading}
          modelName={modelName}
          pointCount={pointCount || null}
          streamingCount={loading ? pointCount : null}
          streamingPhase={loading ? streamingPhase : null}
        />
        {error && (
          <div className="error-toast">
            <span className="error-icon">✗</span> {error}
          </div>
        )}
      </div>

      <div className="panel-right">
        <AsciiViewer pointsRef={pointsBufferRef} pointCount={pointCount} loading={loading} />
      </div>

      <div className="global-scanlines" />
    </main>
  );
}
