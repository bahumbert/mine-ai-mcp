// The text of a cell in a walk's answer: each number named by its axis, so a model never reads two numbers as x z.
export const placeText = ({ x, y, z }: { readonly x: number; readonly y: number; readonly z: number }): string => `x=${x} y=${y} z=${z}`;
