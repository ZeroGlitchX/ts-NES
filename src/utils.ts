type NumericBuffer = number[] | Uint8Array | Uint16Array | Uint32Array | Int8Array | Int16Array | Int32Array;

export function copyArrayElements(src: ArrayLike<number>, srcPos: number, dest: NumericBuffer, destPos: number, length: number) {
  for (let i = 0; i < length; i++) dest[destPos + i] = src[srcPos + i];
}

export function copyArray<T extends { slice(start: number): T }>(src: T): T {
  return src.slice(0);
}

type WithStateKeys<T> = { readonly JSON_PROPERTIES: readonly (keyof T)[] };
type Fields<T extends WithStateKeys<T>> = Pick<T, T["JSON_PROPERTIES"][number]>;

export function toJSON<T extends WithStateKeys<T>>(obj: T): Fields<T> {
  const state = {} as Fields<T>;
  for (const key of obj.JSON_PROPERTIES) state[key] = obj[key];
  return state;
}

export function fromJSON<T extends WithStateKeys<T>>(obj: T, state: Fields<T>) {
  for (const key of obj.JSON_PROPERTIES) obj[key] = state[key];
}
