export type AsciiPoint = {
  x: number;
  y: number;
  z: number;
  char: string;
};

export type GenerateResponse = {
  points: AsciiPoint[];
  name: string;
};

export type GenerateRequest = {
  prompt: string;
};

export type PartPlan = {
  name: string;
  targetPoints: number;
  chars: string[];
  bounds: {
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
    zMin: number;
    zMax: number;
  };
};

export type SculpturePlan = {
  name: string;
  parts: PartPlan[];
};
