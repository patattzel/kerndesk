import { bootRuns } from "./boot-runs.js";

// Same 4 MiB cache keys as HttpBase in the pinned unkernel/web version.
// These are hints only. The VM still validates and requests its own ranges.
export async function warmImage(
  image: string,
  signal: AbortSignal,
  progress: (bytes: number) => void,
  request = fetch,
) {
  if (!/^https?:\/\/[^/]+\/api\/vm\/images\/[a-f0-9]{64}\/omarchy\.erofs$/.test(image)) return;
  const chunk = 256 * 1024;
  let index = 0;
  let bytes = 0;
  let failures = 0;
  const worker = async () => {
    while (failures < 4 && !signal.aborted && index < bootRuns.length) {
      const [start, count] = bootRuns[index++];
      try {
        const data = await request(image + "?kwb=" + Math.floor(start / 16), {
          signal, cache: "force-cache", mode: "same-origin", redirect: "error",
          headers: { Range: `bytes=${start * chunk}-${(start + count) * chunk - 1}` },
        });
        // The final block of the EROFS file can be short.
        const length = Number(data.headers.get("content-length"));
        if (data.status !== 206 || !(length > 0 && length <= count * chunk)) {
          failures++;
          await data.body?.cancel();
          continue;
        }
        const block = await data.arrayBuffer();
        bytes += block.byteLength;
        if (!signal.aborted) progress(bytes);
      } catch {
        // Leave capacity for ordinary guest reads on a slow or failing link.
        failures++;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}
