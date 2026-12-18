// Every join is baked into the source frames, including reduced-motion stills.
const continuous = Object.freeze({ type: 'continuous', originalType: 'continuous', boundary: null, phase: 0, intensity: 0 });
export function transitionAt() { return continuous; }
