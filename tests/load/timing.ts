export function messageTiming(
  offeredAt: number,
  actualSendAt: number,
  completedAt: number,
) {
  return {
    latencyMs: completedAt - offeredAt,
    scheduleLagMs: actualSendAt - offeredAt,
    requestMs: completedAt - actualSendAt,
  };
}
