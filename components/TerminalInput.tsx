"use client";

import { useState, useRef, useEffect } from "react";
import type { DensityLevel } from "@/lib/prompt";

const SUGGESTIONS = [
  "lion",
  "skull",
  "spaceship",
  "guitar",
  "dragon",
  "pyramid",
  "robot",
  "cat",
];

const DENSITY_OPTIONS: { value: DensityLevel; label: string; bar: string }[] = [
  { value: "sparse", label: "Sparse", bar: "░" },
  { value: "medium", label: "Medium", bar: "░░" },
  { value: "dense", label: "Dense", bar: "░░░" },
  { value: "ultra", label: "Ultra", bar: "░░░░" },
];

export default function TerminalInput({
  onSubmit,
  loading,
  modelName,
  pointCount,
  streamingCount,
  streamingPhase,
}: {
  onSubmit: (prompt: string, density: DensityLevel) => void;
  loading: boolean;
  modelName: string | null;
  pointCount: number | null;
  streamingCount: number | null;
  streamingPhase?: string | null;
}) {
  const [value, setValue] = useState("");
  const [density, setDensity] = useState<DensityLevel>("dense");
  const inputRef = useRef<HTMLInputElement>(null);
  const [bootLines, setBootLines] = useState<string[]>([]);
  const [bootDone, setBootDone] = useState(false);

  // Boot-up animation (resilient to React Strict Mode double-invocation)
  useEffect(() => {
    const lines = [
      "ASCII FORGE v1.0.0",
      "Initializing point cloud renderer...",
      "Loading neural sculptor module...",
      "Calibrating 3D coordinate system...",
      "Ready.",
    ];

    setBootLines([]);
    setBootDone(false);

    let cancelled = false;
    let i = 0;

    const interval = setInterval(() => {
      if (cancelled) return;
      if (i < lines.length) {
        const line = lines[i];
        i++;
        setBootLines((prev) => [...prev, line]);
      } else {
        clearInterval(interval);
        setBootDone(true);
        inputRef.current?.focus();
      }
    }, 180);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  const handleSubmit = () => {
    const trimmed = value.trim();
    if (!trimmed || loading) return;
    onSubmit(trimmed, density);
    setValue("");
  };

  return (
    <div className="terminal-panel">
      <div className="terminal-header">
        <div className="terminal-dots">
          <span className="dot dot-red" />
          <span className="dot dot-yellow" />
          <span className="dot dot-green" />
        </div>
        <span className="terminal-title">ascii-forge</span>
      </div>

      <div className="terminal-body">
        {/* Boot sequence */}
        <div className="boot-log">
          {bootLines.map((line, i) => (
            <div key={i} className="boot-line">
              {`> ${line}`}
            </div>
          ))}
        </div>

        {bootDone && (
          <>
            {/* Model result */}
            {modelName && !loading && (
              <div className="model-result">
                <span className="result-label">Generated:</span>{" "}
                <span className="result-name">{modelName}</span>
                {pointCount && (
                  <span className="result-points"> ({pointCount} pts)</span>
                )}
              </div>
            )}

            {/* Density selector */}
            <div className="density-row">
              <span className="density-label">density:</span>
              <div className="density-options">
                {DENSITY_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    onClick={() => setDensity(opt.value)}
                    disabled={loading}
                    className={`density-btn ${density === opt.value ? "density-active" : ""}`}
                  >
                    <span className="density-bar">{opt.bar}</span>
                    <span className="density-name">{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Input line */}
            <div className="input-line">
              <span className="prompt-symbol">
                {loading ? "⟳" : "▸"}
              </span>
              <input
                ref={inputRef}
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
                placeholder={loading ? (streamingPhase ? `${streamingPhase}${streamingCount ? ` · ${streamingCount} pts` : ""}` : (streamingCount ? `sculpting... ${streamingCount} pts` : "sculpting...")) : "type a subject..."}
                disabled={loading}
                maxLength={100}
                className="terminal-input"
                autoFocus
              />
            </div>

            {/* Suggestions */}
            {!loading && !modelName && (
              <div className="suggestions">
                <span className="suggestions-label">try:</span>
                {SUGGESTIONS.slice(0, 6).map((s) => (
                  <button
                    key={s}
                    onClick={() => {
                      setValue(s);
                      inputRef.current?.focus();
                    }}
                    className="suggestion-chip"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}

            {/* Loading indicator */}
            {loading && (
              <div className="loading-bar">
                <div className="loading-bar-inner" />
              </div>
            )}
          </>
        )}
      </div>

      {/* Scanline overlay on terminal */}
      <div className="scanlines" />
    </div>
  );
}
