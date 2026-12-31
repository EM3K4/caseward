// Finds worker processes by the token on their command line, so a new parent can end one that an earlier parent on this machine left behind.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { promisify } from "node:util";

export const tokenArgument = (token: string) => `--worker-token=${token}`;

/** This machine, or this container on it. For the record only: nothing is decided from it. */
export const thisHost = () => { try { return `${hostname()}/${readlinkSync("/proc/self/ns/pid")}`; } catch { return hostname(); } };

/** Process numbers of living workers that carry one of these tokens. Throws if this machine can't be asked. */
export async function living(tokens: string[]): Promise<number[]> {
  if (!tokens.length) return [];
  const wanted = tokens.map(tokenArgument), mine = (line: string) => wanted.some((w) => line.includes(w));
  if (process.platform === "linux") return readdirSync("/proc").filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try {
      if (!mine(readFileSync(`/proc/${pid}/cmdline`, "utf8"))) return false;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !/^ [ZX]/.test(stat.slice(stat.lastIndexOf(")") + 1)); // dead, only not yet cleared away
    } catch { return false; } // it ended while we looked
  }).map(Number);
  const [command, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"]] as const : ["ps", ["-axww", "-o", "pid=,command="]] as const;
  const { stdout } = await promisify(execFile)(command, [...args], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.split("\n").filter((l) => mine(l) && !l.includes("Get-CimInstance")).map((l) => parseInt(l, 10)).filter((pid) => pid !== process.pid);
}
