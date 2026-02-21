import OpenAI from "openai";
import { buildPlannerPrompt, buildBuilderPrompt, DENSITY_CONFIG, subdividePartIntoSlices } from "@/lib/prompt";
import type { DensityLevel } from "@/lib/prompt";
import type { AsciiPoint, PartPlan, SculpturePlan } from "@/lib/types";

const VALID_DENSITIES: DensityLevel[] = ["sparse", "medium", "dense", "ultra"];

const openai = new OpenAI();

/** Returns the coordinate clamp range for a given density level */
function getCoordRange(density: DensityLevel): number {
  return DENSITY_CONFIG[density].grid;
}

/** Minimum new points before flushing an SSE batch */
function getBatchMin(density: DensityLevel): number {
  return density === "ultra" ? 200 : 15;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizePoint(p: unknown, coordRange: number): AsciiPoint | null {
  if (typeof p !== "object" || p === null) return null;
  const obj = p as Record<string, unknown>;

  const x = toNum(obj.x);
  const y = toNum(obj.y);
  const z = toNum(obj.z);
  if (x === null || y === null || z === null) return null;

  const char = typeof obj.char === "string" ? obj.char.slice(0, 3) : null;
  if (!char) return null;

  const clamp = (v: number) =>
    Math.max(-coordRange, Math.min(coordRange, Math.round(v)));

  return { x: clamp(x), y: clamp(y), z: clamp(z), char };
}

/**
 * Incremental streaming parser for the points array in the JSON buffer.
 * Tracks parse position to avoid O(n^2) re-scanning on each chunk.
 */
class PointStreamParser {
  private arrayStart: number | null = null;
  private parseOffset = 0;
  private coordRange: number;
  readonly points: AsciiPoint[] = [];

  constructor(coordRange: number) {
    this.coordRange = coordRange;
  }

  parse(buffer: string): AsciiPoint[] {
    if (this.arrayStart === null) {
      const match = buffer.match(/"points"\s*:\s*\[/);
      if (!match || match.index === undefined) return [];
      this.arrayStart = match.index + match[0].length;
      this.parseOffset = this.arrayStart;
    }

    const newPoints: AsciiPoint[] = [];
    let pos = this.parseOffset;

    while (pos < buffer.length) {
      const nextBrace = buffer.indexOf("{", pos);
      if (nextBrace === -1) break;

      const closeBrace = buffer.indexOf("}", nextBrace + 1);
      if (closeBrace === -1) break;

      const objStr = buffer.slice(nextBrace, closeBrace + 1);
      try {
        const obj = JSON.parse(objStr);
        const point = normalizePoint(obj, this.coordRange);
        if (point) {
          this.points.push(point);
          newPoints.push(point);
        }
        pos = closeBrace + 1;
      } catch {
        pos = nextBrace + 1;
      }
    }

    this.parseOffset = pos;
    return newPoints;
  }
}

function sseEvent(data: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
}

function validatePartPlan(p: unknown, coordRange: number): PartPlan | null {
  if (typeof p !== "object" || p === null) return null;
  const obj = p as Record<string, unknown>;

  if (typeof obj.name !== "string" || !obj.name) return null;
  const targetPoints = toNum(obj.targetPoints);
  if (targetPoints === null || targetPoints < 10) return null;

  if (!Array.isArray(obj.chars) || obj.chars.length === 0) return null;
  const chars = obj.chars.filter((c): c is string => typeof c === "string" && c.length > 0);
  if (chars.length === 0) return null;

  if (typeof obj.bounds !== "object" || obj.bounds === null) return null;
  const b = obj.bounds as Record<string, unknown>;
  const xMin = toNum(b.xMin), xMax = toNum(b.xMax);
  const yMin = toNum(b.yMin), yMax = toNum(b.yMax);
  const zMin = toNum(b.zMin), zMax = toNum(b.zMax);
  if (xMin === null || xMax === null || yMin === null || yMax === null || zMin === null || zMax === null) return null;

  const clampBound = (v: number) => Math.max(-coordRange, Math.min(coordRange, v));

  return {
    name: obj.name,
    targetPoints,
    chars,
    bounds: {
      xMin: clampBound(xMin), xMax: clampBound(xMax),
      yMin: clampBound(yMin), yMax: clampBound(yMax),
      zMin: clampBound(zMin), zMax: clampBound(zMax),
    },
  };
}

async function runPlannerCall(
  subject: string,
  density: DensityLevel,
  signal: AbortSignal
): Promise<SculpturePlan> {
  const { system, user } = buildPlannerPrompt(subject, density);
  const coordRange = getCoordRange(density);

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    max_completion_tokens: 2048,
    temperature: 0.4,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  }, { signal });

  const raw = response.choices[0]?.message?.content;
  if (!raw) throw new Error("Empty planner response");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Planner returned invalid JSON");
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Planner response is not an object");
  }

  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name : subject;

  if (!Array.isArray(obj.parts)) {
    throw new Error("Planner response missing 'parts' array");
  }

  const parts: PartPlan[] = [];
  for (const rawPart of obj.parts) {
    const part = validatePartPlan(rawPart, coordRange);
    if (part) parts.push(part);
  }

  if (parts.length < 2) {
    throw new Error(`Planner returned too few valid parts (${parts.length}), need at least 2`);
  }

  // Cap at 100 parts (generous ceiling)
  if (parts.length > 100) {
    parts.length = 100;
  }

  console.log(`Planner: "${name}" → ${parts.length} parts: ${parts.map(p => `${p.name}(${p.targetPoints}pts)`).join(", ")}`);

  return { name, parts };
}

/** Delay helper for retry backoff */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runBuilderCall(
  subject: string,
  part: PartPlan,
  allParts: PartPlan[],
  partIndex: number,
  controller: ReadableStreamDefaultController,
  signal: AbortSignal,
  density: DensityLevel,
  maxRetries = 3
): Promise<number> {
  const { system, user } = buildBuilderPrompt(subject, part, allParts, partIndex);
  const coordRange = getCoordRange(density);
  const batchMin = getBatchMin(density);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const stream = await openai.chat.completions.create({
        model: "gpt-4o",
        max_completion_tokens: 16384,
        temperature: 0.3,
        stream: true,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }, { signal });

      let buffer = "";
      const parser = new PointStreamParser(coordRange);
      let pendingPoints: AsciiPoint[] = [];
      let finishReason = "";

      for await (const chunk of stream) {
        if (signal.aborted) {
          stream.controller.abort();
          break;
        }

        if (chunk.choices[0]?.finish_reason) {
          finishReason = chunk.choices[0].finish_reason;
        }

        const content = chunk.choices[0]?.delta?.content;
        if (!content) continue;

        buffer += content;

        const newPoints = parser.parse(buffer);
        if (newPoints.length > 0) {
          pendingPoints.push(...newPoints);
        }

        if (pendingPoints.length >= batchMin) {
          controller.enqueue(sseEvent({ points: pendingPoints }));
          pendingPoints = [];
        }
      }

      // Final parse and flush
      parser.parse(buffer);
      if (pendingPoints.length > 0) {
        controller.enqueue(sseEvent({ points: pendingPoints }));
      }

      const count = parser.points.length;
      console.log(`Builder [${partIndex + 1}/${allParts.length}] "${part.name}": ${count} points, finish_reason=${finishReason}`);

      return count;
    } catch (err) {
      // Retry on 429 (rate limit) with exponential backoff
      if (err instanceof OpenAI.APIError && err.status === 429 && attempt < maxRetries) {
        const backoff = 1000 * Math.pow(2, attempt); // 1s, 2s, 4s
        console.warn(`Builder [${partIndex + 1}] rate limited, retrying in ${backoff}ms (attempt ${attempt + 1}/${maxRetries})`);
        await delay(backoff);
        continue;
      }
      throw err;
    }
  }

  // Should never reach here, but TypeScript needs it
  return 0;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const prompt = body?.prompt;

    if (!prompt || typeof prompt !== "string") {
      return Response.json(
        { error: "Missing or invalid prompt" },
        { status: 400 }
      );
    }

    if (prompt.length > 100) {
      return Response.json(
        { error: "Prompt too long (max 100 characters)" },
        { status: 400 }
      );
    }

    const density: DensityLevel = VALID_DENSITIES.includes(body?.density)
      ? body.density
      : "dense";

    const cfg = DENSITY_CONFIG[density];
    const minPoints = cfg.min;
    const concurrency = cfg.concurrency;
    const subject = prompt.trim();

    const readable = new ReadableStream({
      async start(controller) {
        try {
          // Phase 1: Plan the sculpture
          controller.enqueue(sseEvent({ phase: "planning" }));

          let plan: SculpturePlan;
          try {
            plan = await runPlannerCall(subject, density, request.signal);
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Planning failed";
            console.error("Planner error:", msg);
            controller.enqueue(sseEvent({ error: `Planning failed: ${msg}` }));
            controller.close();
            return;
          }

          // Phase 1.5: Auto-subdivide macro-parts into Y-slices
          const slices: PartPlan[] = [];
          for (const macroPart of plan.parts) {
            const subSlices = subdividePartIntoSlices(macroPart);
            slices.push(...subSlices);
          }

          console.log(`Auto-subdivision: ${plan.parts.length} macro-parts → ${slices.length} slices`);

          controller.enqueue(
            sseEvent({
              phase: "planned",
              name: plan.name,
              totalParts: slices.length,
              parts: slices.map((p) => p.name),
            })
          );

          // Phase 2: Build slices (parallel batched for concurrency > 1)
          let totalPoints = 0;
          let failedParts = 0;
          let completedSlices = 0;

          if (concurrency <= 1) {
            // Sequential execution (sparse, medium)
            for (let i = 0; i < slices.length; i++) {
              if (request.signal.aborted) break;

              const part = slices[i];
              controller.enqueue(
                sseEvent({
                  phase: "building",
                  part: part.name,
                  partIndex: i,
                  totalParts: slices.length,
                })
              );

              try {
                const count = await runBuilderCall(
                  subject,
                  part,
                  slices,
                  i,
                  controller,
                  request.signal,
                  density
                );
                totalPoints += count;
              } catch (err) {
                failedParts++;
                const msg = err instanceof Error ? err.message : "Builder call failed";
                console.error(`Builder [${i + 1}/${slices.length}] "${part.name}" failed:`, msg);
              }
              completedSlices++;
            }
          } else {
            // Parallel batched execution (dense, ultra)
            for (let batchStart = 0; batchStart < slices.length; batchStart += concurrency) {
              if (request.signal.aborted) break;

              const batchEnd = Math.min(batchStart + concurrency, slices.length);
              const batch = slices.slice(batchStart, batchEnd);

              // Emit building phase for the batch
              controller.enqueue(
                sseEvent({
                  phase: "building",
                  part: batch.map(p => p.name).join(", "),
                  partIndex: batchStart,
                  totalParts: slices.length,
                })
              );

              const results = await Promise.allSettled(
                batch.map((part, offset) =>
                  runBuilderCall(
                    subject,
                    part,
                    slices,
                    batchStart + offset,
                    controller,
                    request.signal,
                    density
                  )
                )
              );

              for (const result of results) {
                completedSlices++;
                if (result.status === "fulfilled") {
                  totalPoints += result.value;
                } else {
                  failedParts++;
                  console.error(`Builder batch failed:`, result.reason);
                }
              }

              // Emit progress after each batch
              controller.enqueue(
                sseEvent({
                  phase: "progress",
                  completedSlices,
                  totalSlices: slices.length,
                  totalPoints,
                })
              );
            }
          }

          console.log(
            `Sculpture complete: ${totalPoints} total points, ${failedParts} failed parts, min=${minPoints} for ${density}`
          );

          if (totalPoints < minPoints) {
            controller.enqueue(
              sseEvent({
                error: `Too few valid points (${totalPoints}/${minPoints} minimum for ${density}) — try again`,
              })
            );
          } else {
            controller.enqueue(sseEvent({ done: true, name: plan.name }));
          }

          controller.close();
        } catch (err) {
          console.error("Stream error:", err);
          const msg = err instanceof Error ? err.message : "Stream error";
          try {
            controller.enqueue(sseEvent({ error: msg }));
          } catch {
            // Controller may already be closed
          }
          controller.close();
        }
      },
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    console.error("Generate error:", error);

    if (error instanceof OpenAI.APIError) {
      if (error.status === 429) {
        return Response.json(
          { error: "Rate limited — try again in a moment" },
          { status: 429 }
        );
      }
      return Response.json(
        { error: `OpenAI API error: ${error.message}` },
        { status: 502 }
      );
    }

    const errMsg = error instanceof Error ? error.message : String(error);
    console.error("Unhandled error details:", errMsg);

    const msg = errMsg.includes("API key")
      ? "OPENAI_API_KEY not configured — add it to .env.local"
      : "Internal server error";

    return Response.json({ error: msg }, { status: 500 });
  }
}
