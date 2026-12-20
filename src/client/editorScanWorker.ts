// Avoid worker startup and messaging costs for small editor snapshots.
export const BACKGROUND_SCAN_LENGTH = 16_384;

/** One reusable worker per mounted scanner. Cancel a busy worker instead of
 * queueing newer snapshots behind obsolete (possibly expensive) searches. */
export class EditorScanWorker<Input, Output> {
  private worker?: Worker;
  private unavailable = false;
  private busy = false;

  constructor(private create: () => Worker) {}

  run(input: Input, fallback: () => Output, publish: (result: Output) => void): void {
    this.cancel();
    if (this.unavailable || typeof Worker === "undefined") {
      publish(fallback());
      return;
    }
    const fail = () => {
      this.destroy();
      this.unavailable = true;
      publish(fallback());
    };
    try {
      const worker = this.worker ??= this.create();
      this.busy = true;
      worker.onmessage = (event: MessageEvent<Output>) => {
        if (worker !== this.worker) return;
        this.busy = false;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        publish(event.data);
      };
      worker.onerror = worker.onmessageerror = () => {
        if (worker === this.worker) fail();
      };
      worker.postMessage(input);
    } catch { fail(); }
  }

  cancel(): void {
    if (this.busy) this.destroy();
  }

  destroy(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.busy = false;
  }
}
