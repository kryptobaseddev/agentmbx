// T958: opt-in per-stage timing of one MBXRPC1 request, for bench/integration.ts --stages. Set MBX_RPC_STAGES=1 in the daemon's
// environment (its RPC worker inherits it) and every answer carries `stages`: ms per stage. Off, each mark is one null test.
// A mark charges the time since the previous mark to its stage, so the stages of one request add up to its total. Marks are
// per thread and assume one request at a time on it, as a bench sends them; overlapping requests mix their laps.
export const rpcStagesOn = process.env.MBX_RPC_STAGES === "1";
let laps: Record<string, number> | null = null, last = 0;

/** Start timing a request on this thread (a no-op when off). */
export function stagesStart(): void {
  if (!rpcStagesOn) return;
  laps = {}; last = performance.now();
}
/** Charge the time since the last mark to `name`. */
export function stage(name: string): void {
  if (!laps) return;
  const t = performance.now();
  laps[name] = (laps[name] ?? 0) + t - last; last = t;
}
/** The request's stages so far, and stop timing; undefined when off. */
export function stagesTake(): Record<string, number> | undefined {
  const l = laps; laps = null;
  return l ?? undefined;
}
/** T966: the system-wide monotonic clock in ms (mach_absolute_time / CLOCK_MONOTONIC), the same in every process on this host,
 *  so a bench client can place the daemon's arrival and answer marks (`mono`) on its own timeline. */
export const monoMs = (): number => Number(process.hrtime.bigint()) / 1e6;
