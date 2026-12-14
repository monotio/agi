/** The restart target Change number can still use when the renumbered part has no room use. */
export function renumberLaunch(input: {
  readonly key: string;
  readonly targetKey: string;
  readonly selectedRoom?: number | undefined;
  readonly actionRoom?: number | undefined;
  readonly currentRoom?: number | null;
  readonly beginning?: boolean | undefined;
}): { room: number; beginning?: true } {
  const kind = input.key.split(":")[0];
  const from = Number(input.key.split(":")[1]);
  const to = Number(input.targetKey.split(":")[1]);
  const roomFor = (room: number) => (kind === "logic" && room === from ? to : room);
  const room = input.selectedRoom ?? input.actionRoom ?? input.currentRoom ?? undefined;
  if (room !== undefined)
    return { room: roomFor(room), ...(input.beginning ? { beginning: true as const } : {}) };
  return { room: roomFor(kind === "logic" ? from : 0), beginning: true };
}
