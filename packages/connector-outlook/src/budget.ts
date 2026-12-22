// The byte budget of one page step ([[CHN1132]] review 1, [[CHN211]] D16 amended): the bytes of the messages being read plus those read and not yet captured stay under a cap, so one step never holds more than the isolate's memory allows.
// A read reserves its message's size before it reads any bytes; the reservation is released when the message is captured (or skipped). A reader that does not fit first has the uncaptured batch captured, which frees what that holds, and
// then waits for a read in flight to finish.
export class Budget {
  private used = 0
  private waiters: Array<() => void> = []
  constructor(readonly cap: number) {}

  /** Bytes reserved now. */
  get held(): number {
    return this.used
  }

  /**
   * Waits until `bytes` fit, then reserves them: true. False when `stopped()` says the page has failed (nothing is reserved). `uncaptured()` says whether a batch waits to be captured and `flush()` captures it. A reservation always succeeds
   * when nothing else is held, so a message the size of the cap is read alone.
   */
  async reserve(
    bytes: number,
    o: { stopped: () => boolean; uncaptured: () => boolean; flush: () => Promise<void> },
  ): Promise<boolean> {
    for (;;) {
      if (o.stopped()) return false
      if (this.used === 0 || this.used + bytes <= this.cap) {
        this.used += bytes
        return true
      }
      if (o.uncaptured()) {
        await o.flush()
        continue
      }
      // Nothing to capture: only a read in flight can free bytes. The waiter is queued in the same turn as the check, so no wake-up is lost.
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }

  /** A read held more than it reserved: the difference is held too (without waiting: the bytes are already in memory). */
  add(bytes: number): void {
    this.used += bytes
  }

  release(bytes: number): void {
    this.used -= bytes
    this.poke()
  }

  /** Wakes the readers that wait: something changed (a read finished, a read failed, bytes were freed). */
  poke(): void {
    const w = this.waiters
    this.waiters = []
    for (const resolve of w) resolve()
  }
}
