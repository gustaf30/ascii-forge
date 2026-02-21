export type DensityLevel = "sparse" | "medium" | "dense" | "ultra";

export type DensityConfig = {
  target: number;
  min: number;
  parts: string;
  grid: number;
  concurrency: number;
};

export const DENSITY_CONFIG: Record<DensityLevel, DensityConfig> = {
  sparse:  { target: 2000,   min: 800,    parts: "2-3",   grid: 12, concurrency: 1 },
  medium:  { target: 5000,   min: 2000,   parts: "4-5",   grid: 15, concurrency: 1 },
  dense:   { target: 10000,  min: 4000,   parts: "7-9",   grid: 25, concurrency: 2 },
  ultra:   { target: 100000, min: 40000,  parts: "8-10",  grid: 50, concurrency: 5 },
};

export function buildPlannerPrompt(
  subject: string,
  density: DensityLevel
): { system: string; user: string } {
  const cfg = DENSITY_CONFIG[density];
  const g = cfg.grid;

  const system = `You are a 3D sculptor specializing in point-cloud decomposition. You think in horizontal cross-sections (Y-slices). You output ONLY valid JSON.`;

  const user = `Plan a 3D ASCII point cloud of "${subject}" by splitting it into ${cfg.parts} horizontal LAYER groups.

THINK STEP BY STEP:
1. Imagine "${subject}" standing upright, centered at origin
2. What is its overall height range in Y? (use -${g} to +${g} — USE THE FULL RANGE to make a BIG sculpture)
3. Divide the height into ${cfg.parts} layer groups based on anatomy
4. For each layer group, define the X and Z extents of the widest cross-section in that range
5. Layers MUST overlap by 2 units at Y-boundaries for seamless joins
6. Also add separate parts for protruding features (tail, arms, wings, horns) that extend in Z or X beyond the main body

CRITICAL RULES:
- Total target: ${cfg.target} points across all parts
- Each part will be auto-subdivided into Y-slices and generated in SEPARATE API calls (16K token budget, ~1,500 points per call)
- Assign targetPoints based on anatomical volume — large parts can have 5000-15000 targets (they will be auto-sliced)
- Coordinates: integers from -${g} to +${g} on all axes — USE THE FULL RANGE for a large sculpture
- The subject must be RECOGNIZABLE from the front AND side
- chars: always use ["@","#","*","."] — builders assign by position
- IMPORTANT: each part should cover a meaningful anatomical region with large Y-span

OUTPUT FORMAT (compact JSON):
{"name":"descriptive name","parts":[{"name":"part name","targetPoints":1500,"chars":["@","#","*","."],"bounds":{"xMin":-8,"xMax":8,"yMin":5,"yMax":12,"zMin":-6,"zMax":6}},...]}}`;

  return { system, user };
}

/**
 * Algorithmically subdivides a macro-part into Y-slices that each fit within
 * the 16K token budget (~maxPointsPerSlice points). Adjacent slices overlap
 * by 2 Y-units for seamless joins.
 */
export function subdividePartIntoSlices(
  part: { name: string; targetPoints: number; chars: string[]; bounds: { xMin: number; xMax: number; yMin: number; yMax: number; zMin: number; zMax: number } },
  maxPointsPerSlice = 1400
): { name: string; targetPoints: number; chars: string[]; bounds: { xMin: number; xMax: number; yMin: number; yMax: number; zMin: number; zMax: number } }[] {
  const b = part.bounds;
  const ySpan = b.yMax - b.yMin;
  const xWidth = b.xMax - b.xMin + 1;
  const zDepth = b.zMax - b.zMin + 1;

  // Estimate points per Y-level based on the cross-section area
  const pointsPerLevel = Math.max(1, Math.round(xWidth * zDepth * 0.6)); // ~60% fill
  const levelsPerSlice = Math.max(2, Math.floor(maxPointsPerSlice / pointsPerLevel));

  // How many slices do we need?
  const overlap = 2;
  const effectiveStep = Math.max(1, levelsPerSlice - overlap);
  const numSlices = Math.max(1, Math.ceil((ySpan + 1) / effectiveStep));

  if (numSlices <= 1) {
    return [part];
  }

  const slices: typeof part[] = [];
  for (let i = 0; i < numSlices; i++) {
    const sliceYMin = b.yMin + i * effectiveStep;
    const sliceYMax = Math.min(b.yMax, sliceYMin + levelsPerSlice - 1);

    // Skip empty or degenerate slices
    if (sliceYMin > b.yMax) break;

    const sliceLevels = sliceYMax - sliceYMin + 1;
    const sliceTarget = Math.min(maxPointsPerSlice, sliceLevels * pointsPerLevel);

    slices.push({
      name: `${part.name} (slice ${i + 1}/${numSlices})`,
      targetPoints: sliceTarget,
      chars: part.chars,
      bounds: {
        xMin: b.xMin,
        xMax: b.xMax,
        yMin: sliceYMin,
        yMax: sliceYMax,
        zMin: b.zMin,
        zMax: b.zMax,
      },
    });
  }

  return slices;
}

export function buildBuilderPrompt(
  subject: string,
  part: { name: string; targetPoints: number; chars: string[]; bounds: { xMin: number; xMax: number; yMin: number; yMax: number; zMin: number; zMax: number } },
  allParts: { name: string; bounds: { yMin: number; yMax: number } }[],
  partIndex: number
): { system: string; user: string } {
  const partList = allParts.map((p, i) =>
    `${i + 1}. ${p.name} (Y: ${p.bounds.yMin} to ${p.bounds.yMax})${i === partIndex ? " ◀ CURRENT" : ""}`
  ).join("\n");
  const b = part.bounds;

  const xRange = b.xMax - b.xMin;
  const yRange = b.yMax - b.yMin;
  const zRange = b.zMax - b.zMin;
  const yLevels = yRange + 1;
  const pointsPerLevel = Math.max(5, Math.round(part.targetPoints / yLevels));

  const system = `You are a 3D sculptor building DENSE point clouds layer-by-layer. For each Y level you place points on the perimeter AND fill the ENTIRE interior. You NEVER stop early — you use your FULL output budget. Characters encode surface orientation: @ for front, # for sides/bulk, * for edges, . for back. Output ONLY a JSON object with a "points" array.`;

  const user = `Build the "${part.name}" layer of a "${subject}" sculpture.

SCULPTURE LAYOUT (${allParts.length} parts total):
${partList}

YOUR REGION — ${part.name}:
  X: ${b.xMin} to ${b.xMax} (width ${xRange})
  Y: ${b.yMin} to ${b.yMax} (height ${yRange}, ${yLevels} levels)
  Z: ${b.zMin} to ${b.zMax} (depth ${zRange})

POINT BUDGET: You can fit ~1,500 points in your output. GENERATE AS MANY AS POSSIBLE — at least ${part.targetPoints}, but more is better. Target ~${pointsPerLevel} points per Y level.

PROCEDURE — for each integer Y from ${b.yMin} to ${b.yMax}:
1. Determine the cross-section shape of "${part.name}" at this height
2. Define the X-range and Z-range of this slice
3. Place points on the PERIMETER at every integer coordinate
4. FILL THE ENTIRE INTERIOR — place a point at EVERY integer (x,z) inside the cross-section
5. A solid slice of width 10 and depth 8 = ~60 points. Width 16, depth 10 = ~120 points.

CHARACTER ASSIGNMENT (by z-position):
- "@" → z = ${b.zMin} or ${b.zMin + 1} (front surface)
- "#" → interior and sides
- "*" → y = ${b.yMin} or ${b.yMax} (top/bottom edges)
- "." → z = ${b.zMax} or ${b.zMax - 1} (back surface)

EXAMPLE — one SOLID Y-level, ellipse X:[-4,4] Z:[-3,3]:
(-4,0,0,"#"),(-3,0,-2,"@"),(-3,0,-1,"#"),(-3,0,0,"#"),(-3,0,1,"#"),(-3,0,2,"."),(-2,0,-3,"@"),(-2,0,-2,"#"),(-2,0,-1,"#"),(-2,0,0,"#"),(-2,0,1,"#"),(-2,0,2,"#"),(-2,0,3,"."),(-1,0,-3,"@"),(-1,0,-2,"#"),(-1,0,-1,"#"),(-1,0,0,"#"),(-1,0,1,"#"),(-1,0,2,"#"),(-1,0,3,"."),(0,0,-3,"@"),(0,0,-2,"#"),(0,0,-1,"#"),(0,0,0,"#"),(0,0,1,"#"),(0,0,2,"#"),(0,0,3,"."),(1,0,-3,"@"),(1,0,-2,"#"),(1,0,-1,"#"),(1,0,0,"#"),(1,0,1,"#"),(1,0,2,"#"),(1,0,3,"."),(2,0,-3,"@"),(2,0,-2,"#"),(2,0,-1,"#"),(2,0,0,"#"),(2,0,1,"#"),(2,0,2,"#"),(2,0,3,"."),(3,0,-2,"@"),(3,0,-1,"#"),(3,0,0,"#"),(3,0,1,"#"),(3,0,2,"."),(4,0,0,"#")
That is 46 points for ONE Y-level. With ${yLevels} levels you should produce ${yLevels * 46}+ points easily.

MANDATORY:
- EVERY integer Y level must have points — no gaps
- EVERY slice must have Z-depth ≥ 2
- Fill ALL interior grid positions, not just the perimeter
- Smooth cross-section transitions between Y levels
- DO NOT STOP EARLY. Keep generating until your output is full.

OUTPUT: {"points":[{"x":0,"y":0,"z":0,"char":"@"},...]}
Compact JSON, no whitespace. USE YOUR FULL OUTPUT BUDGET.`;

  return { system, user };
}
