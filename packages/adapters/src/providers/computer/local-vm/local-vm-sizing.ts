const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;

/** Bytes per accepted unit; bare `g`/`GB`/`GiB` all mean GiB, matching the VM runtime. */
const MEMORY_UNITS = new Map<string, number>([
  ["", 1],
  ["b", 1],
  ["k", KIB],
  ["kb", KIB],
  ["kib", KIB],
  ["m", MIB],
  ["mb", MIB],
  ["mib", MIB],
  ["g", GIB],
  ["gb", GIB],
  ["gib", GIB],
]);

/** Converts `LOCAL_VM_MEMORY` and `LOCAL_VM_CPUS` into numeric sizing, rejecting bad input. */
export function localVmSizing(memory: string, cpus: string): { memoryGb: number; cpus: number } {
  const match = /^(\d+(?:\.\d+)?|\.\d+)([a-z]*)$/i.exec(memory.trim());
  const unitBytes = match ? MEMORY_UNITS.get(match[2]!.toLowerCase()) : undefined;
  const amount = match?.[1] ?? "";
  const bytes = Number(amount) * (unitBytes ?? 0);
  if ((unitBytes === 1 && !/^\d+$/.test(amount)) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error("Invalid VM memory (LOCAL_VM_MEMORY)");
  }
  const memoryGb = bytes / GIB;
  const cpuCount = Number(cpus);
  if (!/^\d+$/.test(cpus.trim()) || !Number.isSafeInteger(cpuCount) || cpuCount <= 0) {
    throw new Error("Invalid VM CPUs (LOCAL_VM_CPUS)");
  }
  return { memoryGb, cpus: cpuCount };
}

/** Formats numeric sizing for `container run --memory`; fractional GiB becomes exact bytes. */
export function localVmMemoryArgument(memoryGb: number): string {
  const bytes = memoryGb * GIB;
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Invalid VM memory");
  return Number.isInteger(memoryGb) ? `${memoryGb}g` : String(bytes);
}
