export function toFormData(
  obj: object,
  fd: FormData = new FormData(),
): FormData {
  const append = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (value instanceof Blob) {
      fd.append(key, value);
    } else if (value instanceof Date) {
      fd.append(key, value.toISOString());
    } else if (Array.isArray(value)) {
      for (const item of value) append(`${key}[]`, item);
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) append(`${key}[${k}]`, v);
    } else {
      fd.append(key, String(value));
    }
  };
  for (const [k, v] of Object.entries(obj)) append(k, v);
  return fd;
}
