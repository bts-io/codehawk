import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const FlowArtifact = z.strictObject({ body: z.string().min(1).max(1_000_000), media: z.array(z.string().url()).max(1000) });
export async function writeFlowReport(directory: string, report: z.infer<typeof FlowArtifact>): Promise<void> {
  const parsed = FlowArtifact.parse(report);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.report-${randomUUID()}`);
  await writeFile(temporary, JSON.stringify(parsed), { flag: "wx", mode: 0o600 });
  await rename(temporary, join(directory, "report.json"));
}
export async function reportFlows(directory: string, post: (body: string) => Promise<unknown>): Promise<void> {
  const text = await readFile(join(directory, "report.json"), "utf8");
  if (Buffer.byteLength(text) > 2_000_000) throw new Error("flow report is too large");
  const report = FlowArtifact.parse(JSON.parse(text));
  await post(report.body);
}
