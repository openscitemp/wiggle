import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import type { Page } from "playwright";

const budgetMs = 35;

export async function checkAnimation(page: Page, durationMs: number): Promise<void> {
  const browser = page.context().browser();
  assert.ok(browser);
  const session = await browser.newBrowserCDPSession();
  const { gpu } = await session.send("SystemInfo.getInfo");
  const before = await session.send("SystemInfo.getProcessInfo");
  const measurement = await page.evaluate(async ({ duration, budget }) => {
    const axis = document.querySelector<HTMLInputElement>("#field-axes input[name=time]");
    const status = document.querySelector("#field-status");
    if (!axis || !status) throw new Error("Missing animated scientific field.");
    const frames: number[] = [];
    const updates: number[] = [];
    const tasks: number[] = [];
    // Bucket slow frames by elapsed time since a change, without excluding any from p95.
    const slowFramesBy100msAfterChange = Array<number>(10).fill(0);
    let last = axis.value;
    let completed = last;
    const observer = new PerformanceObserver(list => {
      for (const task of list.getEntries()) tasks.push(task.duration);
    });
    observer.observe({ entryTypes: ["longtask"] });
    const start = performance.now();
    let previous = start;
    let changed = start;
    await new Promise<void>(resolve => {
      const frame = (now: number): void => {
        const elapsed = now - previous;
        frames.push(elapsed);
        previous = now;
        if (axis.value !== last) {
          last = axis.value;
          changed = now;
        }
        if (completed !== last && status.textContent?.includes("scalar")) {
          completed = last;
          updates.push(now - start);
        }
        if (elapsed > budget) slowFramesBy100msAfterChange[Math.min(9, Math.floor((now - changed) / 100))]++;
        if (now - start < duration) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
    observer.disconnect();
    return { frames, updates, tasks, slowFramesBy100msAfterChange };
  }, { duration: durationMs, budget: budgetMs });
  const after = await session.send("SystemInfo.getProcessInfo");
  await session.detach();
  const cpuSeconds = (type: string): number => after.processInfo.filter(info => info.type === type)
    .reduce((total, info) => total + info.cpuTime - (before.processInfo.find(prior => prior.id === info.id)?.cpuTime ?? 0), 0);
  const { frames, updates, tasks } = measurement;
  frames.sort((a, b) => a - b);
  const percentile = (p: number): number => frames[Math.ceil(frames.length * p) - 1];
  const p95Ms = percentile(0.95);
  process.stdout.write(`${JSON.stringify({
    benchmark: "animated-field-frame", durationSeconds: durationMs / 1_000,
    chromium: browser.version(), gpu: gpu.auxAttributes?.glRenderer, cpus: availableParallelism(),
    rendererCpuSeconds: cpuSeconds("renderer"), gpuCpuSeconds: cpuSeconds("GPU"),
    frames: frames.length, p50Ms: percentile(0.5), p95Ms, p99Ms: percentile(0.99), maxMs: frames.at(-1),
    framesOverBudget: frames.filter(ms => ms > budgetMs).length, budgetMs,
    slowFramesBy100msAfterChange: measurement.slowFramesBy100msAfterChange,
    longTasks: tasks.length, longTaskMs: tasks.reduce((sum, ms) => sum + ms, 0),
    fieldUpdates: updates.length, lastUpdateMs: updates.at(-1),
  })}\n`);
  if (durationMs >= 60_000) {
    assert.ok(updates.some(ms => ms < durationMs / 2) && updates.some(ms => ms >= durationMs / 2),
      "The scalar field must advance in both halves of the animation check.");
    assert.ok(p95Ms <= budgetMs, `animated field p95 frame time was ${p95Ms} ms (limit ${budgetMs} ms)`);
  }
}
