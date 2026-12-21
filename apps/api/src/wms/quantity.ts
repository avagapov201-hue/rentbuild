export function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

export function parseCommandId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const commandId = value.trim();
  return commandId.length > 0 ? commandId : null;
}
