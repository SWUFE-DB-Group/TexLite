/** One tracker per collaboration session. Multiple flushes can cover the
 * same edit, including the initial flush of a recovered draft at sequence 0. */
export class WorkspaceSaveProgress {
  private local = 0;
  private persisted = 0;
  private latestRequest = 0;
  private latestSuccess = 0;

  edited(): void { this.local++; }
  get pending(): boolean { return this.local > this.persisted; }

  begin() {
    const sequence = this.local;
    const request = ++this.latestRequest;
    const previousSuccess = this.latestSuccess;
    return {
      succeed: (): "saved" | "pending" | null => {
        // A later flush has already acknowledged at least these edits.
        if (request < this.latestSuccess) return null;
        this.latestSuccess = request;
        this.persisted = Math.max(this.persisted, sequence);
        if (!this.pending) return "saved";
        // Leave a newer request's saving/failed status and timer alone.
        return request === this.latestRequest ? "pending" : null;
      },
      shouldReportFailure: () => {
        // A success before this request started cannot vouch for this save.
        const covered = this.latestSuccess > previousSuccess && this.persisted >= sequence;
        return request === this.latestRequest && sequence === this.local && !covered;
      }
    };
  }
}
